/**
 * Crowd benchmark: tick cost of each crowd backend at 0 to 5,000 NPCs on the plaza map.
 * Run with: npm run bench   (results print as a table; also written to bench/results.json)
 */
import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { CROWD_PARAMS } from '../src/crowd/crowdline';
import type { CrowdKind } from '../src/crowd/types';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';

const COUNTS = (process.env.COUNTS ?? '100,500,1000,2000,3000,5000').split(',').map(Number);
const KINDS = (process.env.KINDS ?? 'crowdline,detour').split(',') as CrowdKind[];
const MAP = process.env.MAP ?? 'plaza';
/** Crowd core parameter overrides, e.g. PARAMS=passBias=0.6,cornerOffset=0 */
const PARAMS = (process.env.PARAMS ?? '').split(',').filter(Boolean).map((kv) => kv.split('=') as [string, string]);
for (const [k, v] of PARAMS) {
  if (!(k in CROWD_PARAMS)) throw new Error(`Unknown crowd parameter "${k}"`);
  (CROWD_PARAMS as Record<string, number>)[k] = Number(v);
}
const WARMUP = 90; // ticks (3 s): let the initial path requests drain
const MEASURE = 300; // ticks (10 s)

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;

it('crowd tick cost', async () => {
  const rows: Array<Record<string, string | number>> = [];
  for (const crowd of KINDS) {
    for (const npcs of COUNTS) {
      const sim = await Simulation.create(loadMap(MAP), 1234, { npcs, crowd });
      sim.player = { x: 0, y: 0, z: -21 }; // so simulation LOD is active, as in the game
      for (let i = 0; i < WARMUP; i++) sim.step(SIM_DT);
      const times: number[] = [];
      let paths = 0;
      for (let i = 0; i < MEASURE; i++) {
        const t0 = performance.now();
        sim.step(SIM_DT);
        times.push(performance.now() - t0);
        paths += sim.lastStats.paths;
      }
      times.sort((a, b) => a - b);
      const avg = times.reduce((s, v) => s + v, 0) / times.length;
      const row = {
        crowd,
        npcs,
        avgMs: +avg.toFixed(2),
        p95Ms: +pct(times, 0.95).toFixed(2),
        maxMs: +times[times.length - 1]!.toFixed(2),
        routesPerTick: +(paths / MEASURE).toFixed(1),
        // Can a 30 Hz tick keep up on one core? Budget is 33.3 ms.
        budgetUsed: `${((avg / (SIM_DT * 1000)) * 100).toFixed(0)}%`,
      };
      rows.push(row);
      console.log(JSON.stringify(row));
      sim.dispose();
    }
  }
  console.table(rows);
  writeFileSync('bench/results.json', JSON.stringify({ map: MAP, date: new Date().toISOString(), rows }, null, 2));
});
