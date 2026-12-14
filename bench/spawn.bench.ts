/**
 * What happens when NPCs are added: how long the spawn takes, how tick times behave while
 * the new NPCs plan their first routes, and how long until everyone is moving.
 */
import { it } from 'vitest';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';

const MAP = process.env.MAP ?? 'city';
const STEPS = (process.env.STEPS ?? '1000,5000,10000,20000,30000,50000,80000,100000').split(',').map(Number);

it('spawn transition', async () => {
  const sim = await Simulation.create(loadMap(MAP), 5, { npcs: 0, crowd: 'crowdline' });
  sim.player = { x: 0, y: 24, z: 70 };
  for (const n of STEPS) {
    const t0 = performance.now();
    sim.setPopulation(n, true);
    const spawnMs = performance.now() - t0;
    const ticks: number[] = [];
    let settledAt = -1;
    for (let k = 0; k < 30 * 8; k++) {
      const a = performance.now();
      sim.step(SIM_DT);
      ticks.push(performance.now() - a);
      if (settledAt < 0 && sim.agentCount === n && sim.lastStats.queued <= Math.max(50, n * 0.01)) settledAt = k;
    }
    const first = ticks.slice(0, Math.max(1, settledAt));
    const after = ticks.slice(Math.max(1, settledAt));
    const avg = (x: number[]) => x.reduce((s, v) => s + v, 0) / Math.max(1, x.length);
    console.log(JSON.stringify({
      npcs: n,
      spawnMs: +spawnMs.toFixed(1),
      ticksUntilAllRouted: settledAt,
      secondsUntilAllRouted: +(settledAt / 30).toFixed(2),
      tickAvgWhileRouting: +avg(first).toFixed(2),
      tickMaxWhileRouting: +Math.max(...first).toFixed(2),
      tickAvgAfter: +avg(after).toFixed(2),
    }));
  }
  sim.dispose();
});
