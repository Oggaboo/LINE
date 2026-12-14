/**
 * Stair flow under overload: on the stairwell map, how many people complete a change of floor per
 * minute as the population grows, how many are on the stairs, how fast they move there, and how
 * many are stuck (on the stairs, moved under 0.5 m in 10 s). A healthy jam keeps flowing at the
 * stair's capacity; gridlock drops flow towards zero.
 *
 *   COUNTS=1000,2000,3000,5000 SECONDS=120 npm run bench -- bench/stairs.bench.ts
 *   PARAMS=passBias=1 ... (crowd parameter overrides, as in crowd.bench.ts)
 */
import { it } from 'vitest';
import { CROWD_PARAMS } from '../src/crowd/crowdline';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';
import { BUILDING } from '../src/world/map';
import { STAIRWELL } from '../src/world/maps/stairwell';

const COUNTS = (process.env.COUNTS ?? '1000,2000,3000,5000').split(',').map(Number);
const SECONDS = Number(process.env.SECONDS ?? 120);
const WARMUP = Number(process.env.WARMUP ?? 30);
for (const kv of (process.env.PARAMS ?? '').split(',').filter(Boolean)) {
  const [k, v] = kv.split('=') as [string, string];
  if (!(k in CROWD_PARAMS)) throw new Error(`Unknown crowd parameter "${k}"`);
  (CROWD_PARAMS as Record<string, number>)[k] = Number(v);
}

const H = BUILDING.floorHeight;
/** Floor index if standing on a floor level inside the block, -1 on a stair, NaN outside. */
function where(x: number, y: number, z: number): number {
  if (x < STAIRWELL.xMin || x > STAIRWELL.xMax || z < STAIRWELL.zMin || z > STAIRWELL.zMax) return NaN;
  const f = Math.round(y / H);
  return Math.abs(y - f * H) < 0.25 ? f : -1;
}

it('stair flow under overload', async () => {
  const rows: Array<Record<string, number>> = [];
  for (const npcs of COUNTS) {
    const sim = await Simulation.create(loadMap('stairwell'), 1234, { npcs, crowd: 'crowdline' });
    for (let i = 0; i < WARMUP * 30; i++) sim.step(SIM_DT);
    const n = sim.agentCount;
    const floor = new Float64Array(n).fill(NaN);
    const anchor = new Float64Array(n * 3);
    const anchorT = new Float64Array(n);
    const p = new Float64Array(3);
    let changes = 0;
    let stairSamples = 0;
    let stairSpeed = 0;
    let stuckSamples = 0;
    let samples = 0;
    let ms = 0;
    for (let tick = 0; tick < SECONDS * 30; tick++) {
      const t0 = performance.now();
      sim.step(SIM_DT);
      ms += performance.now() - t0;
      if (tick % 15 !== 0) continue; // 2 Hz sampling
      samples++;
      const snap = sim.writeSnapshot();
      for (let i = 0; i < n; i++) {
        sim.backend.position(i, p);
        const w = where(p[0]!, p[1]!, p[2]!);
        if (w >= 0) {
          if (!Number.isNaN(floor[i]!) && floor[i] !== w) changes++;
          floor[i] = w;
        }
        if (w === -1) {
          stairSamples++;
          stairSpeed += Math.hypot(snap[i * 10 + 3]!, snap[i * 10 + 4]!);
          const t = tick * SIM_DT;
          const moved = Math.hypot(p[0]! - anchor[i * 3]!, p[1]! - anchor[i * 3 + 1]!, p[2]! - anchor[i * 3 + 2]!);
          if (moved > 0.5) {
            anchor.set([p[0]!, p[1]!, p[2]!], i * 3);
            anchorT[i] = t;
          } else if (t - anchorT[i]! > 10) stuckSamples++;
        } else {
          anchor.set([p[0]!, p[1]!, p[2]!], i * 3);
          anchorT[i] = tick * SIM_DT;
        }
      }
      sim.recycle(snap);
    }
    const row = {
      npcs,
      floorChangesPerMin: +((changes / SECONDS) * 60).toFixed(1),
      onStairsAvg: +(stairSamples / samples).toFixed(1),
      stairSpeed: +(stairSpeed / Math.max(1, stairSamples)).toFixed(2),
      stuckOnStairsAvg: +(stuckSamples / samples).toFixed(1),
      tickMs: +(ms / (SECONDS * 30)).toFixed(2),
    };
    rows.push(row);
    console.log(JSON.stringify(row));
    sim.dispose();
  }
  console.table(rows);
}, 3_600_000);
