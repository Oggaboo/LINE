/**
 * Plans: a person's day as a few steps with preferred times and some give, turned into a schedule
 * (src/population/schedule.ts) for that person on that day.
 *
 * A fixed schedule says "be in room 12 from 9:00 to 10:00", the same for everyone. A plan says "home
 * until it's time to go; coffee on the way, most days; at work around 9:00, give or take ten
 * minutes". Compiling it draws today's times from the give, skips the steps that won't happen
 * today, and works backwards from appointments: to be at work at 8:56 after a 9-minute walk,
 * leave home at about 8:47 (less the person's usual delay getting out of the door). So people
 * aren't late by design; they're late when something holds them up.
 *
 * Fixed schedules still work as they are: a fixed schedule is a plan with no give.
 */
import type { Rng } from '../core/rng';
import type { MapDef } from '../world/map';
import type { Activity, ScheduleBlock, ScheduleDef } from './schedule';

export interface PlanStep {
  /** What to do there. */
  activity: Activity;
  /**
   * When to be there (s since midnight): an appointment. Without it, the step follows straight
   * on from the one before (after its stay and the walk).
   */
  at?: number;
  /** Give on `at`, as a standard deviation (s); drawn values are kept within twice it. */
  flex?: number;
  /** How long to stay (s): drawn between the two. Ignored for the last step, which stays until the plan's end. */
  stay?: [number, number];
  /** Chance of doing this step today (default 1). */
  chance?: number;
  /**
   * The step can only be left at set times: a train or bus pulling in lets its passengers off
   * every `every` seconds from `first`. People take the last one that still gets them where
   * they're going on time (or, running late, the next), then take `spread` seconds more to get
   * going (off the train and up from the platform, by where they were in it): arrivals come in
   * waves.
   */
  departs?: { first: number; every: number; spread?: [number, number] };
  /**
   * Leave this step at this time (s), as the person has learnt to (see Departures in
   * src/population/departure.ts), instead of working back from the next appointment: the steps
   * after it follow on, and they arrive when they arrive, early or late. On a step that `departs`
   * at set times: the first departure at or after it, then the `spread`. Only on a step people set
   * off from towards an appointment (the first step, or an appointment with another after it);
   * elsewhere it's ignored.
   */
  leaveAt?: number;
  label?: string;
}

export interface PlanDef {
  steps: PlanStep[];
  /** When the day's plan ends (the last step's end). */
  until: number;
}

export interface PlanContext {
  /** When the first step starts (usually the scenario's start, or earlier). */
  start: number;
  /** Walking time between two places (s). */
  travel: (from: string, to: string) => number;
  /** Usual delay getting going (s): the middle of the person's departure range. */
  depart: number;
  rng: Rng;
}

const departs = (s: PlanStep) => s.departs !== undefined && s.departs.every > 0;

/** Shortest time anyone stays somewhere before leaving for an appointment (s). */
const MIN_STAY = 30;

/**
 * Today's schedule for a plan (deterministic for the same random stream). Steps between two
 * appointments are placed backwards from the later one: leave home in time to stop for coffee and
 * still be at work around 9:00. If there isn't time for them, they go forwards from the earlier one
 * instead, and the person arrives late. Steps after the last appointment follow on, each after its
 * stay and the walk.
 */
export function compilePlan(plan: PlanDef, ctx: PlanContext): ScheduleDef {
  const steps = plan.steps.filter((s, k) => k === 0 || (s.chance ?? 1) >= 1 || ctx.rng.next() < (s.chance ?? 1));
  const n = steps.length;
  const due = steps.map((s, k) => {
    if (k === 0 || s.at === undefined) return undefined;
    const f = s.flex ?? 0;
    return f > 0 ? s.at + Math.max(-2 * f, Math.min(2 * f, ctx.rng.normal(0, f))) : s.at;
  });
  const stay = steps.map((s) => (s.stay ? ctx.rng.range(s.stay[0], s.stay[1]) : MIN_STAY));
  /** From the end of step a to arriving at step b: the delay getting going, then the walk. */
  const gap = (a: number, b: number) => ctx.depart + ctx.travel(steps[a]!.activity.place, steps[b]!.activity.place);
  const start: number[] = new Array(n).fill(0);
  const end: number[] = new Array(n).fill(0);
  start[0] = ctx.start;
  let i = 0;
  while (i < n - 1) {
    let j = i + 1;
    while (j < n && due[j] === undefined) j++;
    if (j === n) {
      // No appointment left: one after another.
      for (let k = i + 1; k < n; k++) {
        end[k - 1] = start[k - 1]! + stay[k - 1]!;
        start[k] = Math.max(end[k - 1]! + 1, end[k - 1]! + gap(k - 1, k));
      }
      break;
    }
    const fixed = steps[i]!.leaveAt;
    if (fixed !== undefined) {
      // Leaving when they've learnt to: forwards from there, whenever that gets them there.
      let at = Math.max(start[i]! + MIN_STAY, fixed);
      const d = steps[i]!.departs;
      if (d && d.every > 0) at = d.first + Math.max(0, Math.ceil((at - d.first) / d.every)) * d.every + ctx.rng.range(d.spread?.[0] ?? 0, d.spread?.[1] ?? 0);
      end[i] = at;
      for (let k = i + 1; k < j; k++) {
        start[k] = end[k - 1]! + gap(k - 1, k);
        end[k] = start[k]! + stay[k]!;
      }
      start[j] = Math.max(due[j]!, end[j - 1]! + 1);
      i = j;
      continue;
    }
    // Backwards from the appointment at j.
    let e = due[j]! - gap(j - 1, j);
    const ends: number[] = [];
    const starts: number[] = [];
    for (let k = j - 1; k > i; k--) {
      ends[k] = e;
      starts[k] = e - stay[k]!;
      e = starts[k]! - gap(k - 1, k);
    }
    if (departs(steps[i]!) && e >= start[i]! + MIN_STAY) {
      // Leaving at set times: the last departure that's still early enough.
      const d = steps[i]!.departs!;
      const late = ctx.rng.range(d.spread?.[0] ?? 0, d.spread?.[1] ?? 0);
      const k = Math.floor((e - late - d.first) / d.every);
      const at = d.first + k * d.every + late;
      // The ones in between move earlier by as much.
      const shift = e - at;
      if (at >= start[i]! + MIN_STAY) {
        e = at;
        for (let k2 = i + 1; k2 < j; k2++) {
          starts[k2] = starts[k2]! - shift;
          ends[k2] = ends[k2]! - shift;
        }
      }
    }
    if (e >= start[i]! + MIN_STAY) {
      end[i] = e;
      for (let k = i + 1; k < j; k++) {
        start[k] = starts[k]!;
        end[k] = ends[k]!;
      }
      start[j] = due[j]!;
    } else {
      // Not enough time: forwards, and late (on the next departure, if it leaves at set times).
      end[i] = start[i]! + MIN_STAY;
      const d = steps[i]!.departs;
      if (d) end[i] = d.first + Math.ceil((end[i]! - d.first) / d.every) * d.every + ctx.rng.range(d.spread?.[0] ?? 0, d.spread?.[1] ?? 0);
      for (let k = i + 1; k < j; k++) {
        start[k] = end[k - 1]! + gap(k - 1, k);
        end[k] = start[k]! + stay[k]!;
      }
      start[j] = Math.max(due[j]!, end[j - 1]! + 1);
    }
    i = j;
  }
  end[n - 1] = Math.max(plan.until, start[n - 1]! + MIN_STAY);
  const blocks: ScheduleBlock[] = steps.map((s, k) => ({ start: start[k]!, end: end[k]!, activity: s.activity, ...(s.label ? { label: s.label } : {}) }));
  return { blocks };
}

/**
 * Walking time between places on a map, from the straight line between their entries: times
 * 1.3 for the way streets bend round blocks, at `speed` m/s. Good enough to leave on time; the
 * walk itself follows the real route.
 */
export function straightTravel(map: MapDef, speed: number, detour = 1.3): (from: string, to: string) => number {
  const at = new Map(map.places.map((p) => [p.id, p.entry]));
  return (a, b) => {
    const p = at.get(a);
    const q = at.get(b);
    if (!p || !q) return 0;
    return (Math.hypot(q.x - p.x, q.z - p.z) * detour + Math.abs(q.y - p.y) * 8) / speed;
  };
}
