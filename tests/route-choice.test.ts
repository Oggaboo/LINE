/** Choosing between stair cores: walking time against the queue you can expect or see. */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { appearanceFor } from '../src/population/appearance';
import type { NpcRecord } from '../src/population/records';
import { registerScenario } from '../src/scenarios';
import { SIM_DT } from '../src/sim/protocol';
import { RouteChoice } from '../src/sim/route-choice';
import { Simulation } from '../src/sim/simulation';
import { MapBuilder, stairCore } from '../src/world/builder';
import { BUILDING, type StairDef } from '../src/world/map';
import { loadMap, registerMap } from '../src/world/maps';

const H = BUILDING.floorHeight;
// Two cores 40 m apart; both join storeys 0 and 1.
const STAIRS: StairDef[] = [
  { id: 'west', rect: [-22, -2, -16, 2], y0: 0, y1: H },
  { id: 'east', rect: [18, -2, 24, 2], y0: 0, y1: H },
];

describe('route choice (unit)', () => {
  it('everyone takes the nearer core while there is no queue', () => {
    const rc = new RouteChoice(STAIRS, new Rng(1));
    const pos = new Float64Array(2000 * 3);
    const at = (a: number, o: Float64Array) => o.set(pos.subarray(a * 3, a * 3 + 3));
    let west = 0;
    for (let a = 0; a < 200; a++) if (rc.choose(a, { x: -10, y: 0, z: 0 }, { x: -12, y: H, z: 0 }, at) === 0) west++;
    // Later choosers see the earlier ones queued (they're all at the start, nearer the core than nobody).
    expect(west).toBeGreaterThan(190);
  });

  it('a queue at the nearer core sends some people to the other one; the rest stay', () => {
    const rc = new RouteChoice(STAIRS, new Rng(2));
    const pos = new Float64Array(2000 * 3);
    const at = (a: number, o: Float64Array) => o.set(pos.subarray(a * 3, a * 3 + 3));
    // 60 people queued right at the west core.
    for (let a = 0; a < 60; a++) {
      pos.set([-19, 0, 0], a * 3);
      rc.choose(a, { x: -19, y: 0, z: 0 }, { x: -19, y: H, z: 0 }, at);
    }
    expect(rc.load()).toEqual([60, 0]);
    // 100 more arrive 10 m away: about 60 s of queue against about 30 s more walking.
    let east = 0;
    for (let a = 60; a < 160; a++) {
      pos.set([-9, 0, 0], a * 3);
      if (rc.choose(a, { x: -9, y: 0, z: 0 }, { x: -12, y: H, z: 0 }, at) === 1) east++;
    }
    expect(east).toBeGreaterThan(30); // a good share go round...
    expect(east).toBeLessThan(100); // ...but not everyone
  });

  it('people waiting reconsider and some switch, but nobody switches twice', () => {
    const rc = new RouteChoice(STAIRS, new Rng(3));
    const pos = new Float64Array(2000 * 3);
    const at = (a: number, o: Float64Array) => o.set(pos.subarray(a * 3, a * 3 + 3));
    for (let a = 0; a < 120; a++) {
      pos.set([-19 + (a % 20) * 0.5, 0, 0], a * 3);
      rc.choose(a, { x: -19, y: 0, z: 0 }, { x: -19, y: H, z: 0 }, at);
    }
    rc.load(); // everyone starts at west: the first chooser saw no queue, and inertia does the rest
    const switched = new Map<number, number>();
    const out: number[] = [];
    for (let t = 0; t < 120; t += 1) {
      rc.update(t, at, () => true, out);
      for (const a of out) {
        switched.set(a, (switched.get(a) ?? 0) + 1);
        rc.choose(a, { x: pos[a * 3]!, y: 0, z: 0 }, rc.destinationOf(a), at); // the new route request
      }
    }
    expect(switched.size).toBeGreaterThan(0);
    expect(Math.max(...switched.values())).toBe(1);
  });
});

// A two-storey hall with a stair core at each end; 80 people on the ground floor by the west core
// all go up to the west end of the first floor at once.
registerMap('two-cores', () => {
  const b = new MapBuilder();
  b.ground(60);
  const west = stairCore(b, { id: 'west', x: -26, z: -4, dir: '+x', floors: 2 });
  const east = stairCore(b, { id: 'east', x: 20, z: -4, dir: '+x', floors: 2 });
  b.slab([-30, -6, 30, 6], [west.hole, east.hole], H);
  b.place({ id: 'down', name: 'Down', kind: 'room', rect: [-24, 1, -14, 5], y: 0 });
  b.place({ id: 'up', name: 'Up', kind: 'room', rect: [-24, 1, -14, 5], y: H });
  return b.build({ id: 'two-cores', name: 'Two cores', description: 'test', spawn: { position: { x: 0, y: 0, z: 0 }, yaw: 0 }, scenario: 'two-cores-up' });
});
registerScenario({
  id: 'two-cores-up',
  create(_map, rng) {
    const records: NpcRecord[] = [];
    for (let id = 0; id < 80; id++) {
      records.push({
        id,
        name: `p${id}`,
        role: 'visitor',
        appearance: appearanceFor(id),
        speed: rng.range(1.2, 1.5),
        departure: [0, 5],
        schedule: { blocks: [{ start: 0, end: 60, activity: { place: 'down', mode: 'wander' } }, { start: 60, end: 86400, activity: { place: 'up', mode: 'wander' } }] },
        home: 'down',
      });
    }
    return { name: 'Up', records, start: 50, moments: [], periods: [] };
  },
});

describe('route choice (in a building)', () => {
  it('a surge for one staircase spreads to the other, and routes really take the chosen core', async () => {
    const sim = await Simulation.create(loadMap('two-cores'), 1, { npcs: 0, crowd: 'crowdline' });
    const p = new Float64Array(3);
    const used = [new Set<number>(), new Set<number>()];
    const stairs = loadMap('two-cores').stairs!;
    for (let k = 0; k < 30 * 150; k++) {
      sim.step(SIM_DT);
      for (let r = 0; r < 80; r++) {
        sim.backend.position(sim.agentOf(r), p);
        stairs.forEach((st, i) => {
          if (p[1]! > 0.5 && p[1]! < H - 0.5 && p[0]! >= st.rect[0] && p[0]! <= st.rect[2] && p[2]! >= st.rect[1] && p[2]! <= st.rect[3]) used[i]!.add(r);
        });
      }
    }
    expect(used[0]!.size).toBeGreaterThan(40); // most take the nearby stairs...
    expect(used[1]!.size).toBeGreaterThan(5); // ...some walk to the far ones rather than queue
    expect(used[0]!.size + used[1]!.size).toBeGreaterThanOrEqual(78);
    expect(sim.scheduleStats!.atPlace).toBe(80); // and everyone got there
    sim.dispose();
  }, 60_000);
});
