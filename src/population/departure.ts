/**
 * Departure-time choice: when to leave, from what it cost before.
 *
 * Someone due somewhere at a set time weighs, for each time they could leave, the time on the way
 * (α a minute), getting there early (β a minute) and getting there late (γ a minute: worst). How
 * long the way takes depends on when they leave (a queue at a junction, a wait at a crossing, the
 * train they can make), and they don't know it in advance. They know what their own mornings
 * cost: each person remembers the few departure times they've tried and what each cost them.
 * Most days they leave at one of those, cheaper ones more often; some days they try a new time
 * near their best. (This is how MATSim's agents learn: a few remembered plans with scores, and
 * a share trying something new each iteration.)
 *
 * At a single bottleneck everyone leaving for the same time makes a queue; people who'd rather
 * be early than wait in it leave earlier, until no one can do better by moving. That settled
 * morning is known in closed form (Vickrey 1969; Arnott, de Palma and Lindsey 1990):
 * `bottleneckEquilibrium`. `pointQueue` plays one such day cheaply, for days that aren't played
 * out with bodies.
 *
 * Learning from your own mornings is slow (tens of days to settle) but steady. Learning from a
 * picture of the day that everyone shares (the traffic news) is faster, but everyone reads the
 * same day and moves together, and the morning swings from day to day instead of settling. So
 * a world settles its people by playing cheap days before the one that's watched.
 */
import type { Rng } from '../core/rng';

export interface DepartureParams {
  /**
   * What a minute costs (any unit: only the ratios matter): on the way (α), arriving early (β),
   * arriving late (γ). Small 1982 (*Am Econ Rev* 72:467), work trips: β/α about 0.61, γ/α about
   * 2.4. A settled morning needs β < α (otherwise everyone would leave as early as they could).
   */
  alpha: number;
  beta: number;
  gamma: number;
  /**
   * What arriving late at all costs, on top of γ a minute, in minutes on the way: Small 1982
   * estimated one beside β and γ. 0 until its value is checked (see docs/engine/departure.md).
   */
  lateAtAll: number;
  /** How many departure times each person remembers (the cheapest they've tried). */
  remember: number;
  /** Chance each day of trying a new time instead of one remembered. */
  explore: number;
  /** How far from their cheapest remembered time a new one is tried, either way (s). */
  spread: number;
  /**
   * Noise in picking among remembered times, in minutes of cost: one that cost this much more
   * than the cheapest is picked e (2.7) times less often.
   */
  noise: number;
  /**
   * Weight of the latest morning in what a remembered time costs (1: only the latest). A time
   * tried fewer than 1 / `learn` times is the mean of its mornings so far.
   */
  learn: number;
}

export const DEPARTURE_PARAMS: DepartureParams = {
  alpha: 1,
  beta: 0.61,
  gamma: 2.4,
  lateAtAll: 0,
  remember: 4,
  explore: 0.3,
  spread: 1200,
  noise: 2,
  learn: 1,
};

/**
 * What a trip cost (minutes of time on the way, at α = 1 a minute): leaving at `depart` (s),
 * taking `travel` (s), due at `due` (s).
 */
export function tripCost(depart: number, travel: number, due: number, p: Pick<DepartureParams, 'alpha' | 'beta' | 'gamma'> & Partial<Pick<DepartureParams, 'lateAtAll'>> = DEPARTURE_PARAMS): number {
  const arrive = depart + travel;
  const late = arrive > due ? (p.lateAtAll ?? 0) : 0;
  return (p.alpha * travel + p.beta * Math.max(0, due - arrive) + p.gamma * Math.max(0, arrive - due)) / 60 + late;
}

/** Departure times for a set of people, each learning from their own mornings. */
export class Departures {
  readonly p: DepartureParams;
  /** Remembered departure times (s), `remember` a person; NaN: none yet. */
  private readonly times: Float64Array;
  /** What each remembered time cost (min); NaN: not yet known. */
  private readonly costs: Float64Array;
  /** How many mornings each remembered time has been tried. */
  private readonly uses: Uint32Array;
  /** Which remembered time each person is leaving at today. */
  private readonly today: Int32Array;
  private readonly weights: Float64Array;

  constructor(
    /** How many people. */
    readonly n: number,
    params: Partial<DepartureParams> = {},
  ) {
    this.p = { ...DEPARTURE_PARAMS, ...params };
    const m = Math.max(1, Math.floor(this.p.remember));
    this.times = new Float64Array(n * m).fill(NaN);
    this.costs = new Float64Array(n * m).fill(NaN);
    this.uses = new Uint32Array(n * m);
    this.today = new Int32Array(n).fill(-1);
    this.weights = new Float64Array(m);
  }

  private get m(): number {
    return this.weights.length;
  }

  /**
   * When person `i` leaves today (s). `first` is when they'd leave with nothing to go on (their
   * due time less the way's time with nobody about, say); used until they've a morning behind
   * them.
   */
  choose(i: number, first: number, rng: Rng): number {
    const m = this.m;
    const o = i * m;
    let best = -1;
    let bc = Infinity;
    let known = 0;
    for (let k = 0; k < m; k++) {
      const c = this.costs[o + k]!;
      if (Number.isNaN(this.times[o + k]!)) continue;
      known++;
      if (c < bc) {
        bc = c;
        best = k;
      }
    }
    if (best < 0) {
      // Nothing to go on, or the only time remembered hasn't been reported yet: leave as planned.
      const k = known ? this.slotOf(o, first) : 0;
      if (this.times[o + k] !== first) this.uses[o + k] = 0;
      this.times[o + k] = first;
      this.today[i] = k;
      return first;
    }
    if (rng.next() < this.p.explore) {
      // Try somewhere near the best: in a free slot, or in place of the dearest other one.
      let slot = -1;
      let worst = -Infinity;
      for (let k = 0; k < m; k++) {
        if (Number.isNaN(this.times[o + k]!)) {
          slot = k;
          break;
        }
        const c = this.costs[o + k]!;
        if (k !== best && (Number.isNaN(c) || c > worst)) {
          worst = Number.isNaN(c) ? Infinity : c;
          slot = k;
        }
      }
      if (slot >= 0) {
        const t = this.times[o + best]! + (rng.next() * 2 - 1) * this.p.spread;
        this.times[o + slot] = t;
        this.costs[o + slot] = NaN;
        this.uses[o + slot] = 0;
        this.today[i] = slot;
        return t;
      }
    }
    // One of the remembered times, cheaper ones more often.
    const w = this.weights;
    let sum = 0;
    for (let k = 0; k < m; k++) {
      const c = this.costs[o + k]!;
      w[k] = Number.isNaN(c) ? 0 : Math.exp(-(c - bc) / Math.max(1e-6, this.p.noise));
      sum += w[k]!;
    }
    let u = rng.next() * sum;
    let pick = best;
    for (let k = 0; k < m; k++) {
      u -= w[k]!;
      if (w[k]! > 0 && u <= 0) {
        pick = k;
        break;
      }
    }
    this.today[i] = pick;
    return this.times[o + pick]!;
  }

  /** A slot for a new time: a free one, else the one already holding that time, else 0. */
  private slotOf(o: number, t: number): number {
    for (let k = 0; k < this.m; k++) if (Number.isNaN(this.times[o + k]!) || this.times[o + k] === t) return k;
    return 0;
  }

  /**
   * After person `i`'s trip today: it took `travel` (s) and they were due at `due` (s). Returns
   * what it cost them (min), now remembered against the time they left.
   */
  report(i: number, travel: number, due: number): number {
    const k = this.today[i]!;
    if (k < 0) return NaN;
    const o = i * this.m + k;
    const c = tripCost(this.times[o]!, travel, due, this.p);
    const old = this.costs[o]!;
    // The mean of the mornings so far, then (once that's below `learn`) the recent ones more.
    const w = Math.max(this.p.learn, 1 / ++this.uses[o]!);
    this.costs[o] = Number.isNaN(old) ? c : (1 - w) * old + w * c;
    this.today[i] = -1;
    return c;
  }

  /** The time person `i` left (or leaves) today (s); NaN if they haven't chosen. */
  leaving(i: number): number {
    const k = this.today[i]!;
    return k < 0 ? NaN : this.times[i * this.m + k]!;
  }

  /**
   * The time person `i` would leave on a day that counts: their cheapest remembered one, of
   * those tried more than once if any (one lucky morning isn't a habit; NaN if they've none).
   * Trying new times is for the days they learn on; on the day that's played they go with
   * what's worked.
   */
  best(i: number): number {
    const o = i * this.m;
    for (const min of [2, 1]) {
      let best = NaN;
      let bc = Infinity;
      for (let k = 0; k < this.m; k++) {
        const c = this.costs[o + k]!;
        if (!Number.isNaN(this.times[o + k]!) && this.uses[o + k]! >= min && c < bc) {
          bc = c;
          best = this.times[o + k]!;
        }
      }
      if (!Number.isNaN(best)) return best;
    }
    return NaN;
  }

  /** Person `i`'s remembered times and what each cost (for an inspector). */
  remembered(i: number): { time: number; cost: number }[] {
    const out: { time: number; cost: number }[] = [];
    const o = i * this.m;
    for (let k = 0; k < this.m; k++) if (!Number.isNaN(this.times[o + k]!)) out.push({ time: this.times[o + k]!, cost: this.costs[o + k]! });
    return out.sort((a, b) => a.cost - b.cost);
  }
}

/** One person's morning, for learning when to leave over days that aren't played out. */
export interface CheapMorning {
  /** When person `i` would leave with nothing to go on (s since midnight). */
  first(i: number): number;
  /** When they're due (s). */
  due(i: number): number;
  /**
   * How long the way takes them leaving at `leave` (s), any wait to board included; drawn afresh
   * each day. One person's trip doesn't depend on anyone else's (nobody queues behind anyone):
   * a shared bottleneck needs its own day, as `pointQueue`.
   */
  trip(i: number, leave: number, rng: Rng): number;
}

/**
 * Plays `days` cheap mornings for everyone in `dep`: each chooses when to leave, travels, and
 * remembers what it cost. Returns each day's average cost (min) and share arriving late.
 */
export function settleDays(dep: Departures, days: number, m: CheapMorning, rng: Rng): { cost: number; late: number }[] {
  const out: { cost: number; late: number }[] = [];
  for (let d = 0; d < days; d++) {
    let cost = 0;
    let late = 0;
    for (let i = 0; i < dep.n; i++) {
      const leave = dep.choose(i, m.first(i), rng);
      const travel = m.trip(i, leave, rng);
      const due = m.due(i);
      cost += dep.report(i, travel, due);
      if (leave + travel > due) late++;
    }
    out.push({ cost: cost / Math.max(1, dep.n), late: late / Math.max(1, dep.n) });
  }
  return out;
}

/**
 * One day at a single bottleneck: a point queue that lets `capacity` people through a second,
 * `freeFlow` seconds from setting off. Given everyone's departure times (s), how long each took
 * (s), and the travel time for anyone leaving at any time t that day (the queue they'd have
 * met). Arrivals at the queue are taken in order of departure.
 */
export function pointQueue(departs: ArrayLike<number>, capacity: number, freeFlow: number): { travel: Float64Array; at: (t: number) => number } {
  const n = departs.length;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => departs[a]! - departs[b]!);
  const travel = new Float64Array(n);
  /** Each one's time reaching the queue and through it, in order: the queue's state over the day. */
  const reach = new Float64Array(n);
  const out = new Float64Array(n);
  let last = -Infinity;
  const h = 1 / capacity;
  for (let q = 0; q < n; q++) {
    const i = order[q]!;
    const r = departs[i]! + freeFlow;
    const o = Math.max(r, last + h);
    last = o;
    reach[q] = r;
    out[q] = o;
    travel[i] = o - departs[i]!;
  }
  /** Leaving at t: through after everyone who reached the queue before them. */
  const at = (t: number): number => {
    const r = t + freeFlow;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (reach[mid]! <= r) lo = mid + 1;
      else hi = mid;
    }
    const o = lo > 0 ? Math.max(r, out[lo - 1]! + h) : r;
    return o - t;
  };
  return { travel, at };
}

/**
 * The settled morning at a single bottleneck for `n` people all due at the same time (Vickrey
 * 1969; Arnott, de Palma and Lindsey 1990): each one's cost (minutes, besides the free-flow
 * time itself, at α = 1 a minute), the share arriving late, the departure rates while people
 * arrive early and late (people a second, with the bottleneck's `capacity` a second), and how
 * long the peak lasts.
 */
export function bottleneckEquilibrium(n: number, capacity: number, p: Pick<DepartureParams, 'alpha' | 'beta' | 'gamma'> = DEPARTURE_PARAMS): {
  cost: number;
  lateShare: number;
  earlyRate: number;
  lateRate: number;
  /** How long the peak lasts (s). */
  peak: number;
} {
  const { alpha: a, beta: b, gamma: g } = p;
  const peak = n / capacity;
  return {
    cost: ((b * g) / (b + g) / a) * (peak / 60),
    lateShare: b / (b + g),
    earlyRate: (capacity * a) / (a - b),
    lateRate: (capacity * a) / (a + g),
    peak,
  };
}
