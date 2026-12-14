/**
 * Visitors: people who don't live or work on the map but come through it, by kind, area and
 * hour. A table says, for each kind, how many arrive an hour through the day, where they come in,
 * where they go and for how long. `visitorPlans` turns it into plans; the scenario makes the
 * records (and `applyKind` makes them that kind of person).
 *
 * `tripStarts` counts, from the plans alone, when people set off and why, by the hour: for
 * checking a map's day against travel surveys.
 */
import type { Rng } from '../core/rng';
import type { PlanDef } from './plans';
import type { NpcRecord } from './records';
import { departureDelay, type ScheduleBlock } from './schedule';

export interface VisitorDef {
  /** A KINDS id (src/population/kinds.ts). */
  kind: string;
  /** Arrivals an hour through the day: [time (s since midnight), rate] points, straight lines between, none outside. */
  perHour: Array<[number, number]>;
  /** Places they come in from (beyond the map), picked evenly. */
  from: string[];
  /** Where they're going, picked evenly. Without it, they go through: out by another of `from`. */
  to?: string[];
  /** What they do there (default: wander). */
  mode?: 'wander' | 'seat' | 'stand';
  /** A slot index or tag there, for seat and stand. */
  slot?: number | string;
  /** How long they stay (s), then leave by one of `from`. Without it, they stay. */
  stay?: [number, number];
  /** What they're doing, as their plan says (default: the kind). */
  label?: string;
  /** Why they're out, for `tripStarts` (default: the kind). */
  purpose?: string;
}

export interface Visitor {
  kind: string;
  purpose: string;
  /** When they come in. */
  at: number;
  plan: PlanDef;
}

export interface VisitorContext {
  /** Arrivals from this time... */
  start: number;
  /** ...to this, which is also when their plans end. */
  until: number;
  /** Walking time between places (s), as plans use (src/population/plans.ts). */
  travel: (from: string, to: string) => number;
  /** The delay getting going (s), as plans use. */
  depart: number;
  rng: Rng;
}

/** The rate (an hour) at a time, from [time, rate] points. */
export function rateAt(points: Array<[number, number]>, t: number): number {
  if (!points.length || t < points[0]![0] || t > points[points.length - 1]![0]) return 0;
  for (let k = 1; k < points.length; k++) {
    const [t1, r1] = points[k]!;
    const [t0, r0] = points[k - 1]!;
    if (t <= t1) return t1 === t0 ? r1 : r0 + ((r1 - r0) * (t - t0)) / (t1 - t0);
  }
  return points[points.length - 1]![1];
}

/**
 * Plans for a table of visitors: for each row, arrivals at random (a Poisson process at the
 * row's rate through the day), each coming in at one of its places at that time and walking to
 * where they're going, staying a while and leaving if the row says so.
 */
export function visitorPlans(table: VisitorDef[], ctx: VisitorContext): Visitor[] {
  const out: Visitor[] = [];
  for (const def of table) {
    const rng = ctx.rng.fork(`visitors-${def.kind}-${def.label ?? ''}`);
    const peak = Math.max(0, ...def.perHour.map(([, r]) => r)) / 3600;
    if (peak <= 0 || !def.from.length) continue;
    // Thinning: candidates at the peak rate, each kept with the rate then over the peak.
    for (let t = ctx.start; ; ) {
      t += -Math.log(1 - rng.next()) / peak;
      if (t >= ctx.until) break;
      if (rng.next() * peak * 3600 >= rateAt(def.perHour, t)) continue;
      const from = def.from[rng.int(def.from.length)]!;
      let to: string;
      if (def.to?.length) to = def.to[rng.int(def.to.length)]!;
      else {
        const others = def.from.filter((f) => f !== from);
        to = others.length ? others[rng.int(others.length)]! : from;
      }
      const label = def.label ?? def.kind;
      const arrive = t + ctx.depart + ctx.travel(from, to);
      const steps: PlanDef['steps'] = [
        { activity: { place: from, mode: 'wander' }, label: 'beyond the map' },
        { activity: { place: to, mode: def.mode ?? 'wander', ...(def.slot !== undefined ? { slot: def.slot } : {}) }, at: arrive, flex: 0, label, ...(def.stay && def.to?.length ? { stay: def.stay } : {}) },
      ];
      if (def.stay && def.to?.length) steps.push({ activity: { place: def.from[rng.int(def.from.length)]!, mode: 'wander' }, label: 'leaving' });
      out.push({ kind: def.kind, purpose: def.purpose ?? def.kind, at: t, plan: { steps, until: ctx.until } });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

export interface TripStarts {
  /** The start of each bin (s since midnight). */
  bins: number[];
  /** Trips set off in each bin, by purpose. */
  byPurpose: Map<string, number[]>;
  /** All trips in each bin. */
  total: number[];
}

/**
 * When people set off, and why, from their schedules alone: a trip starts when a block ends and
 * the person sets off for the next, after their delay getting going (`departureDelay`, as the
 * schedule runs it; with `planned`, at the block's end instead). Someone held by an event leaves
 * later than this. `purpose` names the trip to `block` (the one they're setting off for), or null
 * to leave it out. Counted in bins of `bin` seconds from `from` to `until`.
 */
export function tripStarts(
  records: NpcRecord[],
  o: { from: number; until: number; bin: number; planned?: boolean; purpose: (rec: NpcRecord, block: ScheduleBlock, index: number) => string | null },
): TripStarts {
  const nb = Math.ceil((o.until - o.from) / o.bin);
  const bins = Array.from({ length: nb }, (_, k) => o.from + k * o.bin);
  const byPurpose = new Map<string, number[]>();
  const total = new Array<number>(nb).fill(0);
  for (const rec of records) {
    const blocks = rec.schedule?.blocks;
    if (!blocks) continue;
    for (let k = 1; k < blocks.length; k++) {
      const t = blocks[k - 1]!.end + (o.planned ? 0 : departureDelay(rec, k));
      if (t < o.from || t >= o.until) continue;
      const p = o.purpose(rec, blocks[k]!, k);
      if (p === null) continue;
      const b = Math.floor((t - o.from) / o.bin);
      let row = byPurpose.get(p);
      if (!row) byPurpose.set(p, (row = new Array<number>(nb).fill(0)));
      row[b]!++;
      total[b]!++;
    }
  }
  return { bins, byPurpose, total };
}
