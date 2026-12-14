/**
 * The fundamental diagram: walking speed against crowd density in one-way flow, compared with
 * Weidmann's (1993) curve for pedestrians, v = 1.34 (1 - exp(-1.913 (1/rho - 1/5.4))) m/s:
 * about 1.06 m/s at 1 person/m2, 0.61 at 2, 0.33 at 3, 0.16 at 4, 0.04 at 5.
 *
 * A 4 m wide, 120 m long corridor is packed with people at a given density over its first
 * 100 m, all heading for the far end. Speed and density are measured in a 10 m window in the
 * middle of the column, after the start-up and before the thinning from the front reaches it.
 *
 *   npm run bench -- bench/fundamental.bench.ts     (PARAMS=... overrides as in crowd.bench.ts)
 */
import { it } from 'vitest';
import { CROWD_PARAMS } from '../src/crowd/crowdline';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { MapBuilder } from '../src/world/builder';
import { loadMap, registerMap } from '../src/world/maps';

for (const kv of (process.env.PARAMS ?? '').split(',').filter(Boolean)) {
  const [k, v] = kv.split('=') as [string, string];
  if (!(k in CROWD_PARAMS)) throw new Error(`Unknown crowd parameter "${k}"`);
  (CROWD_PARAMS as Record<string, number>)[k] = Number(v);
}

const W = 4;
const L = 120;
registerMap('fd-corridor', () => {
  const b = new MapBuilder();
  // Walkable floor for the corridor only (the default ground is centred on the origin).
  b.box([-2, -1, -W / 2], [L + 2, 0, W / 2], 'ground');
  b.box([-2, 0, -W / 2 - 0.2], [L + 2, 2.5, -W / 2], 'wall');
  b.box([-2, 0, W / 2], [L + 2, 2.5, W / 2 + 0.2], 'wall');
  b.box([-2.2, 0, -W / 2], [-2, 2.5, W / 2], 'wall');
  b.box([L + 2, 0, -W / 2], [L + 2.2, 2.5, W / 2], 'wall');
  b.point('a', 0, 0, 0);
  b.point('b', L, 0, 0);
  return b.build({ id: 'fd-corridor', name: 'FD corridor', description: 'fundamental diagram', spawn: { position: { x: 0, y: 0, z: 0 }, yaw: 0 } });
});

const weidmann = (rho: number) => 1.34 * (1 - Math.exp(-1.913 * (1 / rho - 1 / 5.4)));

async function measure(rho: number) {
  const sim = await Simulation.create(loadMap('fd-corridor'), 3, { npcs: 0, crowd: 'crowdline' });
  const b = sim.backend;
  // Usable width: the navmesh keeps centres about 0.3 m from each wall.
  const usable = W - 0.6;
  const n = Math.round(rho * W * 100);
  // Random positions over x 0..100 across the usable width, no two closer than 0.5 m (as a
  // crowd would stand, not in neat columns).
  let seed = 1;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  const pts: number[] = [];
  const cell = new Map<string, number[]>();
  const key = (x: number, z: number) => `${Math.floor(x)}:${Math.floor(z)}`;
  for (let tries = 0; pts.length / 2 < n && tries < n * 200; tries++) {
    const x = rnd() * 100;
    const z = -usable / 2 + rnd() * usable;
    let ok = true;
    for (let dx = -1; dx <= 1 && ok; dx++)
      for (let dz = -1; dz <= 1 && ok; dz++)
        for (const k of cell.get(key(x + dx, z + dz)) ?? []) if (Math.hypot(pts[k * 2]! - x, pts[k * 2 + 1]! - z) < 0.5) ok = false;
    if (!ok) continue;
    const k = pts.length / 2;
    pts.push(x, z);
    const ck = key(x, z);
    cell.set(ck, [...(cell.get(ck) ?? []), k]);
  }
  // Random placement can't pack beyond about 2.6/m2: denser crowds start from a jittered grid.
  if (rho > 2.4) {
    pts.length = 0;
    const cols = Math.max(1, Math.round(Math.sqrt((n * usable) / 100)));
    const rows = Math.ceil(n / cols);
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      pts.push(100 - (r + 0.5) * (100 / rows) + (rnd() - 0.5) * 0.1, -usable / 2 + (c + 0.5) * (usable / cols) + (rnd() - 0.5) * 0.1);
    }
  }
  const placed = pts.length / 2;
  for (let i = 0; i < placed; i++) b.add({ x: pts[i * 2]!, y: 0, z: pts[i * 2 + 1]! }, Math.max(0.9, Math.min(1.8, 1.34 + (rnd() + rnd() + rnd() - 1.5) * 0.3)));
  for (let i = 0; i < placed; i++) b.setGoal(i, { x: L, y: 0, z: 0 });
  const p = new Float64Array(3);
  const prev = new Float64Array(placed);
  let speedSum = 0;
  let count = 0;
  let densSum = 0;
  let samples = 0;
  let stopped = 0;
  const WIN0 = 40;
  const WIN1 = 50;
  for (let k = 0; k < 30 * 16; k++) {
    sim.step(SIM_DT);
    if (k % 15 !== 0) continue; // every 0.5 s
    const t = k * SIM_DT;
    let inWin = 0;
    for (let i = 0; i < placed; i++) {
      b.position(i, p);
      const v = (p[0]! - prev[i]!) / 0.5;
      prev[i] = p[0]!;
      if (t < 6 || p[0]! < WIN0 || p[0]! > WIN1) continue;
      inWin++;
      speedSum += v;
      count++;
      if (v < 0.05) stopped++;
    }
    if (t >= 6) {
      densSum += inWin / ((WIN1 - WIN0) * W);
      samples++;
    }
  }
  sim.dispose();
  const meanRho = densSum / samples;
  return { target: rho, measuredRho: +meanRho.toFixed(2), speed: +(speedSum / count).toFixed(2), weidmann: +weidmann(meanRho).toFixed(2), stoppedShare: +(stopped / count).toFixed(2) };
}

it('fundamental diagram against Weidmann', async () => {
  const rows = [];
  for (const rho of [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]) rows.push(await measure(rho));
  console.table(rows);
}, 900_000);
