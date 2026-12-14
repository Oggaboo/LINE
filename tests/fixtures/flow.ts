/**
 * Test fixture: two 20 x 20 m rooms joined by a 2 m wide, 16 m long corridor, and a helper that
 * packs people into the rooms, sends them through, and measures the specific flow.
 */
import { SIM_DT } from '../../src/sim/protocol';
import { Simulation } from '../../src/sim/simulation';
import { MapBuilder } from '../../src/world/builder';
import type { MapDef } from '../../src/world/map';
import { loadMap, registerMap } from '../../src/world/maps';

export const WIDTH = 2;

/** Two 20 x 20 m rooms joined by a corridor WIDTH wide and 16 m long (x from -8 to 8). */
export function flowMap(): MapDef {
  const b = new MapBuilder();
  b.ground(40);
  const wall = (x0: number, z0: number, x1: number, z1: number) => b.box([x0, 0, z0], [x1, 2.5, z1], 'wall');
  // Corridor walls.
  wall(-8, -WIDTH / 2 - 0.2, 8, -WIDTH / 2);
  wall(-8, WIDTH / 2, 8, WIDTH / 2 + 0.2);
  // Room walls (closing everything else off at x = +-8).
  wall(-8.2, -10, -8, -WIDTH / 2);
  wall(-8.2, WIDTH / 2, -8, 10);
  wall(8, -10, 8.2, -WIDTH / 2);
  wall(8, WIDTH / 2, 8.2, 10);
  wall(-28, -10.2, 28, -10);
  wall(-28, 10, 28, 10.2);
  wall(-28.2, -10, -28, 10);
  wall(28, -10, 28.2, 10);
  b.point('left', -18, 0, 0);
  b.point('right', 18, 0, 0);
  return b.build({ id: 'flow-test', name: 'Flow test', description: 'corridor', spawn: { position: { x: -18, y: 0, z: 0 }, yaw: 0 } });
}

let registered = false;
export function registerFlowMap(): void {
  if (registered) return;
  registered = true;
  registerMap('flow-test', flowMap);
}

/** Packs `n` people into the room(s) and sends them through; flow between the 10th and 90th percentile of crossings. */
export async function measureFlow(mode: 'one-way' | 'two-way', n: number, seconds = 240) {
  registerFlowMap();
  const sim = await Simulation.create(loadMap('flow-test'), 7, { npcs: 0, crowd: 'crowdline' });
  const b = sim.backend;
  const rng = (k: number) => ((Math.imul(k + 1, 2654435761) >>> 0) % 10000) / 10000;
  // Pack people into the room(s) in a grid, each heading for the far room.
  for (let i = 0; i < n; i++) {
    const right = mode === 'two-way' && i % 2 === 1;
    const col = Math.floor(i / 2 / 18);
    const row = Math.floor(i / 2) % 18;
    const x = right ? 26 - col * 0.7 - rng(i) * 0.2 : -26 + col * 0.7 + rng(i) * 0.2;
    const z = -8.5 + row * 0.95 + (i % 2 === 0 || mode === 'two-way' ? 0 : 0.47);
    b.add({ x, y: 0, z }, 1.34);
  }
  for (let i = 0; i < n; i++) {
    const right = mode === 'two-way' && i % 2 === 1;
    b.setGoal(i, { x: right ? -24 : 24, y: 0, z: ((i % 9) - 4) * 2 });
  }
  const p = new Float64Array(3);
  const crossed = new Uint8Array(n);
  const times: number[] = [];
  for (let tick = 0; tick < seconds * 30; tick++) {
    sim.step(SIM_DT);
    for (let i = 0; i < n; i++) {
      if (crossed[i]) continue;
      b.position(i, p);
      const right = mode === 'two-way' && i % 2 === 1;
      if (right ? p[0]! < 0 : p[0]! > 0) {
        crossed[i] = 1;
        times.push(tick * SIM_DT);
      }
    }
    if (times.length === n) break;
  }
  sim.dispose();
  times.sort((a, c) => a - c);
  // Steady-state flow: between the 10th and 90th percentile of crossings.
  const a = Math.floor(times.length * 0.1);
  const c = Math.floor(times.length * 0.9);
  const flow = (c - a) / Math.max(1e-6, times[c]! - times[a]!);
  return { mode, n, crossed: times.length, flowPerSecond: +flow.toFixed(2), specificFlow: +(flow / WIDTH).toFixed(2) };
}

