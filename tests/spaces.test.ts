/**
 * The space map (src/nav/spaces.ts) and what people do with it: keep out of rooms their route
 * doesn't use, even in two dense streams passing the rooms' doors.
 */
import { describe, expect, it } from 'vitest';
import { CROWD_PARAMS } from '../src/crowd/crowdline';
import { spaceAt } from '../src/nav/spaces';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';
import { registerFixture } from './fixtures/building';

registerFixture();

describe('spaces', () => {
  it('classifies rooms, doorways, passages and openings between passages', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    const sm = sim.navData.spaces!;
    const at = (x: number, z: number) => sm.spaces[spaceAt(sm, x, 0.1, z)];
    expect(at(-10, 5)).toMatchObject({ kind: 'place', ref: 'F0-N0', exclusive: true, standable: true }); // a room
    expect(at(-13.3, 1.5)).toMatchObject({ kind: 'opening', ref: 'door-F0-N0', exclusive: true, standable: false }); // its door
    expect(at(0, 0)).toMatchObject({ kind: 'place', ref: 'corridor-0', exclusive: false }); // a passage
    expect(at(0, 0.9)?.ref).toBe('corridor-0');
    expect(at(10, -1.5)).toMatchObject({ kind: 'opening', exclusive: false }); // corridor to stair lobby (open floor)
    sim.dispose();
  });

  async function streams(edgeReach: number) {
    const keep = CROWD_PARAMS.edgeReach;
    CROWD_PARAMS.edgeReach = edgeReach;
    try {
      const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
      const b = sim.backend;
      const N = 60;
      const o = b.count; // after the building's own people
      // Two streams along the ground-floor corridor, past four room doors, both ways.
      for (let i = 0; i < N; i++) b.add({ x: -14 + Math.floor(i / 3) * 0.55, y: 0, z: -0.6 + (i % 3) * 0.6 }, 1.3);
      for (let i = 0; i < N; i++) b.add({ x: 13.5 - Math.floor(i / 3) * 0.55, y: 0, z: -0.6 + (i % 3) * 0.6 }, 1.3);
      // Out to the yard through the main door, and into the stair lobby: nowhere near a room door.
      for (let i = 0; i < 2 * N; i++) b.setGoal(o + i, i < N ? { x: 6.5, y: 0, z: -4 + (i % 3) } : { x: -28, y: 0, z: (i % 5) - 2 });
      const p = new Float64Array(3);
      let inRooms = 0;
      const run = new Float64Array(2 * N);
      let longest = 0;
      for (let t = 0; t < 60 / SIM_DT; t++) {
        sim.step(SIM_DT);
        if (t % 10) continue;
        for (let i = 0; i < 2 * N; i++) {
          b.position(o + i, p);
          // In a room: inside the building, the north rooms or the south rooms west of the stair lobby.
          if (p[0]! > -14.9 && p[0]! < 14.9 && (p[2]! > 1.75 || (p[2]! < -1.75 && p[0]! < 4.8))) {
            inRooms++;
            run[i] = run[i]! + 10 * SIM_DT;
            longest = Math.max(longest, run[i]!);
          } else run[i] = 0;
        }
      }
      sim.dispose();
      return { inRooms, longest };
    } finally {
      CROWD_PARAMS.edgeReach = keep;
    }
  }

  it('people passing room doors in two dense streams keep out of the rooms, and nobody stays in one', async () => {
    const withSpaces = await streams(CROWD_PARAMS.edgeReach);
    const without = await streams(0);
    // (Control: without spaces, the crowd spills into rooms. 42 person-samples since people push
    // through jams, so the streams get past each other sooner; 60+ before.)
    expect(without.inRooms).toBeGreaterThan(20);
    expect(withSpaces.inRooms).toBeLessThanOrEqual(without.inRooms / 4);
    expect(withSpaces.longest).toBeLessThanOrEqual(3); // pushed in at most briefly: the self-check walks them out
  }, 60_000);
});
