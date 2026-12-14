/**
 * Draws the crowd as animated characters.
 *
 *  - Three levels of detail (detailed / boxy / far), each one instanced draw call.
 *  - NPCs outside the camera's view are skipped on the CPU before upload.
 *  - All limb animation runs on the GPU (character-material.ts). Per NPC per frame the CPU only
 *    advances a walk phase, smooths heading, head turn and pose, works out its gesture's pose
 *    (keyframed data, src/sim/gestures.ts: only for those making one), and writes 28 floats.
 *  - Positions and pose are interpolated between the last two simulation snapshots.
 *  - Everything per person (appearance, walk phase, heading, head turn) is keyed by record id,
 *    not by snapshot row: rows come and go as population LOD adds and removes bodies, and an
 *    NPC must look and move the same whichever row carries it.
 *  - Each person walks their own way (src/social/gait.ts): their traits come with their
 *    appearance, how they feel and what they carry with each snapshot. Cadence and step length
 *    follow their walk ratio; arm swing, bounce, step width, a limp and knee lift go to the
 *    shader; a lean and a head angle are added to any gesture. Standing about with nothing to do,
 *    they stand their own way (shifting their weight, arms crossed, hands in pockets, a look at
 *    their watch now and then).
 */
import { Frustum, InstancedBufferGeometry, Matrix4, Mesh, type BufferGeometry, type PerspectiveCamera } from 'three/webgpu';
import { AGENT_STRIDE, F_BUMP, F_FACING, F_GESTURE, F_LOOK, F_POSE, F_RECORD } from '../sim/protocol';
import { APPEARANCE_FLOATS, appearanceFor, packAppearance } from '../population/appearance';
import { characterLod0, characterLod1, characterLod2 } from './character-geometry';
import { createCharacterMaterial, INSTANCE_STRIDE, type CharacterMaterial } from './character-material';
import { GESTURES, samplePose } from '../sim/gestures';
import { emptyFrame, GAIT_PARAMS, gaitShape, gaitStepBy, gaitTraitsFor, legFactor, packGaitTraits, STANDING_STYLES, strideMood, unpackGaitState, unpackGaitTraits, type GaitTraits } from '../social/gait';

/** LOD distance limits, in metres from the camera. */
const LOD0_DISTANCE = 22;
const LOD1_DISTANCE = 60;
const TWO_PI = Math.PI * 2;
const MAX_TURN = 7; // rad/s
/** Standing still this long (s) with nothing else to do, people settle into their own way of standing. */
const SETTLE = 4;
/**
 * Floats kept per person, side by side so a frame reads one run of memory: their walk's shape for
 * how they are now (worked out again only when that changes), what their way of standing is, and
 * the eased values drawn.
 */
const SHAPE = 22;
// The shape (gaitShape), as worked out.
const W_ARM_R = 0, W_ARM_L = 1, W_HOLD_SH = 2, W_HOLD_EL = 3, W_BOUNCE = 4, W_WIDTH = 5, W_LIMP = 6, W_KNEE = 7, W_SWAY = 8, W_LEAN = 9, W_HEAD = 10;
// Hands in use (0-2), stride ratio with their mood, legFactor of their height.
const W_HANDS = 11, W_RATIO = 12, W_LEG = 13;
// Standing: a held pose (gesture index; 0: none), 1 if they shift their weight, their watch-check offset (s; -1: not a watch checker).
const W_HELD = 14, W_SHIFT = 15, W_WATCH = 16;
// Eased: arm swing right and left, bounce, lean, head.
const E_ARM_R = 17, E_ARM_L = 18, E_BOUNCE = 19, E_LEAN = 20, E_HEAD = 21;
/** Someone who checks their watch does it about this often while waiting (s). */
const WATCH_EVERY = 75;
const G_CROSSED = GESTURES.indexOf('armsCrossed');
const G_POCKETS = GESTURES.indexOf('pockets');
const G_WATCH = GESTURES.indexOf('watch');
const G_PHONE = GESTURES.indexOf('text');
/**
 * Six bits of a value in lo..hi, for packing several into one float (24 bits exact). Integer
 * arithmetic on purpose: `Math.round` gives a double, which V8 boxes on every call, and this
 * runs seven times a person a frame.
 */
const q6 = (v: number, lo: number, hi: number) => {
  const r = ((v - lo) * (63 / (hi - lo)) + 0.5) | 0;
  return r < 0 ? 0 : r > 63 ? 63 : r;
};

export interface DrawStats {
  total: number;
  drawn: number;
  near: number;
  mid: number;
}

interface Lod {
  mesh: Mesh;
  geometry: InstancedBufferGeometry;
  mat: CharacterMaterial;
  data: Float32Array;
  count: number;
}

function makeLod(base: BufferGeometry, capacity: number, castShadow: boolean, receiveShadow: boolean): Lod {
  const geometry = new InstancedBufferGeometry().copy(base as InstancedBufferGeometry);
  geometry.instanceCount = 0;
  const mat = createCharacterMaterial(capacity);
  const mesh = new Mesh(geometry, mat.material);
  mesh.frustumCulled = false; // culled per NPC below
  mesh.castShadow = castShadow;
  mesh.receiveShadow = receiveShadow;
  return { mesh, geometry, mat, data: mat.buffer.array as Float32Array, count: 0 };
}

const wrap = (a: number) => a - TWO_PI * Math.floor((a + Math.PI) / TWO_PI);

export class AgentMeshes {
  readonly lods: [Lod, Lod, Lod];
  private prev: Float32Array | null = null;
  private curr: Float32Array | null = null;
  private currAt = 0;
  private lastUpdate = 0;
  // Per-person animation state, indexed by record id.
  private phase: Float32Array;
  private yaw: Float32Array;
  private amp: Float32Array;
  private look: Float32Array;
  /** Upper-body turn (seated people turn to look), and the current gesture and how far into it. */
  private turnBody: Float32Array;
  private gestKind: Uint8Array;
  private gestAmt: Float32Array;
  /** When the current gesture started (ms, page clock): gestures play from their start. */
  private gestStart: Float64Array;
  private readonly pose = new Float32Array(8);
  /** Since when they've been standing still with nothing to do (ms, page clock; 0: not). */
  private idleSince: Float64Array;
  private readonly tr: GaitTraits = unpackGaitTraits(0);
  private readonly gs = unpackGaitState(0);
  private readonly gf = emptyFrame();
  private currGait: Uint16Array | null = null;
  private seen: Uint8Array;
  /** Appearance per record id: 8 floats (4 packed colours, height, width, hairstyle, seed). */
  private looks: Float32Array;
  /** Appearance derived from the id alone, for populations without a roster. */
  private readonly derived: Float32Array;
  /** Row of each record id in the previous snapshot (valid when rowStamp matches prevStamp). */
  private rowOf: Int32Array;
  private rowStamp: Uint32Array;
  private prevStamp = 0;
  private readonly frustum = new Frustum();
  private readonly pv = new Matrix4();
  readonly stats: DrawStats = { total: 0, drawn: 0, near: 0, mid: 0 };
  /** Called with a buffer the renderer no longer needs, so it can be reused. */
  onRelease: (buf: Float32Array) => void = () => {};

  constructor(readonly capacity = 30000) {
    this.lods = [
      makeLod(characterLod0(), capacity, true, true),
      makeLod(characterLod1(), capacity, true, false),
      makeLod(characterLod2(), capacity, false, false),
    ];
    this.phase = new Float32Array(capacity);
    this.yaw = new Float32Array(capacity);
    this.amp = new Float32Array(capacity);
    this.look = new Float32Array(capacity);
    this.turnBody = new Float32Array(capacity);
    this.gestKind = new Uint8Array(capacity);
    this.gestAmt = new Float32Array(capacity);
    this.gestStart = new Float64Array(capacity);
    this.seen = new Uint8Array(capacity);
    this.idleSince = new Float64Array(capacity);
    this.shapes = new Float32Array(capacity * SHAPE);
    this.shapeKey = new Int32Array(capacity).fill(-1);
    this.rowOf = new Int32Array(capacity);
    this.rowStamp = new Uint32Array(capacity);
    this.derived = new Float32Array(capacity * APPEARANCE_FLOATS);
    for (let i = 0; i < capacity; i++) {
      const a = appearanceFor(i);
      packAppearance(a, this.derived, i * APPEARANCE_FLOATS, packGaitTraits(gaitTraitsFor({ id: i, appearance: a })));
      this.phase[i] = a.seed * TWO_PI;
    }
    this.looks = this.derived;
  }

  /** Uses a scenario's roster (packed appearance per record id), or null for id-derived looks. */
  setRoster(roster: Float32Array | null): void {
    this.looks = roster ?? this.derived;
    this.shapeKey.fill(-1);
    this.seen.fill(0);
  }

  /** Per person: SHAPE floats (see W_ and E_ above), and the gait state word their shape was worked out for (-1: none). */
  private shapes: Float32Array;
  private shapeKey: Int32Array;

  /** Works out person `i`'s walk shape for gait state `word`, from their traits (appearance at `s`). */
  private workOutShape(i: number, s: number, word: number): void {
    const tr = unpackGaitTraits(this.looks[s + 8] ?? 0, this.tr);
    const gs = unpackGaitState(word, this.gs);
    const gf = gaitShape(tr, gs, this.gf);
    const v = this.shapes;
    const sh = i * SHAPE;
    v[sh + W_ARM_R] = gf.armR;
    v[sh + W_ARM_L] = gf.armL;
    v[sh + W_HOLD_SH] = gf.holdShoulder;
    v[sh + W_HOLD_EL] = gf.holdElbow;
    v[sh + W_BOUNCE] = gf.bounce;
    v[sh + W_WIDTH] = gf.width;
    v[sh + W_LIMP] = gf.limp;
    v[sh + W_KNEE] = gf.knee;
    v[sh + W_SWAY] = gf.sway;
    v[sh + W_LEAN] = gf.lean;
    v[sh + W_HEAD] = gf.head;
    v[sh + W_HANDS] = gs.hands;
    v[sh + W_RATIO] = tr.ratio * strideMood(tr, gs);
    v[sh + W_LEG] = legFactor(this.looks[s + 4] ?? 1);
    const style = STANDING_STYLES[tr.stand];
    v[sh + W_HELD] = style === 'armsCrossed' ? G_CROSSED : style === 'pockets' ? G_POCKETS : style === 'phone' ? G_PHONE : 0;
    v[sh + W_SHIFT] = style === 'shift' ? 1 : 0;
    // Watch checkers don't all look at once.
    v[sh + W_WATCH] = style === 'watch' ? tr.ratio * 7 : -1;
    this.shapeKey[i] = word;
  }

  get meshes(): Mesh[] {
    return this.lods.map((l) => l.mesh);
  }

  /** Current snapshot (read by tests). */
  get current(): Float32Array | null {
    return this.curr;
  }

  /** Called when a snapshot arrives, with how each row is walking (src/social/gait.ts), if known. */
  push(agents: Float32Array, now: number, gait?: Uint16Array): void {
    const old = this.prev;
    this.prev = this.curr ?? agents;
    this.curr = agents;
    this.currGait = gait && gait.length * AGENT_STRIDE === agents.length ? gait : null;
    this.currAt = now;
    if (old && old !== this.prev && old !== this.curr) this.onRelease(old);
    // Index the previous snapshot by record id, for interpolation.
    const a = this.prev;
    const stamp = ++this.prevStamp;
    const cap = this.capacity;
    for (let j = 0, o = F_RECORD; o < a.length; j++, o += AGENT_STRIDE) {
      const id = a[o]! | 0;
      if (id >= 0 && id < cap) {
        this.rowOf[id] = j;
        this.rowStamp[id] = stamp;
      }
    }
  }

  clear(): void {
    this.prev = this.curr = null;
    this.currGait = null;
    for (const l of this.lods) l.geometry.instanceCount = l.count = 0;
    this.seen.fill(0);
    this.stats.total = this.stats.drawn = this.stats.near = this.stats.mid = 0;
  }

  /** Writes interpolated, culled, animated instance data. `tickMs` is the simulation step. */
  update(now: number, tickMs: number, camera: PerspectiveCamera): void {
    const b = this.curr;
    if (!b) return;
    const a = this.prev!;
    const dt = Math.min(0.1, Math.max(0, (now - (this.lastUpdate || now)) / 1000));
    this.lastUpdate = now;
    const n = Math.min(this.capacity, b.length / AGENT_STRIDE);
    const { rowOf, rowStamp, prevStamp } = this;
    const t = Math.min(1, Math.max(0, (now - this.currAt) / tickMs));

    camera.updateMatrixWorld();
    this.pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.pv);
    const planes = this.frustum.planes;
    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;
    const lod0 = LOD0_DISTANCE * LOD0_DISTANCE;
    const lod1 = LOD1_DISTANCE * LOD1_DISTANCE;
    const [L0, L1, L2] = this.lods;
    L0.count = L1.count = L2.count = 0;
    const { phase, yaw, amp, look, seen, looks } = this;
    const turn = MAX_TURN * dt;
    const ampRate = Math.min(1, dt * 8);
    const lookRate = Math.min(1, dt * 5);

    for (let row = 0; row < n; row++) {
      const o = row * AGENT_STRIDE;
      let id: number = b[o + F_RECORD]! | 0;
      if (id < 0 || id >= this.capacity) id = row;
      const i = id; // per-person state index
      // The same person's row in the previous snapshot, if they had a body then.
      const pa = rowStamp[id] === prevStamp ? rowOf[id]! * AGENT_STRIDE : -1;
      let x = b[o]!;
      let y = b[o + 1]!;
      let z = b[o + 2]!;
      if (pa >= 0) {
        x = a[pa]! + (x - a[pa]!) * t;
        y = a[pa + 1]! + (y - a[pa + 1]!) * t;
        z = a[pa + 2]! + (z - a[pa + 2]!) * t;
      } else {
        seen[i] = 0; // a new body: start its animation state afresh
      }
      // Cull first: a sphere around the body against the six frustum planes. NPCs out of view
      // skip animation work entirely; their state is re-initialised when they come back.
      const sy = y + 0.9;
      let visible = true;
      for (let p = 0; p < 6; p++) {
        const pl = planes[p]!;
        if (pl.normal.x * x + pl.normal.y * sy + pl.normal.z * z + pl.constant < -1.1) {
          visible = false;
          break;
        }
      }
      if (!visible) {
        seen[i] = 0;
        continue;
      }

      const vx = b[o + 3]!;
      const vz = b[o + 4]!;
      const speed = Math.sqrt(vx * vx + vz * vz);

      let s = id * APPEARANCE_FLOATS;
      if (s + APPEARANCE_FLOATS > looks.length) s = (id % this.capacity) * APPEARANCE_FLOATS;
      const facing = b[o + F_FACING]!;
      const faced = !Number.isNaN(facing);
      const fresh = !seen[i];
      const v = this.shapes;
      const sh = i * SHAPE;
      if (fresh) {
        seen[i] = 1;
        yaw[i] = faced ? facing : speed > 0.05 ? Math.atan2(-vx, -vz) : looks[s + 7]! * TWO_PI;
        amp[i] = Math.min(1.25, speed / 1.3);
        look[i] = 0;
        this.turnBody[i] = 0;
        this.gestAmt[i] = 0;
        v[sh + E_ARM_R] = v[sh + E_ARM_L] = v[sh + E_BOUNCE] = 1;
        v[sh + E_LEAN] = v[sh + E_HEAD] = 0;
        // Someone already standing when they come into view has been standing a while: they
        // are already standing their own way, not settling into it in front of you.
        this.idleSince[i] = speed < 0.1 ? now - 60_000 : 0;
      }
      // Heading: an explicit facing (seated, standing at a spot) wins; otherwise face travel.
      if (faced || speed > 0.15) {
        const d = wrap((faced ? facing : Math.atan2(-vx, -vz)) - yaw[i]!);
        yaw[i] = yaw[i]! + (d > turn ? turn : d < -turn ? -turn : d);
      }
      // Their walk: their own traits, how they feel and what they carry now. Its shape (everything
      // but the steps) only changes with how they are: worked out again when that does.
      const height = looks[s + 4]!;
      const word = this.currGait ? this.currGait[row]! : 0;
      if (this.shapeKey[i] !== word) this.workOutShape(i, s, word);
      const gf = gaitStepBy(v[sh + W_RATIO]!, speed, height, this.gf, GAIT_PARAMS, v[sh + W_LEG]!);
      amp[i] = amp[i]! + (gf.amp - amp[i]!) * ampRate;
      // Two steps a cycle.
      phase[i] = (phase[i]! + (gf.cadence / 120) * TWO_PI * dt) % (TWO_PI * 64);
      const sit = pa >= 0 ? a[pa + F_POSE]! + (b[o + F_POSE]! - a[pa + F_POSE]!) * t : b[o + F_POSE]!;
      const lookYaw = b[o + F_LOOK]!;
      // Seated people turn their upper body as well as their head to look round; standing
      // people turn their head (and their feet, if it's for long).
      const relAll = Number.isNaN(lookYaw) ? 0 : Math.max(-2.4, Math.min(2.4, wrap(lookYaw - yaw[i]!)));
      const bodyTurn = Math.max(-0.75, Math.min(0.75, relAll * 0.55)) * Math.min(1, Math.max(0, sit * 1.5 - 0.3));
      const rel = Math.max(-1.2, Math.min(1.2, relAll - bodyTurn));
      look[i] = look[i]! + (rel - look[i]!) * lookRate;
      this.turnBody[i] = this.turnBody[i]! + (bodyTurn - this.turnBody[i]!) * lookRate;
      // Standing still with nothing to do, after a few seconds they stand their own way.
      let gk = b[o + F_GESTURE]! | 0;
      if (gk === 0 && speed < 0.1 && sit < 0.1) {
        if (!this.idleSince[i]) this.idleSince[i] = now;
        const idle = (now - this.idleSince[i]!) / 1000;
        // (Hands full, they just stand: no folding arms round a box.)
        if (idle > SETTLE && v[sh + W_HANDS] === 0) {
          const held = v[sh + W_HELD]! | 0;
          const watch = v[sh + W_WATCH]!;
          if (held > 0) gk = held;
          else if (watch >= 0 && (idle - SETTLE + watch) % WATCH_EVERY < 2.4) gk = G_WATCH;
        }
      } else this.idleSince[i] = 0;
      // Gestures ease in and out; the kind sticks until it has eased out. A new one plays from
      // its start.
      if (gk > 0 && (gk !== this.gestKind[i] || this.gestAmt[i]! < 0.01)) this.gestStart[i] = now;
      if (gk > 0) this.gestKind[i] = gk;
      this.gestAmt[i] = fresh ? (gk > 0 ? 1 : 0) : this.gestAmt[i]! + ((gk > 0 ? 1 : 0) - this.gestAmt[i]!) * Math.min(1, dt * 4);
      const pose = this.pose;
      const ga = this.gestAmt[i]!;
      if (ga > 0.01) samplePose(this.gestKind[i]!, (now - this.gestStart[i]!) / 1000, looks[s + 7]!, ga, pose);
      else pose.fill(0);
      // An arm a gesture is using doesn't swing; what's carried is held; posture adds to the
      // gesture's. All eased, so a change of mood or load doesn't snap.
      const gr = ga > 0.01 && (pose[0] !== 0 || pose[1] !== 0) ? 1 - ga : 1;
      const gl = ga > 0.01 && (pose[2] !== 0 || pose[3] !== 0) ? 1 - ga : 1;
      const ease = Math.min(1, dt * 3);
      const armR = (v[sh + E_ARM_R] = v[sh + E_ARM_R]! + (v[sh + W_ARM_R]! * gr - v[sh + E_ARM_R]!) * ease);
      const armL = (v[sh + E_ARM_L] = v[sh + E_ARM_L]! + (v[sh + W_ARM_L]! * gl - v[sh + E_ARM_L]!) * ease);
      const bounce = (v[sh + E_BOUNCE] = v[sh + E_BOUNCE]! + (v[sh + W_BOUNCE]! - v[sh + E_BOUNCE]!) * ease);
      const lean = (v[sh + E_LEAN] = v[sh + E_LEAN]! + (v[sh + W_LEAN]! * (1 - sit) - v[sh + E_LEAN]!) * ease);
      const head = (v[sh + E_HEAD] = v[sh + E_HEAD]! + (v[sh + W_HEAD]! - v[sh + E_HEAD]!) * ease);
      const hold = 1 - Math.max(ga, sit);
      const holdSh = v[sh + W_HOLD_SH]! * hold;
      const holdEl = v[sh + W_HOLD_EL]! * hold;
      pose[0] = pose[0]! + holdSh;
      pose[1] = pose[1]! + holdEl;
      pose[2] = pose[2]! + holdSh;
      pose[3] = pose[3]! + holdEl;
      pose[5] = pose[5]! + lean;
      pose[6] = pose[6]! + head;
      // Standing their own way: those who shift their weight sway more.
      const sway = v[sh + W_SWAY]! * (speed < 0.1 && v[sh + W_SHIFT] === 1 ? 2 : 1);

      const dx = x - cx;
      const dy = y - cy;
      const dz = z - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      const lod = d2 < lod0 ? L0 : d2 < lod1 ? L1 : L2;
      const q = lod.count++ * INSTANCE_STRIDE;
      const out = lod.data;
      out[q] = x;
      out[q + 1] = y;
      out[q + 2] = z;
      out[q + 3] = yaw[i]!;
      out[q + 4] = phase[i]!;
      out[q + 5] = amp[i]!;
      out[q + 6] = b[o + F_BUMP]!;
      out[q + 7] = look[i]!;
      out[q + 8] = looks[s]!;
      out[q + 9] = looks[s + 1]!;
      out[q + 10] = looks[s + 2]!;
      out[q + 11] = looks[s + 3]!;
      out[q + 12] = looks[s + 4]!;
      out[q + 13] = looks[s + 5]!;
      out[q + 14] = looks[s + 6]!;
      out[q + 15] = looks[s + 7]!;
      out[q + 16] = sit;
      // The walk's shape (see character-material.ts): six bits a value.
      out[q + 17] = q6(armR, 0, 2) + 64 * q6(armL, 0, 2) + 4096 * q6(bounce, 0, 2) + 262144 * q6(v[sh + W_WIDTH]!, 0, 1);
      out[q + 18] = q6(v[sh + W_LIMP]!, -1, 1) + 64 * q6(v[sh + W_KNEE]!, 0, 1.5) + 4096 * q6(sway, 0, 2);
      out[q + 19] = this.turnBody[i]!;
      out[q + 20] = pose[0]!;
      out[q + 21] = pose[1]!;
      out[q + 22] = pose[2]!;
      out[q + 23] = pose[3]!;
      out[q + 24] = pose[4]!;
      out[q + 25] = pose[5]!;
      out[q + 26] = pose[6]!;
      out[q + 27] = pose[7]!;
      out[q + 28] = looks[s + 9]!;
      out[q + 29] = looks[s + 10]!;
      out[q + 30] = looks[s + 11]!;
      out[q + 31] = 0;
    }

    const seconds = now / 1000;
    for (const l of this.lods) {
      l.geometry.instanceCount = l.count;
      l.mat.time.value = seconds;
      const buf = l.mat.buffer;
      buf.clearUpdateRanges();
      buf.addUpdateRange(0, l.count * INSTANCE_STRIDE);
      buf.needsUpdate = true;
    }
    this.stats.total = n;
    this.stats.drawn = L0.count + L1.count + L2.count;
    this.stats.near = L0.count;
    this.stats.mid = L1.count;
  }
}
