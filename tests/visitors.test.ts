/**
 * Visitors by kind, area and hour (src/population/visitors.ts): arrivals follow the table's
 * rate through the day, plans take them where the table says at the time it says, and trip starts
 * counted from the schedules match.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { compilePlan } from '../src/population/plans';
import type { NpcRecord } from '../src/population/records';
import { rateAt, tripStarts, visitorPlans, type VisitorDef } from '../src/population/visitors';
import { appearanceFor } from '../src/population/appearance';

const H = 3600;
const travel = (a: string, b: string) => (a === b ? 0 : 120);
const ctx = (seed = 1) => ({ start: 7 * H, until: 11 * H, travel, depart: 25, rng: new Rng(seed) });

describe('visitors', () => {
  it('rates between points, and none outside them', () => {
    const p: Array<[number, number]> = [[7 * H, 0], [8 * H, 60], [9 * H, 60], [10 * H, 0]];
    expect(rateAt(p, 6 * H)).toBe(0);
    expect(rateAt(p, 7.5 * H)).toBeCloseTo(30);
    expect(rateAt(p, 8.5 * H)).toBe(60);
    expect(rateAt(p, 10.5 * H)).toBe(0);
  });

  it('arrive at the table\'s rate through the day, where it says, and on time', () => {
    const table: VisitorDef[] = [
      { kind: 'courier', perHour: [[7 * H, 0], [8 * H, 120], [9 * H, 120], [10 * H, 0]], from: ['west', 'east'], to: ['shop-a', 'shop-b'], stay: [60, 180], label: 'delivering', purpose: 'work' },
      { kind: 'tourist', perHour: [[9 * H, 40], [11 * H, 40]], from: ['west', 'east'], label: 'sightseeing', purpose: 'leisure' },
    ];
    const vs = visitorPlans(table, ctx());
    const couriers = vs.filter((v) => v.kind === 'courier');
    const tourists = vs.filter((v) => v.kind === 'tourist');
    // Expected: 60 + 120 + 60 couriers (the area under the rate), 80 tourists; Poisson, so within about 3 sd.
    expect(Math.abs(couriers.length - 240)).toBeLessThan(3 * Math.sqrt(240));
    expect(Math.abs(tourists.length - 80)).toBeLessThan(3 * Math.sqrt(80));
    for (const v of couriers) expect(v.at).toBeGreaterThanOrEqual(7 * H);
    for (const v of tourists) expect(v.at).toBeGreaterThanOrEqual(9 * H);
    // The ramp: few in the first half hour, about as many each half hour in the flat.
    const inHalf = (a: number) => couriers.filter((v) => v.at >= a && v.at < a + H / 2).length;
    expect(inHalf(7 * H)).toBeLessThan(inHalf(8 * H) / 2);
    // Couriers go to a shop, stay, and leave; tourists go through, out the other side.
    for (const v of couriers) {
      expect(v.plan.steps.length).toBe(3);
      expect(['shop-a', 'shop-b']).toContain(v.plan.steps[1]!.activity.place);
    }
    for (const v of tourists) {
      expect(v.plan.steps.length).toBe(2);
      expect(v.plan.steps[1]!.activity.place).not.toBe(v.plan.steps[0]!.activity.place);
    }
    // Compiled, each sets off when they come in.
    const rng = new Rng(2);
    for (const v of vs.slice(0, 50)) {
      const s = compilePlan(v.plan, { start: 7 * H, travel, depart: 25, rng });
      expect(Math.abs(s.blocks[0]!.end - v.at)).toBeLessThan(1);
    }
    // The same seed, the same visitors.
    expect(visitorPlans(table, ctx())).toEqual(vs);
  });

  it('counts trip starts by purpose and hour from the schedules', () => {
    const table: VisitorDef[] = [
      { kind: 'courier', perHour: [[7 * H, 100], [11 * H, 100]], from: ['west', 'east'], to: ['shop-a'], stay: [60, 60], purpose: 'work' },
      { kind: 'tourist', perHour: [[9 * H, 50], [11 * H, 50]], from: ['west', 'east'], purpose: 'leisure' },
    ];
    const vs = visitorPlans(table, ctx(3));
    const rng = new Rng(4);
    const records: NpcRecord[] = vs.map((v, id) => ({ id, name: '', role: v.purpose, appearance: appearanceFor(id), speed: 1.4, departure: [0, 0], plan: v.plan, schedule: compilePlan(v.plan, { start: 7 * H, travel, depart: 25, rng }) }));
    // Each visitor's trip in counts by its purpose; couriers' trips out are left out.
    const t = tripStarts(records, { from: 7 * H, until: 11 * H, bin: H, purpose: (rec, _b, k) => (k === 1 ? rec.role : null) });
    const work = t.byPurpose.get('work')!;
    const leisure = t.byPurpose.get('leisure')!;
    expect(work.reduce((a, b) => a + b, 0)).toBe(vs.filter((v) => v.kind === 'courier').length);
    expect(leisure[0]! + leisure[1]!).toBe(0);
    expect(leisure.reduce((a, b) => a + b, 0)).toBe(vs.filter((v) => v.kind === 'tourist').length);
    for (let b = 0; b < 4; b++) expect(t.total[b]).toBe(work[b]! + leisure[b]!);
  });
});
