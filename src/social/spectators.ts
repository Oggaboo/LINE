/**
 * Spectators: the crowd something dramatic draws (a fight), and what each of them does about it.
 *
 * - **Noticing** (Milgram, Bickman and Berkowitz 1969): each passer-by who can see or hear it
 *   decides once whether to look and whether to stop. The chances rise with how many are
 *   already watching, along a saturating curve (with one watching, 42% look and 4% stop; with
 *   fifteen, 86% and 40%), raised by how arresting the scene is and by the person's curiosity.
 * - **Joining** (Granovetter's thresholds): people who hear about it ("FIGHT!", a message from a
 *   friend) come once enough people are already watching, by their own threshold, from
 *   personality: a few instigators come at once, the conformist and incurious only for a big one.
 * - **The ladder**: each watcher keeps choosing, by softmax with hysteresis, between watching
 *   from the rim, pushing to the front, filming, egging them on (gated by how many are already
 *   chanting), standing behind a friend in it, stepping in (friends most, and more often the
 *   bigger the crowd: Philpot et al.), fetching someone with authority, and leaving.
 * - **The ring**: each takes a spot at their own viewing distance (bold and curious nearer),
 *   spaced from the others, on walkable floor, preferring a clear view; walls turn the ring into a
 *   plug in a corridor; the ring moves with the scene; people at the back drift off (rim churn).
 * - **Arousal**: rises with the scene's intensity and with that of the people around (contagion),
 *   and falls with time and when someone with authority is there.
 * - **Authority**: `openLane` lets someone through (those who notice step aside, filmers last);
 *   `disperse` sends everyone off, nearest and most compliant first, filmers last.
 *
 * The module moves people through the natives (holds); the event script plays the scene itself
 * and reads `takeInterveners`, `takeFetchers` and the counts.
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { EventWorld } from '../events/world';

export const SPECTATOR_PARAMS = {
  /** Noticed within this far (m), on its storey, by sight or sound. */
  range: 15,
  /** Milgram: the chance of looking with one person already watching, and with many. */
  lookFew: 0.42,
  lookMany: 0.86,
  /** ...and of stopping. */
  stopFew: 0.04,
  stopMany: 0.4,
  /** Watchers at which social proof has gone half the way from few to many. */
  proofHalf: 5,
  /** How much a fully intense scene adds to the chance of looking and of stopping (of the rest). */
  salienceLook: 0.6,
  salienceStop: 0.15,
  /** Viewing distance (m): the boldest and most curious nearest. */
  near: 1.6,
  far: 4.2,
  /** Spots in the ring keep this far apart (m). */
  spacing: 0.62,
  /** Watchers rethink every so often (s). */
  thinkMin: 1.2,
  thinkMax: 2.6,
  temperature: 0.14,
  stick: 0.15,
  /** People at the rim with little interest leave after about this long (s). */
  rimStay: 40,
  /** At most this many go to fetch someone, and step in at once. */
  maxFetchers: 2,
  maxInterveners: 2,
};

export const SPECTATOR_ROLES = ['watch', 'front', 'film', 'chant', 'side', 'intervene', 'fetch', 'leave'] as const;
export type SpectatorRole = (typeof SPECTATOR_ROLES)[number];

interface Watcher {
  r: number;
  role: SpectatorRole;
  angle: number;
  dist: number;
  spot: Vec3 | null;
  arousal: number;
  since: number;
  nextThink: number;
  /** Granovetter threshold for chanting: chanters nearby needed. */
  chantAt: number;
  /** Which side they're on (index of the principal they're friends with), or -1. */
  side: number;
  leaveAt: number;
}

/** One noticing decision, for checking the Milgram curve: how many were watching, and what they did. */
export interface NoticeRecord {
  watching: number;
  looked: boolean;
  stopped: boolean;
}

export class Spectators {
  /** How intense the scene is now, 0..1 (set by the event). */
  intensity = 0;
  /** Someone with authority is there (arousal falls; nobody new joins). */
  authorityHere = false;
  /** Noise the crowd makes (0..1): chanting, shouting. */
  noise = 0;
  /** Every noticing decision (see NoticeRecord). */
  readonly notices: NoticeRecord[] = [];
  /** Peak counts, for the log. */
  peak = { watching: 0, filming: 0, chanting: 0 };
  private readonly watchers = new Map<number, Watcher>();
  /** People who have decided about it (looked, or not). */
  private readonly decided = new Set<number>();
  /** People who heard about it and may come (by threshold), with when they heard. */
  private readonly attracted = new Map<number, number>();
  private interveners: number[] = [];
  private fetchers: number[] = [];
  private nextScan = -Infinity;
  private dispersing = false;
  private last = NaN;
  private readonly pos = new Float64Array(3);
  private readonly tmp = new Float64Array(3);
  private readonly scores = new Float64Array(SPECTATOR_ROLES.length);
  private readonly allowed = new Uint8Array(SPECTATOR_ROLES.length);

  constructor(
    /** Where it's happening (moves with it: see moveTo). */
    readonly focus: Vec3,
    /** The people in it: never spectators. */
    private readonly principals: readonly number[],
    private readonly rng: Rng,
    /** Who should never be cast as a spectator (staff, say). */
    private readonly exclude: (r: number) => boolean = () => false,
  ) {}

  get watching(): number {
    let n = 0;
    for (const w of this.watchers.values()) if (w.role !== 'leave' && w.role !== 'fetch') n++;
    return n;
  }

  count(role: SpectatorRole): number {
    let n = 0;
    for (const w of this.watchers.values()) if (w.role === role) n++;
    return n;
  }

  /** Everyone watching now (records). */
  members(): number[] {
    return [...this.watchers.values()].filter((w) => w.role !== 'leave').map((w) => w.r);
  }

  /** People who decided to step in since the last call (the event plays it out). */
  takeInterveners(): number[] {
    const out = this.interveners;
    this.interveners = [];
    return out;
  }

  /** People who went to fetch someone with authority since the last call. */
  takeFetchers(): number[] {
    const out = this.fetchers;
    this.fetchers = [];
    return out;
  }

  /** The scene moved (one of them shoved back): the ring moves with it. */
  moveTo(w: EventWorld, x: number, y: number, z: number): void {
    const dx = x - this.focus.x;
    const dz = z - this.focus.z;
    if (Math.hypot(dx, dz) < 0.8) return;
    this.focus.x = x;
    this.focus.y = y;
    this.focus.z = z;
    for (const m of this.watchers.values()) if (m.spot && m.role !== 'leave') this.place(w, m);
  }

  /**
   * Someone shouted about it ("FIGHT!") or it went round by phone: everyone who heard (or got the
   * message) may come, by their threshold.
   */
  attract(w: EventWorld, people: readonly number[]): void {
    for (const r of people) if (!this.attracted.has(r) && !this.principals.includes(r) && !this.exclude(r)) this.attracted.set(r, w.time);
  }

  /** Someone with authority coming through from `from`: those in the way step aside. */
  openLane(w: EventWorld, from: Vec3): void {
    const fx = this.focus.x - from.x;
    const fz = this.focus.z - from.z;
    const L = Math.hypot(fx, fz) || 1;
    for (const m of this.watchers.values()) {
      if (!m.spot || m.role === 'leave') continue;
      const qx = m.spot.x - from.x;
      const qz = m.spot.z - from.z;
      const along = (qx * fx + qz * fz) / L;
      const lat = (qx * fz - qz * fx) / L;
      if (along < -0.5 || along > L || Math.abs(lat) > 1.1) continue;
      // Step aside, round the ring away from the lane (filmers barely move).
      if (m.role === 'film' && this.rng.next() < 0.6) continue;
      m.angle += (lat >= 0 ? 1 : -1) * (0.6 + 0.3 * this.rng.next());
      this.place(w, m);
    }
  }

  /**
   * Everyone is sent away (by `by`, someone with authority): the nearest to them and the most
   * compliant go first, those filming and the most worked up last.
   */
  disperse(w: EventWorld, by: number): void {
    this.dispersing = true;
    w.positionOf(by, this.tmp);
    const t = w.time;
    for (const m of this.watchers.values()) {
      if (m.role === 'leave') continue;
      const pe = w.personality(m.r);
      w.positionOf(m.r, this.pos);
      const d = Math.hypot(this.pos[0]! - this.tmp[0]!, this.pos[2]! - this.tmp[2]!);
      let delay = 1 + 0.35 * d + 6 * (1 - pe.conformity) * (1 - pe.politeness) + 5 * m.arousal + this.rng.range(0, 3);
      if (m.role === 'film') delay += this.rng.range(8, 20);
      if (m.role === 'side') delay += this.rng.range(2, 6);
      m.leaveAt = Math.min(m.leaveAt, t + delay);
    }
  }

  /** Call every tick: noticing, joining, choices, the ring, arousal, leaving. */
  step(w: EventWorld): void {
    const t = w.time;
    const dt = Number.isNaN(this.last) ? 0 : Math.min(1, t - this.last);
    this.last = t;
    if (t >= this.nextScan) {
      this.nextScan = t + 0.5;
      if (!this.dispersing && !this.authorityHere) this.scan(w);
      this.join(w);
    }
    // Noise: chanting and shouting, falling away.
    let chant = 0;
    for (const m of this.watchers.values()) if (m.role === 'chant') chant++;
    const target = Math.min(1, 0.04 * chant + 0.02 * this.watching * this.intensity);
    this.noise += (target - this.noise) * Math.min(1, dt * 0.8);
    this.peak.watching = Math.max(this.peak.watching, this.watching);
    this.peak.chanting = Math.max(this.peak.chanting, chant);
    this.peak.filming = Math.max(this.peak.filming, this.count('film'));
    for (const m of [...this.watchers.values()]) {
      if (m.role === 'leave') continue;
      // Someone else sent them on their way (or they lost their body): they've gone.
      if (!w.hasBody(m.r) || (m.spot && !w.isHeld(m.r))) {
        m.role = 'leave';
        continue;
      }
      this.feel(m, dt);
      if (t >= m.leaveAt) {
        this.leave(w, m);
        continue;
      }
      if (t >= m.nextThink) {
        m.nextThink = t + this.rng.range(SPECTATOR_PARAMS.thinkMin, SPECTATOR_PARAMS.thinkMax);
        this.think(w, m);
      }
    }
  }

  /** The scene is over: everyone still watching drifts off over the next half minute. */
  end(w: EventWorld): void {
    this.intensity = 0;
    this.dispersing = true;
    const t = w.time;
    for (const m of this.watchers.values()) if (m.role !== 'leave') m.leaveAt = Math.min(m.leaveAt, t + this.rng.range(2, 25) + (m.role === 'film' ? 5 : 0));
  }

  /** Lets everyone still held go at once (the event is being stopped). */
  releaseAll(w: EventWorld): void {
    for (const m of this.watchers.values()) {
      if (m.role === 'leave') continue;
      m.role = 'leave';
      if (w.isHeld(m.r)) w.release(m.r);
    }
  }

  // ---------------------------------------------------------------------------------------------

  /** Milgram's curve: from `few` with one watching towards `many`, half way at proofHalf more. */
  private proof(few: number, many: number, n: number): number {
    const k = Math.max(0, n - 1);
    return few + (many - few) * (k / (k + SPECTATOR_PARAMS.proofHalf));
  }

  /** People in sight or earshot who haven't decided yet decide: look? stop? */
  private scan(w: EventWorld): void {
    const P = SPECTATOR_PARAMS;
    const f = this.focus;
    const n = this.watching;
    const loud = 0.35 + 0.65 * Math.max(this.noise, this.intensity * 0.6);
    w.forEachNear(f.x, f.y, f.z, P.range, (r) => {
      // (Someone on a casual stop, talking or on a call, is free to notice: the event takes over.)
      if (this.decided.has(r) || this.principals.includes(r) || this.exclude(r) || (w.isHeld(r) && !w.isCasual?.(r))) return;
      if (w.isSeated(r)) return; // in a lesson
      const seen = w.sees(r, f.x, f.y, f.z, P.range);
      if (!seen && w.hearsAt(f.x, f.y, f.z, r, loud) !== 'clear') return;
      this.decided.add(r);
      const pe = w.personality(r);
      const s = this.intensity;
      let pLook = this.proof(P.lookFew, P.lookMany, Math.max(1, n));
      pLook += (1 - pLook) * P.salienceLook * s;
      pLook *= 0.75 + 0.5 * pe.curiosity;
      let pStop = this.proof(P.stopFew, P.stopMany, Math.max(1, n));
      pStop += (1 - pStop) * P.salienceStop * s;
      pStop *= 0.5 + pe.curiosity;
      const looked = this.rng.next() < Math.min(1, pLook);
      const stopped = looked && this.rng.next() < Math.min(1, pStop / Math.max(0.01, Math.min(1, pLook)));
      this.notices.push({ watching: n, looked, stopped });
      if (!looked) return;
      if (!stopped) {
        // Rubbernecking: keep going, but slow down and look.
        w.lookAt(r, f.x, f.z, 3);
        w.slow(r, 1.5);
        return;
      }
      this.add(w, r, false);
    });
  }

  /** People who heard about it come, once enough are watching (their threshold). */
  private join(w: EventWorld): void {
    if (this.dispersing || this.authorityHere || !this.attracted.size) return;
    const n = this.watching;
    const t = w.time;
    for (const [r, heard] of this.attracted) {
      if (this.watchers.has(r) || (w.isHeld(r) && !w.isCasual?.(r)) || w.isSeated(r) || !w.hasBody(r)) {
        if (t - heard > 2) this.attracted.delete(r);
        continue;
      }
      const pe = w.personality(r);
      // Thresholds: 0 for the most curious and bold, up to about 35 watchers for the incurious
      // conformist (they come only for a big one).
      const theta = Math.round(35 * (1 - pe.curiosity) * (0.4 + 0.6 * pe.conformity) * (1 - 0.5 * pe.boldness));
      if (n >= theta && this.rng.next() < 0.3 + 0.5 * this.intensity) {
        this.attracted.delete(r);
        this.decided.add(r);
        this.add(w, r, true);
      } else if (t - heard > 30) this.attracted.delete(r); // lost interest
    }
  }

  private add(w: EventWorld, r: number, running: boolean): void {
    const P = SPECTATOR_PARAMS;
    const pe = w.personality(r);
    w.positionOf(r, this.pos);
    const f = this.focus;
    let side = -1;
    this.principals.forEach((p, k) => {
      if (w.relation(r, p) >= 0.4) side = k;
    });
    const m: Watcher = {
      r,
      role: side >= 0 ? 'side' : 'watch',
      angle: Math.atan2(this.pos[0]! - f.x, this.pos[2]! - f.z),
      dist: P.near + (P.far - P.near) * (1 - (0.5 * pe.boldness + 0.5 * pe.curiosity)),
      spot: null,
      arousal: 0.3 * this.intensity,
      since: w.time,
      nextThink: w.time + this.rng.range(0.5, 1.5),
      // (0 for the bold and unconforming: they start it.)
      chantAt: Math.max(0, Math.round(10 * pe.conformity * (1 - pe.boldness) + 3 * pe.politeness - 2)),
      side,
      leaveAt: Infinity,
    };
    if (side >= 0) m.dist = Math.min(m.dist, 1.4);
    this.watchers.set(r, m);
    this.place(w, m);
    if (running) w.hurry(r, 1.7, 12);
  }

  /** A spot in the ring for m: their angle and distance, free, walkable, with a view if possible. */
  private place(w: EventWorld, m: Watcher): void {
    const P = SPECTATOR_PARAMS;
    const f = this.focus;
    let best: Vec3 | null = null;
    let bestScore = Infinity;
    let bestA = m.angle;
    let bestD = m.dist;
    // The viewer, if watching from the crowd: one of the front row. Nobody stands on them or
    // between them and it (a crowd lets the person at the front see; so does a game camera).
    const v = w.viewer;
    const viewer = v && Math.abs(v.y - f.y) < 2 && Math.hypot(v.x - f.x, v.z - f.z) < P.far + 2 ? v : null;
    for (const dd of [0, 0.6, 1.2, 1.8]) {
      const d = m.dist + dd;
      for (let k = 0; k <= 10; k++) {
        const da = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 0.28;
        const a = m.angle + da;
        const x = f.x + Math.sin(a) * d;
        const z = f.z + Math.cos(a) * d;
        if (!w.walkableNear(x, f.y, z, 0.25, this.tmp)) continue;
        const sx = this.tmp[0]!, sz = this.tmp[2]!;
        if (Math.hypot(sx - f.x, sz - f.z) < P.near * 0.8) continue;
        // Taken?
        let free = true;
        let blocked = 0;
        for (const o of this.watchers.values()) {
          if (o === m || !o.spot || o.role === 'leave') continue;
          const ox = o.spot.x - sx, oz = o.spot.z - sz;
          if (ox * ox + oz * oz < P.spacing * P.spacing) {
            free = false;
            break;
          }
          // Someone between here and it: the view is blocked.
          const vx = f.x - sx, vz = f.z - sz;
          const L = Math.hypot(vx, vz) || 1;
          const along = (ox * vx + oz * vz) / L;
          if (along > 0 && along < L - 0.5 && Math.abs((ox * vz - oz * vx) / L) < 0.35) blocked++;
        }
        let inTheWay = 0;
        if (viewer) {
          const ox = sx - viewer.x, oz = sz - viewer.z;
          if (ox * ox + oz * oz < P.spacing * P.spacing) continue;
          const vx = f.x - viewer.x, vz = f.z - viewer.z;
          const L = Math.hypot(vx, vz) || 1;
          const along = (ox * vx + oz * vz) / L;
          if (along > 0.3 && along < L - 0.3 && Math.abs((ox * vz - oz * vx) / L) < 0.5) inTheWay = 1;
        }
        if (!free) continue;
        // A view matters more to those at the front and filming.
        const wantsView = m.role === 'front' || m.role === 'film' ? 1.5 : 0.5;
        const score = Math.abs(da) * 1.5 + dd * 0.8 + blocked * wantsView + inTheWay * 4;
        if (score < bestScore) {
          bestScore = score;
          best = { x: sx, y: this.tmp[1]!, z: sz };
          bestA = a;
          bestD = d;
        }
      }
      if (best && bestScore < 0.6) break;
    }
    if (!best) {
      // Nowhere free: watch from where they are.
      w.positionOf(m.r, this.pos);
      best = { x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! };
    } else {
      m.angle = bestA;
      m.dist = bestD;
    }
    m.spot = best;
    w.goTo(m.r, best, Math.atan2(-(f.x - best.x), -(f.z - best.z)));
  }

  /** Arousal: towards the scene's intensity and the people around, down with authority there. */
  private feel(m: Watcher, dt: number): void {
    let near = 0;
    let n = 0;
    if (m.spot) {
      for (const o of this.watchers.values()) {
        if (o === m || !o.spot || o.role === 'leave') continue;
        if (Math.abs(o.spot.x - m.spot.x) < 3 && Math.abs(o.spot.z - m.spot.z) < 3) {
          near += o.arousal;
          n++;
        }
      }
    }
    const target = Math.min(1, 0.65 * this.intensity + (n ? 0.35 * (near / n) : 0) + (m.role === 'chant' ? 0.1 : 0)) * (this.authorityHere ? 0.4 : 1);
    m.arousal += (target - m.arousal) * Math.min(1, dt * (target > m.arousal ? 0.5 : 0.15));
  }

  /** The ladder, by softmax with hysteresis. */
  private think(w: EventWorld, m: Watcher): void {
    const P = SPECTATOR_PARAMS;
    const pe = w.personality(m.r);
    const a = m.arousal;
    const s = this.scores;
    const ok = this.allowed;
    ok.fill(1);
    const n = this.watching;
    let chanting = 0;
    for (const o of this.watchers.values()) if (o.role === 'chant') chanting++;
    const rel = m.side >= 0 ? w.relation(m.r, this.principals[m.side]!) : 0;
    const t = w.time;
    s[0] = 0.45 + 0.3 * pe.curiosity; // watch
    s[1] = 0.05 + 0.5 * pe.boldness + 0.35 * a + 0.2 * pe.curiosity - 0.2 * pe.politeness; // front
    s[2] = -0.05 + 0.45 * (1 - pe.conformity) + 0.3 * pe.curiosity + 0.25 * a; // film
    s[3] = 0.05 + 0.6 * a + 0.3 * pe.boldness - 0.35 * pe.politeness; // chant
    if (chanting < m.chantAt) ok[3] = 0; // Granovetter: not until enough others are
    s[4] = 0.3 + 0.6 * rel; // side
    if (m.side < 0) ok[4] = 0;
    // Step in: friends most; bold or decent strangers sometimes; more likely the bigger the
    // crowd (more people who might); only once it's properly going.
    s[5] = -0.55 + 0.9 * rel + 0.35 * pe.boldness + 0.25 * pe.politeness + 0.015 * Math.min(n, 30) + 0.25 * this.intensity;
    if (this.intensity < 0.4 || this.authorityHere || this.dispersing) ok[5] = 0;
    // Fetch someone: the rule-minded and uneasy.
    s[6] = -0.45 + 0.4 * pe.conformity + 0.35 * pe.politeness + 0.3 * (1 - pe.boldness) - 0.3 * a;
    if (this.intensity < 0.4 || this.authorityHere || this.dispersing || this.count('fetch') + this.fetchers.length >= P.maxFetchers) ok[6] = 0;
    // Leave: bored, uneasy, or late.
    const stayed = t - m.since;
    s[7] = -0.2 + 0.4 * (1 - pe.curiosity) - 0.5 * a + (stayed > P.rimStay ? 0.3 : 0) + (m.dist > 3.5 ? 0.15 : 0);
    if (m.role === 'intervene' || m.role === 'fetch') {
      // Committed: the event plays those out.
      return;
    }
    const cur = SPECTATOR_ROLES.indexOf(m.role);
    let max = -Infinity;
    for (let k = 0; k < s.length; k++) {
      if (!ok[k]) continue;
      if (k === cur) s[k] = s[k]! + P.stick;
      max = Math.max(max, s[k]!);
    }
    let sum = 0;
    const ws: number[] = [];
    for (let k = 0; k < s.length; k++) {
      const e = ok[k] ? Math.exp((s[k]! - max) / P.temperature) : 0;
      ws.push(e);
      sum += e;
    }
    let u = this.rng.next() * sum;
    let pick = cur >= 0 ? cur : 0;
    for (let k = 0; k < s.length; k++) {
      if (!ok[k]) continue;
      pick = k;
      u -= ws[k]!;
      if (u <= 0) break;
    }
    const role = SPECTATOR_ROLES[pick]!;
    if (role === m.role) {
      this.act(w, m);
      return;
    }
    const prev = m.role;
    m.role = role;
    switch (role) {
      case 'front':
        m.dist = SPECTATOR_PARAMS.near;
        this.place(w, m);
        break;
      case 'film':
        m.dist = Math.max(SPECTATOR_PARAMS.near + 0.3, Math.min(m.dist, 2.6));
        this.place(w, m);
        break;
      case 'side':
        m.dist = 1.3;
        this.place(w, m);
        break;
      case 'intervene':
        if (this.interveners.length + this.count('intervene') - 1 >= P.maxInterveners) {
          m.role = prev;
          break;
        }
        this.interveners.push(m.r);
        break;
      case 'fetch':
        this.fetchers.push(m.r);
        break;
      case 'leave':
        this.leave(w, m);
        return;
      default:
        if (prev === 'front' || prev === 'film') {
          m.dist = SPECTATOR_PARAMS.near + (SPECTATOR_PARAMS.far - SPECTATOR_PARAMS.near) * (1 - (0.5 * pe.boldness + 0.5 * pe.curiosity));
          this.place(w, m);
        }
    }
    this.act(w, m);
  }

  /** What they do where they stand. */
  private act(w: EventWorld, m: Watcher): void {
    const f = this.focus;
    w.lookAt(m.r, f.x, f.z, 3);
    if (m.role === 'film') w.gesture(m.r, 'phone', 3);
    else if (m.role === 'chant') {
      w.gesture(m.r, 'cheer', 2.5);
      if (this.rng.next() < 0.35) w.say(m.r, 'chant');
    } else if (m.role === 'side' && this.rng.next() < 0.3) w.say(m.r, 'egg', this.principals[m.side]);
    else if (m.role === 'front' && this.rng.next() < 0.15) w.say(m.r, 'ooh');
  }

  private leave(w: EventWorld, m: Watcher): void {
    m.role = 'leave';
    if (w.isHeld(m.r)) w.release(m.r);
  }

  /** Marks someone who stepped in or fetched help as done (back to watching or gone). */
  done(w: EventWorld, r: number, stay: boolean): void {
    const m = this.watchers.get(r);
    if (!m) return;
    if (stay) {
      m.role = 'watch';
      this.place(w, m);
    } else this.leave(w, m);
  }
}
