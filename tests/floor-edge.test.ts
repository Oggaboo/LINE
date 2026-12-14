/**
 * The edge of the floor: on a storey where both flights of a switchback stair meet the floor side
 * by side, people walking past the mouth of the flight going down, to reach the one going up,
 * don't step onto it (keeping to their side, sidestepping or pushed by the crowd).
 */
import { describe, expect, it } from 'vitest';
import { CROWD_PARAMS } from '../src/crowd/crowdline';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { MapBuilder, stairCore, wallWithDoors } from '../src/world/builder';
import { BUILDING } from '../src/world/map';
import { loadMap, registerMap } from '../src/world/maps';

const H = BUILDING.floorHeight;
const T = BUILDING.slab;

/** Three storeys: a 3 m deep lobby (x 0..3) in front of a switchback core, entered from the north. */
registerMap('edge-landing', () => {
  const b = new MapBuilder();
  b.ground(20);
  // Lane A (z -4.5..-2.5) climbs from each floor; lane B (z -2.5..-0.5) arrives from below.
  const core = stairCore(b, { x: 3, z: -4.5, dir: '+x', floors: 3 });
  for (let f = 0; f < 3; f++) {
    const y = f * H;
    if (f > 0) b.slab([0, -4.5, 9, 4], [core.hole], y);
    const wy = f > 0 ? y - T : y;
    const wh = H - T + (f > 0 ? T : 0);
    wallWithDoors(b, 'x', -0.2, 9.2, -4.6, wy, wh);
    wallWithDoors(b, 'x', -0.2, 9.2, 4.1, wy, wh);
    wallWithDoors(b, 'z', -4.5, 4, -0.1, wy, wh);
    wallWithDoors(b, 'z', -4.5, 4, 9.1, wy, wh);
    b.point(`lobby-${f}`, 1.5, y, 2.5);
  }
  return b.build({ id: 'edge-landing', name: 'Edge landing', description: 'floor edges', spawn: { position: { x: 1.5, y: 0, z: 2.5 }, yaw: 0 } });
});

/** 24 people go up from the middle storey while 24 come up onto it from below. */
async function run(edgeReach: number) {
  const keep = CROWD_PARAMS.edgeReach;
  CROWD_PARAMS.edgeReach = edgeReach;
  try {
    const sim = await Simulation.create(loadMap('edge-landing'), 1, { npcs: 0, crowd: 'crowdline' });
    const b = sim.backend;
    const N = 24;
    for (const y of [H, 0]) for (let i = 0; i < N; i++) b.add({ x: 0.5 + (i % 4) * 0.65, y, z: 0.6 + Math.floor(i / 4) * 0.55 }, 1.2 + (i % 3) * 0.1);
    for (let i = 0; i < N; i++) b.setGoal(i, { x: 1.5, y: 2 * H, z: 3 });
    for (let i = N; i < 2 * N; i++) b.setGoal(i, { x: 1.5, y: H, z: 3 });
    const p = new Float64Array(3);
    const onDownFlight = new Set<number>();
    const arrived = new Set<number>();
    for (let t = 0; t < 120 / SIM_DT; t++) {
      sim.step(SIM_DT);
      for (let i = 0; i < N; i++) {
        b.position(i, p);
        if (p[1]! > 2 * H - 0.2) arrived.add(i);
        // On the way up, below the middle storey on lane B: on the flight going down.
        if (!arrived.has(i) && p[0]! > 3.1 && p[2]! > -2.5 && p[2]! < -0.5 && p[1]! < H - 0.05) onDownFlight.add(i);
      }
    }
    sim.dispose();
    return { onDownFlight: onDownFlight.size, arrived: arrived.size };
  } finally {
    CROWD_PARAMS.edgeReach = keep;
  }
}

describe('the edge of the floor', () => {
  it('people going up past the mouth of the flight going down stay off it', async () => {
    const r = await run(CROWD_PARAMS.edgeReach);
    expect(r.onDownFlight).toBe(0);
    expect(r.arrived).toBe(24);
  }, 60_000);

  it('(control) without it, some step onto the flight going down first', async () => {
    const r = await run(0);
    // (Two did until people pushed off their line got to re-plan however far off their next
    // corner was; one still does, which is what shows the edge is needed.)
    expect(r.onDownFlight).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
