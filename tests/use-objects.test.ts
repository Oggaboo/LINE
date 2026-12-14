/** Objects people use (SlotDef.use): wanderers stop at them one at a time, then carry on. */
import { describe, expect, it } from 'vitest';
import { appearanceFor } from '../src/population/appearance';
import type { NpcRecord } from '../src/population/records';
import { registerScenario } from '../src/scenarios';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { MapBuilder } from '../src/world/builder';
import { loadMap, registerMap } from '../src/world/maps';

const FOUNTAIN = { x: -4, y: 0, z: -9 };
const BOARD = { x: 4, y: 0, z: -9 };

registerMap('use-square', () => {
  const b = new MapBuilder();
  b.ground(30);
  b.box([-4.25, 0, -9.9], [-3.75, 0.9, -9.5], 'prop');
  b.place({
    id: 'square',
    name: 'Square',
    kind: 'outdoor',
    rect: [-10, -10, 10, 10],
    y: 0,
    slots: [
      { position: FOUNTAIN, yaw: 0, kind: 'stand', tag: 'fountain', use: [3, 6] },
      { position: BOARD, yaw: 0, kind: 'stand', tag: 'board', use: [5, 10] },
    ],
  });
  return b.build({ id: 'use-square', name: 'Square', description: 'test', spawn: { position: { x: 0, y: 0, z: 12 }, yaw: 0 }, scenario: 'use-wander' });
});

registerScenario({
  id: 'use-wander',
  create(_map, rng) {
    const records: NpcRecord[] = [];
    for (let id = 0; id < 20; id++) {
      records.push({
        id,
        name: `p${id}`,
        role: 'visitor',
        appearance: appearanceFor(id),
        speed: rng.range(1.2, 1.5),
        departure: [0, 2],
        // The last one asks for "a standing spot": the objects must not be handed out as one.
        schedule: { blocks: [{ start: 0, end: 86400, activity: id === 19 ? { place: 'square', mode: 'stand' } : { place: 'square', mode: 'wander' } }] },
      });
    }
    return { name: 'Wandering', records, start: 10, moments: [], periods: [] };
  },
});

describe('objects people use', () => {
  it('wanderers go and use free objects, one person per object at a time, and then move on', async () => {
    const sim = await Simulation.create(loadMap('use-square'), 3, { npcs: 0, crowd: 'crowdline' });
    const p = new Float64Array(3);
    const users = [new Set<number>(), new Set<number>()];
    let maxAtOnce = 0;
    let longest = 0;
    const since = new Map<number, number>();
    for (let k = 0; k < 30 * 300; k++) {
      sim.step(SIM_DT);
      if (k % 10) continue;
      const at = [0, 0];
      for (let r = 0; r < 19; r++) {
        sim.backend.position(sim.agentOf(r), p);
        [FOUNTAIN, BOARD].forEach((o, i) => {
          const on = Math.hypot(p[0]! - o.x, p[2]! - o.z) < 0.15;
          if (!on) {
            since.delete(r * 2 + i);
            return;
          }
          at[i]!++;
          users[i]!.add(r);
          const s0 = since.get(r * 2 + i) ?? sim.clock.time;
          since.set(r * 2 + i, s0);
          longest = Math.max(longest, sim.clock.time - s0);
        });
      }
      maxAtOnce = Math.max(maxAtOnce, ...at);
    }
    expect(users[0]!.size).toBeGreaterThanOrEqual(4); // several different people drank...
    expect(users[1]!.size).toBeGreaterThanOrEqual(4); // ...and read
    expect(maxAtOnce).toBe(1); // never two on one object
    expect(longest).toBeLessThanOrEqual(13); // nobody stays past the longest use (10 s, plus stepping on and off)
    expect(sim.scheduleStats!.atSlot).toBe(0); // the one wanting a standing spot didn't get an object
    sim.dispose();
  }, 60_000);
});
