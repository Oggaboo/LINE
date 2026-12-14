/**
 * Replay: record what the simulation showed, and play it back.
 *
 * The page keeps the snapshots the simulation sends (every person's position, motion, pose,
 * gesture), packed to 16 bytes a person instead of 44, at `hz` frames a second (10 by default:
 * playback interpolates between them as live play does), with the lines said, doors and lights,
 * the clock and the event under way. A memory cap (`maxBytes`) keeps the newest frames.
 *
 * Playing back draws those frames instead of the live simulation (which is paused): play, pause,
 * seek, speed (0.25x to 4x), and the camera is free. Nothing is re-simulated, so a replay costs
 * drawing only: it can show more people at a given frame rate than the live world (measured by
 * the replay benchmark, src/devtools/replay-bench.ts).
 *
 * No three.js or DOM here: tests and benchmarks run it in Node.
 */
import { AGENT_STRIDE, F_BUMP, F_FACING, F_GESTURE, F_LOOK, F_POSE, F_RECORD } from '../sim/protocol';

/** Bytes per person per frame. */
export const REPLAY_BYTES_PER_PERSON = 16;
/** Position resolution (m): 2.5 cm, so +-819 m around the recording's origin. */
const POS = 0.025;
/** Velocity resolution (m/s). */
const VEL = 0.04;
const TWO_PI = Math.PI * 2;

/**
 * One packed frame: arrays per field (x, y, z as Int16; vx, vz as Int8; bump, look, pose,
 * facing, gesture as Uint8; record ids as 24-bit), so encoding and decoding are straight loops.
 */
export interface PackedFrame {
  n: number;
  data: Uint8Array;
}

const layout = (n: number) => {
  const o16 = 0;
  const o8 = 6 * n; // after three Int16 arrays
  return { x: o16, y: o16 + 2 * n, z: o16 + 4 * n, vx: o8, vz: o8 + n, bump: o8 + 2 * n, look: o8 + 3 * n, pose: o8 + 4 * n, facing: o8 + 5 * n, gesture: o8 + 6 * n, rec: o8 + 7 * n };
};

const ANG = 254 / TWO_PI;
/** An angle (any) as 0..253, 255 for none. */
const angle8 = (a: number) => {
  if (a !== a) return 255; // NaN
  let u = (a + Math.PI) * ANG; // -pi..pi -> 0..254 (angles from the simulation are in range)
  if (u < 0 || u >= 254) u = ((((a + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) * ANG;
  const r = (u + 0.5) | 0;
  return r >= 254 ? 0 : r;
};
const unangle8 = (b: number) => (b === 255 ? NaN : b / ANG - Math.PI);
/** Round to the nearest whole number and clamp to +-lim (lim < 2^30). */
const q = (v: number, lim: number) => {
  const r = v >= 0 ? (v + 0.5) | 0 : -((-v + 0.5) | 0);
  return r > lim ? lim : r < -lim ? -lim : r;
};
const u8 = (v: number) => {
  const r = (v * 255 + 0.5) | 0;
  return r < 0 ? 0 : r > 255 ? 255 : r;
};

/** Packs a snapshot (AGENT_STRIDE floats a person) around `origin` (x, z). */
export function encodeFrame(agents: Float32Array, ox = 0, oz = 0, into?: Uint8Array): PackedFrame {
  const n = Math.floor(agents.length / AGENT_STRIDE);
  const bytes = n * REPLAY_BYTES_PER_PERSON;
  const data = into && into.byteLength >= bytes ? into.subarray(0, bytes) : new Uint8Array(bytes);
  const L = layout(n);
  const i16 = new Int16Array(data.buffer, data.byteOffset, 3 * n);
  const i8 = new Int8Array(data.buffer, data.byteOffset + L.vx, 2 * n);
  const invPos = 1 / POS;
  const invVel = 1 / VEL;
  for (let k = 0, o = 0; k < n; k++, o += AGENT_STRIDE) {
    i16[k] = q((agents[o]! - ox) * invPos, 32767);
    i16[n + k] = q(agents[o + 1]! * 100, 32767);
    i16[2 * n + k] = q((agents[o + 2]! - oz) * invPos, 32767);
    i8[k] = q(agents[o + 3]! * invVel, 127);
    i8[n + k] = q(agents[o + 4]! * invVel, 127);
    data[L.bump + k] = u8(agents[o + F_BUMP]!);
    data[L.look + k] = angle8(agents[o + F_LOOK]!);
    data[L.pose + k] = u8(agents[o + F_POSE]!);
    data[L.facing + k] = angle8(agents[o + F_FACING]!);
    data[L.gesture + k] = agents[o + F_GESTURE]! & 255;
    const id = agents[o + F_RECORD]! | 0;
    const r = L.rec + 3 * k;
    data[r] = id & 255;
    data[r + 1] = (id >> 8) & 255;
    data[r + 2] = (id >> 16) & 255;
  }
  return { n, data };
}

/** Unpacks a frame into `out` (AGENT_STRIDE floats a person); returns `out` or a new array. */
export function decodeFrame(f: PackedFrame, ox = 0, oz = 0, out?: Float32Array): Float32Array {
  const n = f.n;
  const len = n * AGENT_STRIDE;
  const a = out && out.length === len ? out : new Float32Array(len);
  const d = f.data;
  const L = layout(n);
  const i16 = new Int16Array(d.buffer, d.byteOffset, 3 * n);
  const i8 = new Int8Array(d.buffer, d.byteOffset + L.vx, 2 * n);
  for (let k = 0, o = 0; k < n; k++, o += AGENT_STRIDE) {
    a[o] = i16[k]! * POS + ox;
    a[o + 1] = i16[n + k]! * 0.01;
    a[o + 2] = i16[2 * n + k]! * POS + oz;
    a[o + 3] = i8[k]! * VEL;
    a[o + 4] = i8[n + k]! * VEL;
    a[o + F_BUMP] = d[L.bump + k]! / 255;
    a[o + F_LOOK] = unangle8(d[L.look + k]!);
    a[o + F_POSE] = d[L.pose + k]! / 255;
    a[o + F_FACING] = unangle8(d[L.facing + k]!);
    a[o + F_GESTURE] = d[L.gesture + k]!;
    a[o + F_RECORD] = d[L.rec + 3 * k]! | (d[L.rec + 3 * k + 1]! << 8) | (d[L.rec + 3 * k + 2]! << 16);
  }
  return a;
}

/** What else a frame carries (all optional). */
export interface FrameExtras {
  /** World clock (s since midnight). */
  clock?: number;
  /** Lines said since the last frame. */
  speech?: ReadonlyArray<{ record: number; text: string; loud: number }>;
  /** Doors and lights, when they changed. */
  world?: { doors: Float32Array; lights: Uint8Array };
  /** The event under way, in words. */
  event?: string;
  /** Vehicles (see VEHICLE_STRIDE in src/traffic/traffic.ts), on maps with traffic. */
  vehicles?: Float32Array;
  /** The street's lights (see StreetLights.write in src/traffic/street.ts), on maps with roads. */
  lights?: Float32Array;
  /** How each person is walking (src/social/gait.ts packGaitState), in row order: 2 bytes a person. */
  gait?: Uint16Array;
}

export interface ReplayFrame extends FrameExtras {
  /** Simulation time (s): frames are played back by it. */
  t: number;
  packed: PackedFrame;
}

export interface RecorderOptions {
  /** Frames kept a second, at most (default 10). */
  hz?: number;
  /**
   * People-frames packed a second, at most (default 300,000): big crowds are kept at fewer
   * frames a second (100,000 people: 3), down to 2, so recording stays cheap.
   */
  budget?: number;
  /** Memory cap for packed frames (default 256 MB): the oldest go first. */
  maxBytes?: number;
}

/** Keeps the newest frames, decimated to `hz`, under a memory cap. */
export class ReplayRecorder {
  readonly frames: ReplayFrame[] = [];
  hz: number;
  budget: number;
  maxBytes: number;
  /** Bytes held now. */
  bytes = 0;
  /** Off: snapshots are ignored. */
  enabled = true;
  /** Lines said between kept frames, carried to the next one kept. */
  private speech: Array<{ record: number; text: string; loud: number }> = [];
  private world?: FrameExtras['world'];
  /** Origin for packed positions (the first snapshot's mean, roughly the map's middle). */
  ox = 0;
  oz = 0;
  private originSet = false;
  /** Time spent packing (ms, total) and frames packed: the recording's cost. */
  readonly cost = { ms: 0, frames: 0 };

  constructor(opts: RecorderOptions = {}) {
    this.hz = opts.hz ?? 10;
    this.budget = opts.budget ?? 300_000;
    this.maxBytes = opts.maxBytes ?? 256 * 1024 * 1024;
  }

  /** Offers a snapshot taken at simulation time `t`; kept if it's time for the next frame. */
  add(agents: Float32Array, t: number, extras: FrameExtras = {}): boolean {
    if (!this.enabled) return false;
    if (extras.speech?.length) this.speech.push(...extras.speech);
    if (extras.world) this.world = { doors: extras.world.doors.slice(), lights: extras.world.lights.slice() };
    if (this.frames.length && t < this.end) this.clear(); // the world was restarted (a jump back, a new map)
    const last = this.frames.at(-1);
    const n = agents.length / AGENT_STRIDE;
    const hz = Math.max(2, Math.min(this.hz, this.budget / Math.max(1, n)));
    if (last && t - last.t < 1 / hz - 1e-6) return false;
    if (!this.originSet) this.setOrigin(agents);
    const t0 = performance.now();
    const packed = encodeFrame(agents, this.ox, this.oz);
    this.cost.ms += performance.now() - t0;
    this.cost.frames++;
    const frame: ReplayFrame = { t, packed, clock: extras.clock, event: extras.event };
    if (extras.vehicles) {
      frame.vehicles = extras.vehicles.slice();
      this.bytes += frame.vehicles.byteLength;
    }
    if (extras.lights) {
      frame.lights = extras.lights.slice();
      this.bytes += frame.lights.byteLength;
    }
    if (extras.gait) {
      frame.gait = extras.gait.slice();
      this.bytes += frame.gait.byteLength;
    }
    if (this.speech.length) frame.speech = this.speech.splice(0);
    if (this.world) {
      frame.world = this.world;
      this.world = undefined;
    }
    this.frames.push(frame);
    this.bytes += packed.data.byteLength;
    while (this.bytes > this.maxBytes && this.frames.length > 2) {
      const old = this.frames.shift()!;
      this.bytes -= old.packed.data.byteLength + (old.vehicles?.byteLength ?? 0) + (old.gait?.byteLength ?? 0);
    }
    return true;
  }

  private setOrigin(agents: Float32Array): void {
    const n = Math.floor(agents.length / AGENT_STRIDE);
    let x = 0;
    let z = 0;
    for (let o = 0; o < agents.length; o += AGENT_STRIDE) {
      x += agents[o]!;
      z += agents[o + 2]!;
    }
    this.ox = n ? Math.round(x / n) : 0;
    this.oz = n ? Math.round(z / n) : 0;
    this.originSet = true;
  }

  clear(): void {
    this.frames.length = 0;
    this.bytes = 0;
    this.speech = [];
    this.originSet = false;
    this.cost.ms = 0;
    this.cost.frames = 0;
  }

  /** First and last simulation time held. */
  get start(): number {
    return this.frames[0]?.t ?? 0;
  }
  get end(): number {
    return this.frames.at(-1)?.t ?? 0;
  }
  /** Seconds held. */
  get duration(): number {
    return this.end - this.start;
  }

  /** The last frame at or before t (index). */
  indexAt(t: number): number {
    const f = this.frames;
    let lo = 0;
    let hi = f.length - 1;
    if (hi < 0) return -1;
    if (t <= f[0]!.t) return 0;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (f[mid]!.t <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

/** What the player hands the renderer when a frame comes up. */
export interface ReplayStep {
  agents: Float32Array;
  frame: ReplayFrame;
  /** Real milliseconds until the next frame comes up (for interpolation). */
  tickMs: number;
}

/**
 * Plays a recording: a time cursor (simulation seconds) moved by real time x speed. `advance`
 * returns the frame to show when the cursor reaches a new one (decoded into a small pool of
 * buffers the renderer hands back with `release`).
 */
export class ReplayPlayer {
  t: number;
  speed = 1;
  playing = true;
  /** Loop back to the start at the end (benchmarks); otherwise it stops there. */
  loop = false;
  private shown = -1;
  private readonly pool: Float32Array[] = [];
  private readonly mine = new WeakSet<Float32Array>();
  /** Time spent unpacking (ms, total) and frames unpacked. */
  readonly cost = { ms: 0, frames: 0 };

  constructor(
    readonly rec: ReplayRecorder,
    from = rec.start,
  ) {
    this.t = from;
  }

  seek(t: number): void {
    this.t = Math.max(this.rec.start, Math.min(this.rec.end, t));
    this.shown = -1;
  }

  /** Moves the cursor on by `realSeconds`; the frame to show if a new one came up, else null. */
  advance(realSeconds: number): ReplayStep | null {
    const rec = this.rec;
    if (!rec.frames.length) return null;
    if (this.playing) this.t += realSeconds * this.speed;
    if (this.t >= rec.end) {
      if (this.loop && rec.duration > 0) {
        this.t = rec.start;
        this.shown = -1;
      } else {
        this.t = rec.end;
        this.playing = false;
      }
    }
    const k = rec.indexAt(this.t);
    if (k === this.shown) return null;
    this.shown = k;
    const frame = rec.frames[k]!;
    const len = frame.packed.n * AGENT_STRIDE;
    let buf = this.pool.pop();
    if (!buf || buf.length !== len) {
      buf = new Float32Array(len);
      this.mine.add(buf);
    }
    const t0 = performance.now();
    decodeFrame(frame.packed, rec.ox, rec.oz, buf);
    this.cost.ms += performance.now() - t0;
    this.cost.frames++;
    const next = rec.frames[k + 1];
    const tickMs = next ? ((next.t - frame.t) * 1000) / Math.max(0.01, this.speed) : 100;
    return { agents: buf, frame, tickMs };
  }

  /** True if `buf` came from this player (hand it back with release, not to the simulation). */
  owns(buf: Float32Array): boolean {
    return this.mine.has(buf);
  }

  release(buf: Float32Array): void {
    if (this.mine.has(buf) && this.pool.length < 4) this.pool.push(buf);
  }
}
