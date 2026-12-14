/**
 * Walking pace and phones: how fast someone walks right now, and whether they're on their phone
 * (docs/engine/encounters.md#pace).
 *
 *   speed = own speed x the setting's pace x phone x hurry
 *
 *  - Own speed: the record's `speed`, the person's free walking speed.
 *  - The setting: its `pace` norm (a street people stroll is slower than one they commute on).
 *  - Phone: people text and take calls as they walk, in bouts. Texting slows them by 11% in their
 *    twenties to 30% over sixty (Alapatt et al. 2020, Int J Environ Res Public Health 17:599,
 *    Table 2); a call slows them less. Either way they notice less (Hyman et al. 2009, Applied
 *    Cognitive Psychology: a quarter of people on a call noticed a unicycling clown, over half of
 *    everyone else).
 *  - Hurry: someone who would be late at their own pace walks faster, up to `hurryMax` times it,
 *    and never faster than `walkMax` (where people break into a run). How late is too late
 *    depends on temperament: the impatient hurry sooner.
 *
 * Some calls are taken standing still, at the edge of the pavement (a wall, a shop front) if the
 * setting's `stand` norm is 'edge', by people with time to spare: for as long as they can spare.
 */
import { personalityOf, type NpcRecord } from '../population/records';
import type { EventWorld } from '../events/world';

export interface PaceParams {
  /** Share of walkers texting at any moment (Thompson et al. 2013, Injury Prevention 19:232: 7.3% at crossings). */
  textShare: number;
  /** Share on a handheld call at any moment (same study: 6.2%). */
  callShare: number;
  /** How long a bout of texting lasts (s), drawn between the two. */
  textBout: [number, number];
  /** How long a call lasts (s). */
  callBout: [number, number];
  /** Texting's effect on walking speed by age: [age, factor], interpolated (Alapatt et al. 2020). */
  texting: Array<[number, number]>;
  /** A call's effect on walking speed. */
  calling: number;
  /** How much of what's around them someone on the phone notices (1: all of it). */
  phoneAttention: number;
  /** Share of calls taken standing still (by people with the time to spare: the others walk on). */
  callStop: number;
  /**
   * Least time to spare (s) worth stopping for a call. They stand for as long as they can spare,
   * then walk on, still talking if the call isn't over.
   */
  callStopMin: number;
  /** Fastest a hurrying person walks, as a multiple of their usual pace. */
  hurryMax: number;
  /** Fastest anyone walks (m/s): faster than this, people run. */
  walkMax: number;
  /**
   * Seconds to spare people want on arrival: they walk faster if they'd have less. Negative: how
   * late they'll be before they bother (plans already give them the time to walk at their own
   * pace, so most aren't late at all).
   */
  hurryMargin: number;
  /**
   * Temperament: the least patient want this many seconds more in hand than the most patient
   * (their `patience` trait, 0..1; middling people get `hurryMargin`).
   */
  hurryTemper: number;
  /** Walking this much faster than usual or more counts as hurrying: no stopping to talk. */
  hurryAt: number;
  /**
   * How far they have left to walk, for working out whether they'll be late: the straight line
   * times this (streets bend round blocks), plus 8 m for every metre up or down (stairs), as plans
   * work out when to leave (straightTravel).
   */
  detour: number;
}

export const PACE_PARAMS: PaceParams = {
  textShare: 0.073,
  callShare: 0.062,
  textBout: [10, 40],
  callBout: [30, 120],
  texting: [
    [20, 0.89],
    [30, 0.89],
    [40, 0.83],
    [50, 0.74],
    [60, 0.7],
  ],
  calling: 0.94,
  phoneAttention: 0.5,
  callStop: 0.3,
  callStopMin: 20,
  hurryMax: 1.3,
  walkMax: 2.0,
  hurryMargin: -30,
  hurryTemper: 60,
  hurryAt: 1.1,
  detour: 1.3,
};

export type Phone = 'none' | 'text' | 'call';

/** How long between pace updates for one person (s): each tick updates a 30th of everyone. */
const STRIDE = 30;

/** A person's age: the record's, or one drawn from its id (18 to 75), the same every run. */
export function ageOf(rec: Pick<NpcRecord, 'id' | 'age'>): number {
  return rec.age ?? 18 + hash01(rec.id, 91) * 57;
}

/** Texting's factor on walking speed at an age (interpolated in PACE_PARAMS.texting). */
export function textingFactor(age: number, table = PACE_PARAMS.texting): number {
  if (age <= table[0]![0]) return table[0]![1];
  for (let k = 1; k < table.length; k++) {
    const [a1, f1] = table[k]!;
    const [a0, f0] = table[k - 1]!;
    if (age <= a1) return f0 + ((f1 - f0) * (age - a0)) / (a1 - a0);
  }
  return table[table.length - 1]![1];
}

/**
 * Hurry: how much faster than `own` (m/s) someone with `walk` metres left to walk, due in `left`
 * seconds, walks to get there with `hurryMargin` seconds to spare. 1 if there's time, up to
 * `hurryMax`.
 */
export function hurryFor(walk: number, left: number, own: number, p: Pick<PaceParams, 'hurryMax' | 'hurryMargin'> = PACE_PARAMS, margin = p.hurryMargin): number {
  if (left - margin <= 0) return p.hurryMax;
  const need = walk / Math.max(1, left - margin);
  return Math.max(1, Math.min(p.hurryMax, need / Math.max(0.1, own)));
}

export class Pace {
  readonly params: PaceParams;
  private phone: Uint8Array;
  private phoneUntil: Float64Array;
  /** The pace factor last set (for the inspector), and whether they're hurrying. */
  private factor: Float32Array;
  private hurrying: Uint8Array;
  /** Each record's patience (NaN until needed). */
  private patience: Float32Array;
  /**
   * A factor on each record's own speed from how they are today (set by the simulation from
   * their gait traits: someone down walks slower); 1 if unset.
   */
  moodPace: Float32Array | null = null;
  /** Calls being taken standing still: until when. */
  private standing = new Map<number, number>();
  private tick = 0;
  /** Draws made for each record (each has its own: one person drawing more doesn't change anyone else's luck). */
  private draws: Uint32Array;
  private spareDraws = 0;
  private readonly pos = new Float64Array(3);
  private readonly dest = new Float64Array(3);
  private readonly spot = new Float64Array(4);

  constructor(n: number, params: Partial<PaceParams> = {}) {
    this.params = { ...PACE_PARAMS, ...params };
    this.phone = new Uint8Array(n);
    this.phoneUntil = new Float64Array(n);
    this.factor = new Float32Array(n).fill(1);
    this.hurrying = new Uint8Array(n);
    this.patience = new Float32Array(n).fill(NaN);
    this.draws = new Uint32Array(n);
  }

  /** What record r is doing with their phone. */
  phoneOf(r: number): Phone {
    return this.phone[r] === 1 ? 'text' : this.phone[r] === 2 ? 'call' : 'none';
  }

  /** How much of what's around them record r notices (1 normally; less on the phone). */
  attention(r: number): number {
    return this.phone[r] ? this.params.phoneAttention : 1;
  }

  /** True if record r is walking faster than usual to be on time. */
  isHurrying(r: number): boolean {
    return this.hurrying[r] === 1;
  }

  /** The factor on record r's own speed last set. */
  paceOf(r: number): number {
    return this.factor[r]!;
  }

  /** Forgets everything (after a jump): no phones out, paces set afresh. */
  reset(): void {
    this.phone.fill(0);
    this.phoneUntil.fill(0);
    this.factor.fill(-1);
    this.hurrying.fill(0);
    this.standing.clear();
  }

  /** Puts the phone away (something happened that needs their attention). */
  hangUp(w: EventWorld, r: number): void {
    if (!this.phone[r]) return;
    this.phone[r] = 0;
    this.phoneUntil[r] = 0;
    if (this.standing.has(r)) {
      this.standing.delete(r);
      w.releaseCasual?.(r);
    }
    const g = w.gestureOf?.(r);
    if (g === 'text' || g === 'callPhone') w.gesture(r, 'none');
  }

  step(w: EventWorld): void {
    const t = w.time;
    const recs = w.records;
    const n = Math.min(recs.length, this.phone.length);
    for (const [r, until] of this.standing) {
      if (t >= until || !w.hasBody(r) || !w.isCasual?.(r)) {
        this.standing.delete(r);
        if (w.isCasual?.(r)) w.releaseCasual?.(r);
        // Out of time before the call is over: walk on talking.
        if (t < this.phoneUntil[r]! && w.hasBody(r)) continue;
        this.phone[r] = 0;
        if (w.gestureOf?.(r) === 'callPhone') w.gesture(r, 'none');
      } else if (w.gestureOf?.(r) === 'none') w.gesture(r, 'callPhone', 2);
    }
    for (let r = this.tick++ % STRIDE; r < n; r += STRIDE) this.update(w, r, t, recs[r]!);
  }

  private update(w: EventWorld, r: number, t: number, rec: NpcRecord): void {
    if (this.standing.has(r)) return;
    const p = this.params;
    const due = w.hasBody(r) && !w.isHeld(r) ? (w.trip?.(r, this.dest) ?? NaN) : NaN;
    if (Number.isNaN(due)) {
      // Not walking anywhere on their own account: no phone bout carries on, normal pace.
      if (this.phone[r]) this.hangUp(w, r);
      if (this.factor[r] !== 1 || this.hurrying[r]) {
        this.factor[r] = 1;
        this.hurrying[r] = 0;
        w.setPace?.(r, 1);
      }
      return;
    }
    w.positionOf(r, this.pos);
    const norms = w.settingAt?.(this.pos[0]!, this.pos[1]!, this.pos[2]!);
    const walk = Math.hypot(this.dest[0]! - this.pos[0]!, this.dest[2]! - this.pos[2]!) * p.detour + Math.abs(this.dest[1]! - this.pos[1]!) * 8;
    // Phone bouts: start one now and then; the rate keeps the shares in PACE_PARAMS (a share s
    // of the time in bouts of mean length L starts one at s / (L (1 - shares)) a second).
    if (this.phone[r] && t >= this.phoneUntil[r]!) {
      this.phone[r] = 0;
      const g = w.gestureOf?.(r);
      if (g === 'text' || g === 'callPhone') w.gesture(r, 'none');
    }
    if (!this.phone[r]) {
      const free = 1 - p.textShare - p.callShare;
      const textRate = p.textShare / (free * mean(p.textBout));
      const callRate = p.callShare / (free * mean(p.callBout));
      const u = this.rand(r);
      const step = STRIDE / 30; // seconds between updates
      if (u < textRate * step) this.startPhone(w, r, 1, t + range(p.textBout, this.rand(r)));
      else if (u < (textRate + callRate) * step) {
        const until = t + range(p.callBout, this.rand(r));
        this.startPhone(w, r, 2, until);
        // Some calls are taken standing still, at a wall or a shop front, by people with time to
        // spare (beyond the walk): for as long as they can spare. The others talk as they walk.
        const spare = due - t - walk / (rec.speed * (norms?.pace ?? 1) * p.calling);
        if (norms?.stand === 'edge' && this.rand(r) < p.callStop && spare >= p.callStopMin && w.standingSpot?.(this.pos[0]!, this.pos[1]!, this.pos[2]!, 6, this.spot)) {
          if (w.holdCasual?.(r, { x: this.spot[0]!, y: this.spot[1]!, z: this.spot[2]! }, this.spot[3]!)) {
            this.standing.set(r, Math.min(until, t + spare));
            return;
          }
        }
      }
    }
    // Keep the phone gesture going, unless something else is being shown.
    if (this.phone[r]) {
      const g = w.gestureOf?.(r) ?? 'none';
      const kind = this.phone[r] === 1 ? 'text' : 'callPhone';
      if (g === 'none' || g === kind) w.gesture(r, kind, 2);
    }
    const phone = this.phone[r] === 1 ? textingFactor(ageOf(rec)) : this.phone[r] === 2 ? p.calling : 1;
    const own = rec.speed * (norms?.pace ?? 1) * phone * (this.moodPace?.[r] ?? 1);
    // In a queue or held up, walking faster won't help (yet).
    if (Number.isNaN(this.patience[r]!)) this.patience[r] = personalityOf(rec).patience;
    const margin = p.hurryMargin + (0.5 - this.patience[r]!) * p.hurryTemper;
    const hurry = w.walking?.(r) === false ? 1 : hurryFor(walk, due - t, own, p, margin);
    const v = own * hurry > p.walkMax ? Math.max(own, p.walkMax) : own * hurry;
    const f = v / rec.speed;
    this.hurrying[r] = hurry >= p.hurryAt ? 1 : 0;
    if (Math.abs(f - this.factor[r]!) > 0.005) {
      this.factor[r] = f;
      w.setPace?.(r, f);
    }
  }

  private startPhone(w: EventWorld, r: number, kind: 1 | 2, until: number): void {
    this.phone[r] = kind;
    this.phoneUntil[r] = until;
    w.gesture(r, kind === 1 ? 'text' : 'callPhone', 2);
  }

  /** A deterministic draw for record r (the same run gives the same draws). */
  private rand(r: number): number {
    const k = r >= 0 && r < this.draws.length ? (this.draws[r] = this.draws[r]! + 1) : ++this.spareDraws;
    return hash01(r * 7919 + 13, k);
  }
}

const mean = (a: [number, number]) => (a[0] + a[1]) / 2;
const range = (a: [number, number], u: number) => a[0] + (a[1] - a[0]) * u;

export function hash01(a: number, b: number): number {
  let h = Math.imul(a ^ 0x2c1b3c6d, 0x9e3779b1) ^ Math.imul(b + 0x6a09e667, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}
