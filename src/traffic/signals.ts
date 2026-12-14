/**
 * Fixed-time traffic signals (docs/engine/traffic.md). A plan is a list of phases, each giving
 * green to some approaches, followed by amber and all-red. Where a signal stands in its cycle
 * depends only on the clock, so the simulation and the renderer agree without sending anything,
 * and a jump in time needs no settling.
 */
import type { Approach, SignalPlanDef } from '../world/streets';

export type Light = 'green' | 'amber' | 'red';

export const SIGNAL_DEFAULTS = {
  amber: 3,
  allRed: 2,
  /** Default cycle for a two-phase plan (s), and the major axis's share of the green. */
  cycle: 75,
  majorShare: 0.62,
} as const;

/** A plan resolved: phase boundaries within the cycle. */
export interface SignalPlan {
  phases: Array<{ go: ReadonlySet<Approach>; green: number; start: number; walk: boolean; demand: boolean }>;
  /** Whether people cross only in pedestrian stages (phases with walk). */
  stages: boolean;
  amber: number;
  allRed: number;
  cycle: number;
  /**
   * Shifts the plan in time (s): t + offset is where it stands in its cycle. Fixed-time plans
   * keep the offset they're given; a plan with stages on demand moves it as stages are skipped
   * or traffic rests on green (SignalBank), and everyone reading the plan sees the same.
   */
  offset: number;
  /** A button has been pressed since the last pedestrian stage (SignalBank). */
  called: boolean;
  /** The offset the plan was given (SignalBank resets to it after a jump in time). */
  offset0: number;
}

export function resolvePlan(def: SignalPlanDef): SignalPlan {
  const amber = def.amber ?? SIGNAL_DEFAULTS.amber;
  const allRed = def.allRed ?? SIGNAL_DEFAULTS.allRed;
  let t = 0;
  const phases = def.phases.map((p) => {
    const ph = { go: new Set(p.go), green: p.green, start: t, walk: !!p.walk, demand: !!p.walk && !!p.demand };
    t += p.green + amber + allRed;
    return ph;
  });
  return { phases, stages: phases.some((p) => p.walk), amber, allRed, cycle: t, offset: def.offset ?? 0, called: false, offset0: def.offset ?? 0 };
}

/** The default plan: the major axis's approaches, then the other axis's. */
export function defaultPlan(major: 'x' | 'z', offset = 0): SignalPlanDef {
  const green = SIGNAL_DEFAULTS.cycle - 2 * (SIGNAL_DEFAULTS.amber + SIGNAL_DEFAULTS.allRed);
  const g1 = Math.round(green * SIGNAL_DEFAULTS.majorShare);
  const axis = (a: 'x' | 'z'): Approach[] => (a === 'x' ? ['+x', '-x'] : ['+z', '-z']);
  return { phases: [{ go: axis(major), green: g1 }, { go: axis(major === 'x' ? 'z' : 'x'), green: green - g1 }], offset };
}

/**
 * The light an approach shows at time t (s since midnight), and how long until it changes (s).
 * An approach in no phase is always red.
 */
export function lightAt(plan: SignalPlan, approach: Approach, t: number, out?: { light: Light; left: number }): { light: Light; left: number } {
  const o = out ?? { light: 'red' as Light, left: 0 };
  const c = (((t + plan.offset) % plan.cycle) + plan.cycle) % plan.cycle;
  for (const p of plan.phases) {
    if (!p.go.has(approach)) continue;
    const u = c - p.start;
    if (u >= 0 && u < p.green) {
      o.light = 'green';
      o.left = p.green - u;
      return o;
    }
    if (u >= p.green && u < p.green + plan.amber) {
      o.light = 'amber';
      o.left = p.green + plan.amber - u;
      return o;
    }
  }
  // Red until this approach's next green.
  let next = Infinity;
  for (const p of plan.phases) {
    if (!p.go.has(approach)) continue;
    const u = (p.start - c + plan.cycle) % plan.cycle;
    next = Math.min(next, u);
  }
  o.light = 'red';
  o.left = next;
  return o;
}

/**
 * Whether people crossing a road along `axis` may start to walk: in a pedestrian stage if the
 * plan has one, otherwise while the traffic alongside them (on the other axis) has green; not
 * in the last `clearance` seconds (s) of it (see walkClearance).
 */
export function walkAt(plan: SignalPlan, crossingRoadAxis: 'x' | 'z', t: number, clearance = 5): boolean {
  if (plan.stages) {
    const c = (((t + plan.offset) % plan.cycle) + plan.cycle) % plan.cycle;
    for (const p of plan.phases) if (p.walk && c >= p.start && c < p.start + p.green - clearance) return true;
    return false;
  }
  const along: Approach = crossingRoadAxis === 'x' ? '+z' : '+x';
  const l = lightAt(plan, along, t);
  return l.light === 'green' && l.left > clearance;
}

/** Walking speed the clearance allows for (m/s): slower walkers than most (MUTCD uses 1.07). */
const CLEARANCE_SPEED = 1.2;

/**
 * Seconds before the end of a walk that people stop starting out, for a crossing `length` m
 * long: enough, with the amber and all-red after it, to get across at CLEARANCE_SPEED.
 */
export function walkClearance(plan: SignalPlan, length: number): number {
  return Math.max(3, length / CLEARANCE_SPEED - plan.amber - plan.allRed);
}

/** What a pedestrian head shows. */
export type Figure = 'walk' | 'clear' | 'wait';

/**
 * What people crossing a road along `axis` see at time t: the green figure ('walk', while they
 * may start), the countdown ('clear': the last `clearance` seconds of the walk, then the amber,
 * while those on the crossing finish), or the red figure ('wait'). `left` is the countdown's
 * number while clearing (seconds to the end of the amber), and while waiting the seconds until
 * the next walk (assuming the plan runs as it stands).
 */
export function figureAt(plan: SignalPlan, crossingRoadAxis: 'x' | 'z', t: number, clearance = 5, out?: { figure: Figure; left: number }): { figure: Figure; left: number } {
  const o = out ?? { figure: 'wait' as Figure, left: 0 };
  const c = (((t + plan.offset) % plan.cycle) + plan.cycle) % plan.cycle;
  // The walk windows in the cycle: [start, end of green) for each, people starting until end - clearance.
  let next = Infinity;
  const consider = (start: number, end: number): boolean => {
    if (c >= start && c < end - clearance) {
      o.figure = 'walk';
      o.left = end - clearance - c;
      return true;
    }
    if (c >= end - clearance && c < end + plan.amber) {
      o.figure = 'clear';
      o.left = end + plan.amber - c;
      return true;
    }
    next = Math.min(next, (start - c + plan.cycle) % plan.cycle);
    return false;
  };
  if (plan.stages) {
    for (const p of plan.phases) if (p.walk && consider(p.start, p.start + p.green)) return o;
  } else {
    const along: Approach = crossingRoadAxis === 'x' ? '+z' : '+x';
    for (const p of plan.phases) if (p.go.has(along) && consider(p.start, p.start + p.green)) return o;
  }
  o.figure = 'wait';
  o.left = next;
  return o;
}

/**
 * Signal plans with pedestrian stages on demand (`demand` on a walk phase): buttons call the
 * stage; if nobody has pressed when it comes round, it's skipped, and where the traffic before
 * and after it is the same (a crossing on its own) that traffic rests on green until someone
 * presses. Kept by moving each plan's offset, so everyone reading the plan (drivers, the crowd,
 * the renderer) sees the same lights. Fixed-time plans are left alone (a button there only
 * lights its "wait" lamp).
 */
export class SignalBank {
  constructor(readonly plans: readonly SignalPlan[]) {}

  /** Someone pressed a button for a crossing following `plan`. */
  call(plan: SignalPlan): void {
    plan.called = true;
  }

  /** Back to how each plan was given (after a jump in time). */
  reset(): void {
    for (const p of this.plans) {
      p.offset = p.offset0;
      p.called = false;
    }
  }

  /** Advances to time t from t - dt. */
  step(t: number, dt: number): void {
    for (const p of this.plans) {
      if (!p.stages) {
        p.called = false; // no stage to call: people walk with the traffic alongside
        continue;
      }
      if (!p.phases.some((ph) => ph.demand)) {
        // Fixed time: the call is answered when the stage comes round.
        if (p.called && figureAt(p, 'x', t, 0).figure === 'walk') p.called = false;
        continue;
      }
      const n = p.phases.length;
      for (let k = 0; k < n; k++) {
        const ph = p.phases[k]!;
        if (!ph.walk) continue;
        const c = (((t + p.offset) % p.cycle) + p.cycle) % p.cycle;
        const inStage = c >= ph.start && c < ph.start + ph.green;
        if (ph.demand && !p.called) {
          const prev = p.phases[(k + n - 1) % n]!;
          const after = p.phases[(k + 1) % n]!;
          const same = !prev.walk && prev.go.size === after.go.size && [...prev.go].every((g) => after.go.has(g));
          const prevEnd = prev.start + prev.green;
          if (same) {
            // Rest on the traffic's green: hold the plan just before its amber.
            const over = c - prevEnd;
            if (over >= 0 && over < dt + 1e-6) p.offset = mod(p.offset - over - 1e-4, p.cycle);
            continue;
          }
          if (inStage && c < ph.start + dt + 1e-6) {
            // Skip the stage: on to the phase after it.
            p.offset = mod(p.offset + ph.green + p.amber + p.allRed - (c - ph.start), p.cycle);
            continue;
          }
        }
        // Answered when the stage starts (a press during it, or its countdown, waits for the next one).
        if (inStage && p.called && c < ph.start + dt + 1e-6) p.called = false;
      }
    }
  }
}

function mod(a: number, m: number): number {
  return ((a % m) + m) % m;
}
