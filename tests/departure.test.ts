/**
 * Departure-time choice (src/population/departure.ts): what a trip costs; people learning from
 * their own mornings at a single bottleneck settle where theory says (Vickrey 1969; Arnott, de
 * Palma and Lindsey 1990) and stay there; the same seed gives the same mornings.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { bottleneckEquilibrium, DEPARTURE_PARAMS, Departures, pointQueue, settleDays, tripCost } from '../src/population/departure';

const N = 3000;
/** 30 people a minute through the bottleneck. */
const CAP = 0.5;
/** 10 minutes on the way with nobody about. */
const FF = 600;
const DUE = 9 * 3600;

/** Play `days` mornings at the bottleneck; a row per day from `from` on. */
function play(seed: number, days: number, from: number) {
  const rng = new Rng(seed);
  const d = new Departures(N);
  const dep = new Float64Array(N);
  const rows: { cost: number; late: number; early: number[]; lates: number[]; dep: Float64Array }[] = [];
  for (let day = 0; day < days; day++) {
    for (let i = 0; i < N; i++) dep[i] = d.choose(i, DUE - FF, rng);
    const q = pointQueue(dep, CAP, FF);
    let cost = 0;
    const early: number[] = [];
    const lates: number[] = [];
    for (let i = 0; i < N; i++) {
      // Besides the free-flow time, which nobody can do anything about (as in the closed form).
      cost += d.report(i, q.travel[i]!, DUE) - FF / 60;
      (dep[i]! + q.travel[i]! > DUE ? lates : early).push(dep[i]!);
    }
    if (day >= from) rows.push({ cost: cost / N, late: lates.length / N, early, lates, dep: Float64Array.from(dep) });
  }
  return rows;
}

const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
const pct = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.floor(q * (a.length - 1))]!;
/** Departures a second over the middle 90% of a group. */
const rate = (a: number[]) => (0.9 * a.length) / (pct(a, 0.95) - pct(a, 0.05));

describe('departure-time choice', () => {
  it('what a trip costs: time on the way, early and (worst) late', () => {
    // 20 min on the way, there 10 min early: 20 + 0.61 × 10.
    expect(tripCost(8 * 3600 + 1800, 1200, DUE)).toBeCloseTo(26.1, 6);
    // 20 min on the way, 10 min late: 20 + 2.4 × 10.
    expect(tripCost(8 * 3600 + 3000, 1200, DUE)).toBeCloseTo(44, 6);
    // With a cost for being late at all: on time costs nothing extra; a minute late, all of it.
    const p = { ...DEPARTURE_PARAMS, lateAtAll: 5 };
    expect(tripCost(8 * 3600 + 2400, 1200, DUE, p)).toBeCloseTo(20, 6);
    expect(tripCost(8 * 3600 + 2460, 1200, DUE, p)).toBeCloseTo(20 + 2.4 + 5, 6);
  });

  it('a point queue lets people through at its capacity, in the order they reach it', () => {
    const q = pointQueue([0, 0, 0, 100], 0.5, 60);
    expect([...q.travel]).toEqual([60, 62, 64, 60]);
    // Leaving at 1 s: behind the three who reached the queue first.
    expect(q.at(1)).toBe(65);
  });

  it('the settled morning at a bottleneck, in closed form', () => {
    const eq = bottleneckEquilibrium(N, CAP);
    // β γ / (β + γ) × N / s, at β 0.61 and γ 2.4: 0.486 × 100 min.
    expect(eq.cost).toBeCloseTo(48.64, 1);
    expect(eq.lateShare).toBeCloseTo(0.61 / 3.01, 6);
    expect(eq.peak).toBe(6000);
    expect(eq.earlyRate).toBeCloseTo(0.5 / 0.39, 6);
    expect(eq.lateRate).toBeCloseTo(0.5 / 3.4, 6);
  });

  it('leaving as planned until there is a morning to go on; then the remembered times, cheapest most', () => {
    const rng = new Rng(3);
    const d = new Departures(1, { explore: 0, noise: 0.01 });
    expect(d.choose(0, 8 * 3600, rng)).toBe(8 * 3600);
    d.report(0, 1200, DUE);
    expect(d.remembered(0)).toEqual([{ time: 8 * 3600, cost: tripCost(8 * 3600, 1200, DUE) }]);
    // Trying new times near the best each day (explore 1): up to four remembered.
    const e = new Departures(1, { explore: 1, noise: 0.01 });
    e.choose(0, 8 * 3600, rng);
    e.report(0, 1200, DUE);
    for (let k = 0; k < 5; k++) {
      const best = e.remembered(0)[0]!.time;
      expect(Math.abs(e.choose(0, 0, rng) - best)).toBeLessThanOrEqual(e.p.spread);
      e.report(0, 1200, DUE);
    }
    expect(e.remembered(0)).toHaveLength(4);
    // No more trying: the cheapest remembered (with so little noise).
    e.p.explore = 0;
    expect(e.choose(0, 0, rng)).toBe(e.remembered(0)[0]!.time);
  });

  it('people learning from their own mornings settle at the bottleneck where theory says, and stay', () => {
    const eq = bottleneckEquilibrium(N, CAP);
    const first = play(1, 1, 0)[0]!;
    // Everyone leaving for 9:00 as if the road were empty: a queue 100 min long, nearly all late.
    expect(first.late).toBeGreaterThan(0.95);
    expect(first.cost).toBeGreaterThan(3 * eq.cost);
    const days = play(1, 150, 100);
    // Settled (days 100 to 149): the cost each, the share late and the departure rates near the
    // closed form. A little under it: people's own noise keeps the queue a little shorter.
    const costs = days.map((d) => d.cost);
    expect(mean(costs) / eq.cost).toBeGreaterThan(0.88);
    expect(mean(costs) / eq.cost).toBeLessThan(1.05);
    expect(Math.abs(mean(days.map((d) => d.late)) - eq.lateShare)).toBeLessThan(0.03);
    expect(mean(days.map((d) => rate(d.early))) / eq.earlyRate).toBeGreaterThan(0.85);
    expect(mean(days.map((d) => rate(d.early))) / eq.earlyRate).toBeLessThan(1.1);
    expect(mean(days.map((d) => rate(d.lates))) / eq.lateRate).toBeGreaterThan(0.9);
    expect(mean(days.map((d) => rate(d.lates))) / eq.lateRate).toBeLessThan(1.15);
    // Steady: no day far from the rest (learning from a picture everyone shares swings by a
    // third from day to day here; see the docs).
    expect(Math.max(...costs) - Math.min(...costs)).toBeLessThan(0.15 * eq.cost);
  });

  it('the same seed gives the same mornings', () => {
    const a = play(7, 20, 19)[0]!;
    const b = play(7, 20, 19)[0]!;
    expect([...a.dep]).toEqual([...b.dep]);
  });

  it('someone whose trip varies learns a margin over cheap days, and on the day that counts leaves near the best time there is', () => {
    // 500 people, each a 9 to 11 min walk with up to 2 min more at a crossing (uniform), due at 9:00.
    const N = 500;
    const base = (i: number) => 540 + (i % 10) * 12;
    const WAIT = 120;
    /** Expected cost (min) and chance of being late leaving at d, over the trip's spread. */
    const expected = (i: number, d: number, p: typeof DEPARTURE_PARAMS) => {
      let c = 0;
      let l = 0;
      const K = 60;
      for (let k = 0; k < K; k++) {
        const t = base(i) + ((k + 0.5) / K) * WAIT;
        c += tripCost(d, t, DUE, p) / K;
        if (d + t > DUE) l += 1 / K;
      }
      return { c, l };
    };
    for (const lateAtAll of [0, 5]) {
      const p = { ...DEPARTURE_PARAMS, lateAtAll };
      // The best anyone could do, leaving at one time every day (scanned every 2 s).
      let optCost = 0;
      let optLate = 0;
      for (let i = 0; i < N; i++) {
        let best = { c: Infinity, l: 0 };
        for (let d = DUE - base(i) - WAIT - 600; d <= DUE - base(i) + 300; d += 2) {
          const e = expected(i, d, p);
          if (e.c < best.c) best = e;
        }
        optCost += best.c / N;
        optLate += best.l / N;
      }
      const dep = new Departures(N, p);
      const days = settleDays(dep, 150, { first: (i) => DUE - base(i) - 25, due: () => DUE, trip: (i, _leave, rng) => base(i) + rng.next() * WAIT }, new Rng(1));
      expect(days.length).toBe(150);
      // The first morning, leaving on the walk's bare time, most are late; they learn a margin.
      // (The learning days themselves can cost more than that first one: trying times up to
      // 20 min away costs more than a trip that varies by 2 min. What counts is the day after.)
      expect(days[0]!.late).toBeGreaterThan(0.6);
      expect(days[149]!.late).toBeLessThan(0.4);
      // On the day that counts, each at their cheapest remembered time.
      let cost = 0;
      let late = 0;
      for (let i = 0; i < N; i++) {
        const e = expected(i, dep.best(i), p);
        cost += e.c / N;
        late += e.l / N;
      }
      expect(cost / optCost).toBeLessThan(lateAtAll ? 1.08 : 1.06);
      expect(cost / optCost).toBeGreaterThanOrEqual(1);
      if (lateAtAll === 0) {
        // Without a cost for being late at all, the best is late β / (β + γ) of the time (0.20).
        expect(optLate).toBeCloseTo(0.61 / (0.61 + 2.4), 1);
        expect(Math.abs(late - optLate)).toBeLessThan(0.06);
      } else {
        // With one, a margin is worth leaving: hardly ever late.
        expect(optLate).toBeLessThan(0.01);
        expect(late).toBeLessThan(0.06);
      }
    }
  });
});
