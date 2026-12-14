/**
 * Encounters: what people do as they pass one another (docs/engine/encounters.md).
 *
 *  - Glances between strangers (civil inattention, Goffman 1963): a brief look at someone coming
 *    towards you, from several metres off, then eyes down as you pass within about 2.4 m (8 ft).
 *    How many looks a stranger gets: none, one, or two or three (Zuckerman, Miserandino and
 *    Bernieri 1983 counted these in lifts: about half one glance, about a third more). The
 *    setting's `gaze` norm scales it; people on the phone look half as much.
 *  - People who know each other: familiar strangers (the same faces on the same train every day,
 *    never spoken to; Milgram 1972) get a longer look, sometimes a nod; acquaintances nod or say
 *    hello, and are answered; friends stop to talk if neither is pressed for time, in the middle
 *    of the flow where they met (Whyte 1980), then carry on. A face they know stands out even
 *    while they're taking in nobody else (Tong and Nakayama 1999: one's own face, at least).
 *  - Looking where others look (Gallup et al. 2012, PNAS 109:7245): a passer-by within about 2 m
 *    of a group standing and looking at something looks too with chance m N^k / (T^k + N^k) for
 *    a group of N; about one in seven of those stops, and joins the group. Their share is of
 *    everyone passing, so it's decided whether or not the passer-by is meeting someone, and
 *    looks at a person (a glance, a greeting, a conversation) aren't something to follow.
 *  - People who approach passers-by (leafleters, fundraisers, NpcRecord.approach): they turn to
 *    someone coming their way and make their pitch; most walk on, a few stop.
 *
 * Only people simulated in full detail (near the viewer) take part: this is what the eye sees.
 */
import type { Vec3 } from '../core/math';
import type { EventWorld } from '../events/world';
import { hash01 } from './pace';

export interface EncounterParams {
  /** Glances start at up to this distance (m), at someone coming towards you, ahead. */
  glanceFar: number;
  /** ...and stop here (m): closer, eyes go down as you pass (Goffman's 8 ft). */
  glanceNear: number;
  /** How far ahead counts as ahead: the cosine of the half-angle. */
  cone: number;
  /** How fast someone must be coming closer to count as coming towards you (m/s). */
  closing: number;
  /** Chances of no glance, one, two and three at a stranger (normal street, full attention). */
  glances: [number, number, number, number];
  /** A glance at a stranger lasts this long (s). */
  glanceSeconds: [number, number];
  /** Between glances (s). */
  glanceGap: [number, number];
  /** Eyes down while passing, after the last glance (s). */
  eyesDown: [number, number];
  /** Someone met is remembered (not glanced at again) for this long (s). */
  remember: number;
  /**
   * People who know each other greet once: met again within this long (s), they only look.
   */
  greetAgain: number;
  /**
   * After meeting someone, the next person isn't taken in for this long (s): in a crowd people
   * can't attend to everyone coming towards them, and look ahead.
   */
  between: [number, number];
  /** A familiar stranger's look (s), and the chance of a nod. */
  familiarLook: [number, number];
  familiarNod: number;
  /** Chance acquaintances greet (nod or hello) when they meet. */
  greet: number;
  /** Chance friends stop to talk when they meet, if neither is pressed for time. */
  chat: number;
  /** How long they talk (s). */
  chatSeconds: [number, number];
  /** Spare time both need before they're due somewhere (s). */
  chatSpare: number;
  /** How far apart they stand to talk (m; Hall's personal distance). */
  chatDistance: number;
  /** Looking where others look (Gallup et al. 2012, Experiment 1's fit). */
  follow: {
    /** Most who ever look, the group size at which half of that look, and the curve's shape. */
    m: number;
    T: number;
    k: number;
    /** Only within this distance of the group (m). */
    range: number;
    /** Share of those who look who stop. */
    stop: number;
    /** How long a look lasts (s), and a stop. */
    look: [number, number];
    stopFor: [number, number];
    /** The same group isn't looked at again by the same person for this long (s). */
    again: number;
  };
  /** People approaching passers-by. */
  approach: {
    /** How close someone must come (m). */
    range: number;
    /** Seconds between pitches. */
    every: number;
    /** Chance a passer-by stops (more where strangers talk more), and for how long (s). */
    stop: number;
    seconds: [number, number];
    /** Chance a passer-by who doesn't stop says so. */
    noThanks: number;
  };
}

export const ENCOUNTER_PARAMS: EncounterParams = {
  glanceFar: 10,
  glanceNear: 2.4,
  cone: 0.55,
  closing: 0.25,
  glances: [0.15, 0.5, 0.25, 0.1],
  glanceSeconds: [0.4, 0.9],
  glanceGap: [0.4, 1.0],
  eyesDown: [0.8, 1.5],
  remember: 45,
  greetAgain: 1800,
  between: [2, 5],
  familiarLook: [1.0, 2.0],
  familiarNod: 0.15,
  greet: 0.8,
  chat: 0.6,
  chatSeconds: [15, 60],
  chatSpare: 120,
  chatDistance: 1.1,
  follow: { m: 0.66, T: 7.0, k: 1.38, range: 2, stop: 0.142, look: [1.5, 3.5], stopFor: [4, 12], again: 60 },
  approach: { range: 4, every: 3, stop: 0.05, seconds: [20, 50], noThanks: 0.3 },
};

/** How well two people know each other (EventWorld.familiarity). */
export const enum Familiarity {
  Stranger = 0,
  /** Seen often, never spoken to. */
  Familiar = 1,
  Acquaintance = 2,
  Friend = 3,
}

/** Looking where others look: the share of passers-by who look at a group of n (Gallup et al. 2012). */
export function followChance(n: number, p: EncounterParams['follow'] = ENCOUNTER_PARAMS.follow): number {
  if (n <= 0) return 0;
  const nk = Math.pow(n, p.k);
  return (p.m * nk) / (Math.pow(p.T, p.k) + nk);
}

/** What the encounters have done so far (for tests and tuning). */
export interface EncounterStats {
  /** Strangers met, and how many of them got 0, 1, 2 and 3 glances (as decided). */
  strangers: number;
  decided: [number, number, number, number];
  /** Glances made, at strangers; at strangers from closer than glanceNear (should be none). */
  glances: number;
  closeGlances: number;
  familiar: number;
  /** People who know each other meeting again, having already greeted (a look, no more). */
  again: number;
  nods: number;
  greetings: number;
  chats: number;
  /** Passers-by near a group looking at something, by group size; how many looked; stopped. */
  followPassers: Record<number, number>;
  followLooks: Record<number, number>;
  followStops: number;
  pitches: number;
  pitchStops: number;
}

const MEM = 6;
const NONE = -1;
/** The player, as an encounter's other party. */
export const PLAYER = -2;
const CHECK_EVERY = 12; // ticks: each person is checked about every 0.4 s
/** A glance sequence's kind for someone known and already greeted (others: Familiarity). */
const AGAIN = 4;

interface Chat {
  a: number;
  b: number;
  until: number;
  next: number;
  /** Who speaks next (0: a, 1: b). */
  turn: number;
  met: boolean;
  /** A pitch from someone approaching passers-by, rather than friends. */
  pitch: boolean;
}

export class Encounters {
  readonly params: EncounterParams;
  readonly stats: EncounterStats = {
    strangers: 0,
    decided: [0, 0, 0, 0],
    glances: 0,
    closeGlances: 0,
    familiar: 0,
    again: 0,
    nods: 0,
    greetings: 0,
    chats: 0,
    followPassers: {},
    followLooks: {},
    followStops: 0,
    pitches: 0,
    pitchStops: 0,
  };
  private n: number;
  private memWho: Int32Array;
  private memT: Float64Array;
  private memAt: Uint8Array;
  // A sequence of glances under way: at whom, how many left, when the next, what kind.
  private target: Int32Array;
  private left: Uint8Array;
  private next: Float64Array;
  private kind: Uint8Array;
  private active = new Set<number>();
  // Looking at something (registered by noteLook): where, until when, overhead or not.
  private lookPt: Float64Array;
  private lookUntil: Float64Array;
  private lookUp: Uint8Array;
  private followKey: Float64Array;
  private followT: Float64Array;
  private stopped = new Map<number, number>();
  /** Pairs who know each other and have met: when (keyed by pairKey). */
  private known = new Map<number, number>();
  private chats = new Map<number, Chat>();
  private replies: Array<{ r: number; to: number; at: number; hello: boolean }> = [];
  private pitchNext: Float64Array;
  private quietUntil: Float64Array;
  private approachers: number[] | null = null;
  /** Set while r looks at a person: noteLook ignores it. */
  private atPerson = false;
  private tick = 0;
  /** Draws made for each record (each has its own: one person drawing more doesn't change anyone else's luck). */
  private draws: Uint32Array;
  private spareDraws = 0;
  private readonly p = new Float64Array(3);
  private readonly q = new Float64Array(3);
  private readonly v = new Float64Array(3);
  private readonly u = new Float64Array(3);
  /** The attention a record pays (1, or less on the phone): from the pace system. */
  attention: (r: number) => number = () => 1;
  /** Whether a record is pressed for time (hurrying): from the pace system. */
  hurrying: (r: number) => boolean = () => false;
  /** How much someone (or PLAYER) draws the eye, multiplying a stranger's chance of looking: from what they carry and wear (src/social/signals.ts). */
  noticeOf: (j: number) => number = () => 1;

  constructor(n: number, params: Partial<EncounterParams> = {}) {
    this.params = { ...ENCOUNTER_PARAMS, ...params };
    this.n = n;
    this.memWho = new Int32Array(n * MEM).fill(NONE);
    this.memT = new Float64Array(n * MEM);
    this.memAt = new Uint8Array(n);
    this.target = new Int32Array(n).fill(NONE);
    this.left = new Uint8Array(n);
    this.next = new Float64Array(n);
    this.kind = new Uint8Array(n);
    this.lookPt = new Float64Array(n * 3);
    this.lookUntil = new Float64Array(n);
    this.lookUp = new Uint8Array(n);
    this.followKey = new Float64Array(n).fill(NaN);
    this.followT = new Float64Array(n);
    this.pitchNext = new Float64Array(n);
    this.quietUntil = new Float64Array(n);
    this.draws = new Uint32Array(n);
  }

  /**
   * Record r is looking at (x, y, z) for `seconds` (overhead if `up`): others may look too. Looks
   * at a person (a glance, a greeting, a chat) aren't something for others to follow.
   */
  noteLook(r: number, x: number, y: number, z: number, t: number, seconds: number, up = false): void {
    if (r < 0 || r >= this.n || this.atPerson) return;
    this.lookPt[r * 3] = x;
    this.lookPt[r * 3 + 1] = y;
    this.lookPt[r * 3 + 2] = z;
    this.lookUntil[r] = t + seconds;
    this.lookUp[r] = up ? 1 : 0;
  }

  /** Who record r is talking to in the street (a chat or a pitch), or -1. */
  chattingWith(r: number): number {
    const c = this.chats.get(r);
    return c ? (c.a === r ? c.b : c.a) : -1;
  }

  /** A line for the inspector about what r is doing here, or ''. */
  describe(r: number): string {
    const c = this.chats.get(r);
    if (c) return c.pitch ? 'stopped by someone in the street' : 'stopped to talk to a friend';
    if (this.stopped.has(r)) return 'stopped to look where others are looking';
    return '';
  }

  /** Forgets everything (after a jump). */
  reset(): void {
    this.active.clear();
    this.target.fill(NONE);
    this.left.fill(0);
    this.chats.clear();
    this.stopped.clear();
    this.replies = [];
    this.lookUntil.fill(0);
    this.followKey.fill(NaN);
    this.memWho.fill(NONE);
    this.known.clear();
    this.pitchNext.fill(0);
    this.quietUntil.fill(0);
  }

  /** Ends whatever r is doing here (something more pressing came up). */
  interrupt(w: EventWorld, r: number): void {
    const c = this.chats.get(r);
    if (c) this.endChat(w, c, false);
    if (this.stopped.delete(r) && w.isCasual?.(r)) w.releaseCasual?.(r);
    this.endGlances(r);
  }

  step(w: EventWorld): void {
    const t = w.time;
    const recs = w.records;
    const n = Math.min(recs.length, this.n);
    if (!this.approachers) {
      this.approachers = [];
      for (let r = 0; r < n; r++) if (recs[r]!.approach) this.approachers.push(r);
    }
    this.stepGlances(w, t);
    this.stepReplies(w, t);
    this.stepChats(w, t);
    for (const [r, until] of this.stopped) {
      if (t < until && w.hasBody(r) && w.isCasual?.(r)) continue;
      this.stopped.delete(r);
      if (w.isCasual?.(r)) w.releaseCasual?.(r);
    }
    const phase = this.tick++ % CHECK_EVERY;
    for (let r = phase; r < n; r += CHECK_EVERY) {
      if (!w.hasBody(r) || !(w.detailed?.(r) ?? true)) continue;
      if (recs[r]!.approach) this.checkApproacher(w, r, t);
      else this.check(w, r, t);
    }
  }

  // ---- Glances and greetings.

  private check(w: EventWorld, r: number, t: number): void {
    if (this.chats.has(r) || this.stopped.has(r) || w.isHeld(r) || w.isSeated(r)) return;
    // Busy with someone, or taking in nobody new for a moment: only a face they know stands out.
    const busy = this.target[r] !== NONE || t < this.quietUntil[r]!;
    const P = this.params;
    w.positionOf(r, this.p);
    if (!w.velocityOf?.(r, this.v)) return;
    const vx = this.v[0]!;
    const vz = this.v[2]!;
    const speed = Math.hypot(vx, vz);
    if (speed < 0.3) return;
    const px = this.p[0]!;
    const py = this.p[1]!;
    const pz = this.p[2]!;
    // The nearest person coming towards them, ahead, between glanceNear and glanceFar.
    let best = NONE;
    let bestD = P.glanceFar;
    const consider = (j: number, qx: number, qy: number, qz: number, jvx: number, jvz: number) => {
      if (Math.abs(qy - py) > 1.5) return;
      const dx = qx - px;
      const dz = qz - pz;
      const d = Math.hypot(dx, dz);
      if (d < P.glanceNear || d >= bestD) return;
      if (dx * vx + dz * vz < P.cone * d * speed) return;
      if (((vx - jvx) * dx + (vz - jvz) * dz) / d < P.closing) return;
      // Coming towards them or standing, not walking away: a back can't look back.
      if ((jvx * dx + jvz * dz) / d > P.closing) return;
      if (this.remembers(r, j, t)) return;
      if (busy && (j === PLAYER || (w.familiarity?.(r, j) ?? Familiarity.Stranger) < Familiarity.Acquaintance)) return;
      best = j;
      bestD = d;
    };
    w.forEachNear(px, py, pz, P.glanceFar, (j) => {
      if (j === r || !w.hasBody(j)) return;
      w.positionOf(j, this.q);
      if (!w.velocityOf?.(j, this.u)) return;
      consider(j, this.q[0]!, this.q[1]!, this.q[2]!, this.u[0]!, this.u[2]!);
    });
    if (w.playerAt?.(this.q)) {
      const pv = w.playerVelocity?.() ?? { x: 0, z: 0 };
      consider(PLAYER, this.q[0]!, this.q[1]!, this.q[2]!, pv.x, pv.z);
    }
    // Looking where others look: whether or not there's anyone to meet (Gallup et al.'s share
    // is of everyone passing).
    this.checkFollow(w, r, t, speed);
    if (best === NONE || this.stopped.has(r)) return;
    if (best === PLAYER) w.playerAt?.(this.q);
    else w.positionOf(best, this.q);
    if (!w.sees(r, this.q[0]!, this.q[1]!, this.q[2]!, P.glanceFar + 1)) return;
    if (busy) this.endGlances(r);
    this.meet(w, r, best, t);
  }

  /** r has noticed `j` coming towards them: decide what passes between them. */
  private meet(w: EventWorld, r: number, j: number, t: number): void {
    const P = this.params;
    this.remember(r, j, t);
    this.quietUntil[r] = t + range(P.between, this.rand(r));
    const f = j === PLAYER ? Familiarity.Stranger : (w.familiarity?.(r, j) ?? Familiarity.Stranger);
    w.positionOf(r, this.p);
    const norms = w.settingAt?.(this.p[0]!, this.p[1]!, this.p[2]!);
    const gaze = norms?.gaze ?? 1;
    const att = this.attention(r);
    const u = this.rand(r);
    if (f === Familiarity.Stranger) {
      this.stats.strangers++;
      // Fewer looks where people look less, or when they're on the phone, more at someone who
      // draws the eye (a uniform, a bat); the split between one, two and three stays the same.
      const g = P.glances;
      const look = Math.min(0.97, (1 - g[0]) * gaze * att * this.noticeOf(j));
      let k = 0;
      if (u < look) {
        const v = this.rand(r) * (1 - g[0]);
        k = v < g[1] ? 1 : v < g[1] + g[2] ? 2 : 3;
      }
      this.stats.decided[k]++;
      if (k > 0) this.startGlances(r, j, k, 0, t + this.rand(r) * 0.3);
      return;
    }
    // Met already today: a look, no more.
    const key = j < r ? j * this.n + r : r * this.n + j;
    const last = this.known.get(key);
    this.known.set(key, t);
    if (last !== undefined && t - last < P.greetAgain) {
      this.stats.again++;
      if (f >= Familiarity.Acquaintance) this.remember(j, r, t);
      if (u < 0.6 * att) this.startGlances(r, j, 1, AGAIN, t + this.rand(r) * 0.3);
      return;
    }
    if (f === Familiarity.Familiar) {
      this.stats.familiar++;
      if (u < 0.9 * att) this.startGlances(r, j, 1, 1, t + this.rand(r) * 0.3);
      return;
    }
    // People they know: they've seen each other, so the other one won't decide separately.
    this.remember(j, r, t);
    if (f === Familiarity.Friend && this.canChat(w, r, j, t) && u < P.chat) {
      this.startChat(w, r, j, t, false, range(P.chatSeconds, this.rand(r)));
      return;
    }
    if (u < P.greet * att || f === Familiarity.Friend) this.startGlances(r, j, 1, f, t + this.rand(r) * 0.3);
  }

  private startGlances(r: number, j: number, count: number, kind: number, at: number): void {
    this.target[r] = j;
    this.left[r] = count;
    this.kind[r] = kind;
    this.next[r] = at;
    this.active.add(r);
  }

  private endGlances(r: number): void {
    this.target[r] = NONE;
    this.left[r] = 0;
    this.active.delete(r);
  }

  private stepGlances(w: EventWorld, t: number): void {
    const P = this.params;
    for (const r of this.active) {
      if (t < this.next[r]!) continue;
      const j = this.target[r]!;
      if (!w.hasBody(r) || this.chats.has(r) || (j >= 0 && !w.hasBody(j)) || (j === PLAYER && !w.playerAt?.(this.q))) {
        this.endGlances(r);
        continue;
      }
      w.positionOf(r, this.p);
      if (j >= 0) w.positionOf(j, this.q);
      const dx = this.q[0]! - this.p[0]!;
      const dz = this.q[2]! - this.p[2]!;
      const d = Math.hypot(dx, dz);
      const moving = w.velocityOf?.(r, this.v) ?? false;
      const ahead = !moving || dx * this.v[0]! + dz * this.v[2]! > 0;
      const kind = this.kind[r]!;
      if (this.left[r]! > 0 && ahead && (d >= P.glanceNear || kind > 0) && d < P.glanceFar + 3) {
        const secs = kind === 0 || kind === AGAIN ? range(P.glanceSeconds, this.rand(r)) : kind === 1 ? range(P.familiarLook, this.rand(r)) : 1.0;
        this.lookAtPerson(w, r, this.q, secs);
        this.left[r] = this.left[r]! - 1;
        this.next[r] = t + secs + (kind === 0 ? range(P.glanceGap, this.rand(r)) : 0.2);
        if (kind === 0) {
          this.stats.glances++;
          if (d < P.glanceNear) this.stats.closeGlances++;
        }
        if (this.left[r] === 0 && kind > 0 && kind !== AGAIN && j !== PLAYER) this.acknowledge(w, r, j, kind, t + secs * 0.5);
        continue;
      }
      // Passing: a stranger's eyes go down (unless they're showing something else).
      if (kind === 0 && d < P.glanceNear + 1 && (w.gestureOf?.(r) ?? 'none') === 'none') w.gesture(r, 'eyesDown', range(P.eyesDown, this.rand(r)));
      this.endGlances(r);
    }
  }

  /** After a look at someone they know: a nod, a hello or a wave, and the other answers. */
  private acknowledge(w: EventWorld, r: number, j: number, kind: number, at: number): void {
    if (kind === Familiarity.Familiar) {
      if (this.rand(r) < this.params.familiarNod) {
        w.gesture(r, 'nod', 1);
        this.stats.nods++;
      }
      return;
    }
    const hello = kind === Familiarity.Friend || this.rand(r) < 0.5;
    if (hello) {
      w.say(r, this.hurrying(r) && kind === Familiarity.Friend ? 'cantStop' : 'hello', j);
      w.gesture(r, kind === Familiarity.Friend ? 'wave' : 'nod', 1.2);
      this.stats.greetings++;
    } else {
      w.gesture(r, 'nod', 1);
      this.stats.nods++;
    }
    this.replies.push({ r: j, to: r, at: at + 0.6, hello });
  }

  private stepReplies(w: EventWorld, t: number): void {
    if (!this.replies.length) return;
    this.replies = this.replies.filter((x) => {
      if (x.at > t) return true;
      if (!w.hasBody(x.r) || !w.hasBody(x.to) || w.isSeated(x.r)) return false;
      w.positionOf(x.to, this.q);
      this.lookAtPerson(w, x.r, this.q, 1.2);
      if (x.hello) {
        w.say(x.r, 'hello', x.to);
        this.stats.greetings++;
      } else this.stats.nods++;
      if ((w.gestureOf?.(x.r) ?? 'none') === 'none') w.gesture(x.r, 'nod', 1);
      return false;
    });
  }

  /** r looks at a person at `at`: a social look, not one for others to follow. */
  private lookAtPerson(w: EventWorld, r: number, at: Float64Array, seconds: number): void {
    this.atPerson = true;
    try {
      w.lookAt(r, at[0]!, at[2]!, seconds);
    } finally {
      this.atPerson = false;
    }
  }

  // ---- Stopping to talk.

  private canChat(w: EventWorld, a: number, b: number, t: number): boolean {
    if (w.isHeld(a) || w.isHeld(b) || w.isSeated(a) || w.isSeated(b) || this.chats.has(a) || this.chats.has(b)) return false;
    if (this.attention(a) < 1 || this.attention(b) < 1 || this.hurrying(a) || this.hurrying(b)) return false;
    const ga = w.records[a]!.group;
    if (ga !== undefined && ga === w.records[b]!.group) return false; // together already
    for (const r of [a, b]) {
      const due = w.trip?.(r, this.u) ?? NaN;
      if (!Number.isNaN(due) && due - t < this.params.chatSpare) return false;
    }
    return true;
  }

  private startChat(w: EventWorld, a: number, b: number, t: number, pitch: boolean, seconds: number): void {
    w.positionOf(a, this.p);
    w.positionOf(b, this.q);
    let dx = this.q[0]! - this.p[0]!;
    let dz = this.q[2]! - this.p[2]!;
    const d = Math.hypot(dx, dz) || 1;
    dx /= d;
    dz /= d;
    // Where they meet: halfway (a pitch: where the one approached is), facing each other.
    const half = this.params.chatDistance / 2;
    const mx = pitch ? this.q[0]! - dx * half : (this.p[0]! + this.q[0]!) / 2;
    const mz = pitch ? this.q[2]! - dz * half : (this.p[2]! + this.q[2]!) / 2;
    const y = (this.p[1]! + this.q[1]!) / 2;
    const sa = { x: mx - dx * half, y, z: mz - dz * half };
    const sb = { x: mx + dx * half, y, z: mz + dz * half };
    if (!this.walkable(w, sa) || !this.walkable(w, sb)) return;
    const ya = Math.atan2(-dx, -dz);
    const yb = Math.atan2(dx, dz);
    if (!w.holdCasual?.(a, sa, ya)) return;
    if (!w.holdCasual?.(b, sb, yb)) {
      w.releaseCasual?.(a);
      return;
    }
    this.endGlances(a);
    this.endGlances(b);
    // No longer than their time allows.
    let until = t + seconds;
    for (const r of [a, b]) {
      const due = w.trip?.(r, this.u) ?? NaN;
      if (!Number.isNaN(due)) until = Math.min(until, due - 60);
    }
    const c: Chat = { a, b, until: Math.max(t + 8, until), next: t + 0.5, turn: 0, met: false, pitch };
    this.chats.set(a, c);
    this.chats.set(b, c);
    if (pitch) this.stats.pitchStops++;
    else this.stats.chats++;
  }

  private walkable(w: EventWorld, s: Vec3): boolean {
    if (!w.walkableNear(s.x, s.y, s.z, 0.3, this.u)) return false;
    s.x = this.u[0]!;
    s.y = this.u[1]!;
    s.z = this.u[2]!;
    return true;
  }

  private stepChats(w: EventWorld, t: number): void {
    for (const [r, c] of this.chats) {
      if (r !== c.a) continue; // each chat once
      const ok = (x: number) => w.hasBody(x) && (w.isCasual?.(x) ?? false);
      if (!ok(c.a) || !ok(c.b) || t >= c.until) {
        this.endChat(w, c, t >= c.until);
        continue;
      }
      if (!c.met) {
        if (w.distance(c.a, c.b) > this.params.chatDistance + 0.8) {
          if (t > c.next + 20) this.endChat(w, c, false); // couldn't get to each other
          continue;
        }
        c.met = true;
        c.next = t;
      }
      if (t < c.next) continue;
      const who = c.turn === 0 ? c.a : c.b;
      const other = who === c.a ? c.b : c.a;
      w.positionOf(other, this.q);
      this.lookAtPerson(w, who, this.q, 6);
      w.positionOf(who, this.p);
      this.lookAtPerson(w, other, this.p, 6);
      const first = c.next === c.until; // never
      w.say(who, first ? 'hello' : c.pitch && who === c.a ? 'canvass' : 'chat', other, c.pitch && who === c.a ? w.records[who]!.approach?.lines?.[0] : undefined);
      w.gesture(who, 'chat', 2.5);
      c.turn = 1 - c.turn;
      c.next = t + 4 + this.rand(who) * 3;
    }
  }

  private endChat(w: EventWorld, c: Chat, said: boolean): void {
    this.chats.delete(c.a);
    this.chats.delete(c.b);
    if (said && w.hasBody(c.b)) w.say(c.b, 'chatBye', c.a);
    for (const r of [c.a, c.b]) {
      if (w.isCasual?.(r)) w.releaseCasual?.(r);
      this.remember(r, r === c.a ? c.b : c.a, w.time + 600);
    }
  }

  // ---- Looking where others look.

  private checkFollow(w: EventWorld, r: number, t: number, speed: number): void {
    const F = this.params.follow;
    const px = this.p[0]!;
    const py = this.p[1]!;
    const pz = this.p[2]!;
    let nearest = NONE;
    let nd = F.range;
    w.forEachNear(px, py, pz, F.range, (j) => {
      if (j === r || this.lookUntil[j]! <= t || !this.standing(w, j)) return;
      w.positionOf(j, this.q);
      const d = Math.hypot(this.q[0]! - px, this.q[2]! - pz);
      if (d < nd && Math.abs(this.q[1]! - py) < 1.5) {
        nd = d;
        nearest = j;
      }
    });
    if (nearest === NONE) return;
    const lx = this.lookPt[nearest * 3]!;
    const ly = this.lookPt[nearest * 3 + 1]!;
    const lz = this.lookPt[nearest * 3 + 2]!;
    const key = Math.round(lx / 5) * 100003 + Math.round(lz / 5);
    if (this.followKey[r] === key && t - this.followT[r]! < F.again) return;
    this.followKey[r] = key;
    this.followT[r] = t;
    // The group: everyone standing still within 4 m of the nearest, looking at about the same place.
    w.positionOf(nearest, this.q);
    let count = 0;
    w.forEachNear(this.q[0]!, this.q[1]!, this.q[2]!, 4, (j) => {
      if (j === r || this.lookUntil[j]! <= t || !this.standing(w, j)) return;
      if (Math.hypot(this.lookPt[j * 3]! - lx, this.lookPt[j * 3 + 2]! - lz) < 6) count++;
    });
    const n = Math.max(1, count);
    this.stats.followPassers[n] = (this.stats.followPassers[n] ?? 0) + 1;
    const gaze = w.settingAt?.(px, py, pz).gaze ?? 1;
    if (this.rand(r) >= followChance(n, F) * gaze * this.attention(r)) return;
    this.stats.followLooks[n] = (this.stats.followLooks[n] ?? 0) + 1;
    const secs = range(F.look, this.rand(r));
    w.lookAt(r, lx, lz, secs);
    if (this.lookUp[nearest]) w.gesture(r, 'lookUp', secs);
    if (this.rand(r) < F.stop) {
      const yaw = Math.atan2(-(lx - px), -(lz - pz));
      const at = { x: px + (this.v[0]! / Math.max(0.1, speed)) * 0.5, y: py, z: pz + (this.v[2]! / Math.max(0.1, speed)) * 0.5 };
      if (this.walkable(w, at) && w.holdCasual?.(r, at, yaw)) {
        const stay = range(F.stopFor, this.rand(r));
        this.stopped.set(r, t + stay);
        this.noteLook(r, lx, ly, lz, t, stay, this.lookUp[nearest] === 1);
        w.lookAt(r, lx, lz, stay);
        if (this.lookUp[nearest]) w.gesture(r, 'lookUp', stay);
        this.stats.followStops++;
      }
    }
  }

  private standing(w: EventWorld, j: number): boolean {
    if (!w.hasBody(j)) return false;
    if (!w.velocityOf?.(j, this.u)) return true;
    return Math.hypot(this.u[0]!, this.u[2]!) < 0.2;
  }

  // ---- People approaching passers-by.

  private checkApproacher(w: EventWorld, r: number, t: number): void {
    if (this.chats.has(r) || w.isHeld(r) || t < this.pitchNext[r]!) return;
    const A = this.params.approach;
    w.positionOf(r, this.p);
    const px = this.p[0]!;
    const py = this.p[1]!;
    const pz = this.p[2]!;
    let best = NONE;
    let bd = A.range;
    w.forEachNear(px, py, pz, A.range, (j) => {
      if (j === r || !w.hasBody(j) || w.records[j]!.approach || w.isHeld(j) || w.isSeated(j) || this.remembers(r, j, t)) return;
      if (!w.velocityOf?.(j, this.u)) return;
      w.positionOf(j, this.q);
      const dx = px - this.q[0]!;
      const dz = pz - this.q[2]!;
      const d = Math.hypot(dx, dz);
      // Walking, and coming their way.
      if (d >= bd || Math.hypot(this.u[0]!, this.u[2]!) < 0.4 || dx * this.u[0]! + dz * this.u[2]! <= 0) return;
      bd = d;
      best = j;
    });
    if (best === NONE) return;
    this.pitchNext[r] = t + A.every;
    this.remember(r, best, t);
    // The one approached: no glance (the inattention is pointed), and doesn't come back to it.
    this.remember(best, r, t + 600);
    this.endGlances(best);
    w.positionOf(best, this.q);
    w.face(r, this.q[0]!, this.q[2]!, 2);
    w.gesture(r, 'offer', 2);
    const lines = w.records[r]!.approach!.lines;
    w.say(r, 'canvass', best, lines?.length ? lines[Math.floor(this.rand(r) * lines.length)] : undefined);
    this.stats.pitches++;
    const strangers = w.settingAt?.(px, py, pz).strangers ?? 1;
    const stop = (w.records[r]!.approach!.stop ?? A.stop) * strangers * this.attention(best);
    if (this.rand(best) < stop && this.canChat(w, best, r, t)) {
      this.startChat(w, r, best, t, true, range(A.seconds, this.rand(r)));
    } else if (this.rand(best) < A.noThanks) {
      this.replies.push({ r: best, to: r, at: t + 0.8, hello: false });
      w.say(best, 'noThanks', r);
    }
  }

  // ---- Memory of who was met.

  private remember(r: number, j: number, t: number): void {
    if (r < 0 || r >= this.n) return;
    const k = this.memAt[r]!;
    this.memWho[r * MEM + k] = j;
    this.memT[r * MEM + k] = t;
    this.memAt[r] = (k + 1) % MEM;
  }

  private remembers(r: number, j: number, t: number): boolean {
    for (let k = 0; k < MEM; k++) if (this.memWho[r * MEM + k] === j && t - this.memT[r * MEM + k]! < this.params.remember) return true;
    return false;
  }

  private rand(r: number): number {
    const k = r >= 0 && r < this.n ? (this.draws[r] = this.draws[r]! + 1) : ++this.spareDraws;
    return hash01(r * 104729 + 7, k);
  }
}

const range = (a: [number, number], u: number) => a[0] + (a[1] - a[0]) * u;
