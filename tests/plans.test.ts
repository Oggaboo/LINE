/**
 * Plans (src/population/plans.ts) and settings (src/social/settings.ts): a day compiled into a
 * schedule that leaves in time for appointments, skips what won't happen today, stays in order,
 * and is the same for the same seed; settings with neutral defaults.
 */
import { describe, expect, it } from 'vitest';
import { hm } from '../src/population/clock';
import { Rng } from '../src/core/rng';
import { compilePlan, straightTravel, type PlanDef } from '../src/population/plans';
import { defineSetting, normsOf, SETTINGS, settingIdOf } from '../src/social/settings';
import { MapBuilder } from '../src/world/builder';

const plan: PlanDef = {
  steps: [
    { activity: { place: 'home', mode: 'wander' }, label: 'at home' },
    { activity: { place: 'cafe', mode: 'stand' }, chance: 0.5, stay: [120, 300], label: 'coffee' },
    { activity: { place: 'work', mode: 'seat' }, at: hm(9, 0), flex: 300, label: 'work' },
  ],
  until: hm(12, 0),
};
const walk = (a: string, b: string) => (a === b ? 0 : a === 'home' && b === 'work' ? 600 : 240);

describe('plans', () => {
  it('leave in time for an appointment, with the give drawn per person; skip what won\'t happen today', () => {
    const arrivals: number[] = [];
    let coffee = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const s = compilePlan(plan, { start: hm(7, 0), travel: walk, depart: 20, rng: new Rng(seed) });
      const b = s.blocks;
      // In order, no overlaps, ending at the plan's end.
      for (let k = 1; k < b.length; k++) expect(b[k]!.start).toBeGreaterThanOrEqual(b[k - 1]!.end);
      expect(b[b.length - 1]!.end).toBe(hm(12, 0));
      const work = b.find((x) => x.label === 'work')!;
      const before = b[b.indexOf(work) - 1]!;
      // Left home (or the café) the walk and the usual delay before being due.
      expect(work.start - before.end).toBeCloseTo(walk(before.activity.place, 'work') + 20, 5);
      arrivals.push(work.start);
      if (b.some((x) => x.label === 'coffee')) coffee++;
      // Home until it's time to go (for coffee first, if stopping), not out of the door at 7:00.
      expect(b[0]!.end).toBeGreaterThan(hm(8, 20));
      const cafe = b.find((x) => x.label === 'coffee');
      if (cafe) expect(cafe.end - cafe.start).toBeGreaterThanOrEqual(120);
    }
    const mean = arrivals.reduce((a, b) => a + b, 0) / arrivals.length;
    const sd = Math.sqrt(arrivals.reduce((a, b) => a + (b - mean) ** 2, 0) / arrivals.length);
    expect(Math.abs(mean - hm(9, 0))).toBeLessThan(40); // around 9:00...
    expect(sd).toBeGreaterThan(200); // ...give or take five minutes
    expect(sd).toBeLessThan(330);
    for (const a of arrivals) expect(Math.abs(a - hm(9, 0))).toBeLessThanOrEqual(600); // never more than twice the give
    expect(coffee).toBeGreaterThan(160); // about half stop for coffee
    expect(coffee).toBeLessThan(240);
    // The same seed, the same day.
    const a = compilePlan(plan, { start: hm(7, 0), travel: walk, depart: 20, rng: new Rng(7) });
    const b = compilePlan(plan, { start: hm(7, 0), travel: walk, depart: 20, rng: new Rng(7) });
    expect(a).toEqual(b);
  });

  it('leaving when they have learnt to: forwards from there, early or late; on set departures, the next one', () => {
    const ctx = () => ({ start: hm(7, 0), travel: walk, depart: 20, rng: new Rng(1) });
    const home = { activity: { place: 'home', mode: 'wander' as const }, label: 'at home' };
    const work = { activity: { place: 'work', mode: 'seat' as const }, at: hm(9, 0), label: 'work' };
    // Leaving at 8:30, a 10-minute walk: there early; work still starts at 9:00.
    const early = compilePlan({ steps: [{ ...home, leaveAt: hm(8, 30) }, work], until: hm(12, 0) }, ctx()).blocks;
    expect(early[0]!.end).toBe(hm(8, 30));
    expect(early[1]!.start).toBe(hm(9, 0));
    // Leaving at 8:55: late, not moved earlier to make it.
    const late = compilePlan({ steps: [{ ...home, leaveAt: hm(8, 55) }, work], until: hm(12, 0) }, ctx()).blocks;
    expect(late[0]!.end).toBe(hm(8, 55));
    // Coffee on the way: after leaving, for as long as it takes.
    const cafe = { activity: { place: 'cafe', mode: 'stand' as const }, stay: [120, 120] as [number, number], label: 'coffee' };
    const via = compilePlan({ steps: [{ ...home, leaveAt: hm(8, 30) }, cafe, work], until: hm(12, 0) }, ctx()).blocks;
    expect(via[1]!.start).toBe(hm(8, 30) + 20 + 240);
    expect(via[1]!.end).toBe(hm(8, 30) + 20 + 240 + 120);
    // Off a train that comes every 150 s from 7:30: the first at or after 8:31.
    const train = { activity: { place: 'home', mode: 'wander' as const }, departs: { first: hm(7, 30), every: 150 }, leaveAt: hm(8, 31) };
    expect(compilePlan({ steps: [train, work], until: hm(12, 0) }, ctx()).blocks[0]!.end).toBe(hm(8, 32, 30));
  });

  it('walking time between places from the map', () => {
    const m = new MapBuilder();
    m.place({ id: 'a', name: 'A', kind: 'room', rect: [0, 0, 4, 4], y: 0 });
    m.place({ id: 'b', name: 'B', kind: 'room', rect: [100, 0, 104, 4], y: 0 });
    const t = straightTravel(m.build({ id: 'm', name: 'm', description: '', spawn: { position: { x: 0, y: 0, z: 0 }, yaw: 0 } }), 1.3);
    expect(t('a', 'b')).toBeCloseTo(100 * 1.3 / 1.3, 5);
    expect(t('a', 'nowhere')).toBe(0);
  });
});

describe('settings', () => {
  it('neutral on a street; places and maps name theirs; new ones from a base', () => {
    for (const k of ['voice', 'strangers', 'gaze', 'pace'] as const) expect(SETTINGS.street![k]).toBe(1);
    expect(normsOf('lift').voice).toBeLessThan(0.5);
    expect(normsOf('nowhere')).toBe(SETTINGS.street);
    expect(settingIdOf({}, null)).toBe('street');
    expect(settingIdOf({ setting: 'leisure' }, null)).toBe('leisure');
    const place = { setting: 'service' } as never;
    expect(settingIdOf({ setting: 'leisure' }, place)).toBe('service');
    const quiet = defineSetting('library', { base: 'workplace', voice: 0.3 });
    expect(quiet.voice).toBe(0.3);
    expect(quiet.strangers).toBe(SETTINGS.workplace!.strangers);
    expect(() => defineSetting('x', { base: 'moon' })).toThrow(/Unknown base setting 'moon'/);
  });
});
