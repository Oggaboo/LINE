/**
 * Horns (src/traffic/traffic.ts): drivers honk at the car in front standing still with nothing
 * stopping it, as in Doob and Gross's (1968) stalled car at a green light: within 15 s, 19% (a
 * new luxury car) to 47% (an old car) of the drivers behind honked twice.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { LaneGraph } from '../src/traffic/lanes';
import { TRAFFIC, TrafficSystem } from '../src/traffic/traffic';

const DT = 1 / 30;

/** One trial: a car stalled at s = 100 on a straight lane, another standing behind it; honks by the one behind in 15 s. */
function trial(seed: number): number {
  const g = LaneGraph.paths([{ id: 'a', points: [[0, 0], [300, 0]], limit: 13.4 }]);
  const ts = new TrafficSystem(g, new Rng(seed));
  const front = ts.add([0], 100, 0);
  ts.stall(front, 30);
  const behind = ts.add([0], 100 - 4.4 - 2.2, 0);
  const id = ts.state(behind).id;
  let honks = 0;
  for (let t = 0; t < 15; t += DT) {
    ts.step(DT, t, null);
    honks += ts.horns.filter((h) => h.vehicle === id).length;
  }
  return honks;
}

describe('horns', () => {
  it('behind a car stalled in front for no reason, 19 to 47% of drivers honk twice within 15 s (Doob and Gross 1968)', () => {
    const N = 400;
    let once = 0;
    let twice = 0;
    for (let k = 0; k < N; k++) {
      const h = trial(1000 + k);
      if (h >= 1) once++;
      if (h >= 2) twice++;
    }
    console.log(`within 15 s: ${((100 * once) / N).toFixed(0)}% honked, ${((100 * twice) / N).toFixed(0)}% twice (never: ${TRAFFIC.hornNever})`);
    expect(twice / N).toBeGreaterThan(0.19);
    expect(twice / N).toBeLessThan(0.47);
    expect(once / N).toBeGreaterThan(twice / N);
  });

  it('nobody honks at a queue standing at a red light, or at someone giving way', () => {
    const g = LaneGraph.paths([{ id: 'a', points: [[0, 0], [300, 0]], limit: 13.4 }]);
    const ts = new TrafficSystem(g, new Rng(3));
    // A person standing in the lane at x = 120: the first car stops for them, the rest queue.
    const walkers = { forEachNear: (x: number, _y: number, z: number, r: number, fn: (px: number, py: number, pz: number, vx: number, vz: number) => void) => {
      if (Math.hypot(x - 120, z) < r) fn(120, 0, 0, 0, 0);
    } };
    for (let k = 0; k < 6; k++) ts.add([0], 80 - k * 9, 8);
    for (let t = 0; t < 60; t += DT) ts.step(DT, t, walkers);
    expect(ts.stats().horns.stalled).toBe(0);
  });
});
