/**
 * Friend groups and perception: friends walk together; people hear a shout through the spaces
 * a sound would carry through; nobody glances at the player through a wall.
 */
import { describe, expect, it } from 'vitest';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';
import { registerFixture, SWAP_AT } from './fixtures/building';

registerFixture();

describe('friend groups', () => {
  async function walk(grouped: boolean) {
    const sim = await Simulation.create(loadMap('baseplate'), 1, { npcs: 0, crowd: 'crowdline' });
    const b = sim.backend;
    // A slow and a fast walker set off side by side across open ground.
    b.add({ x: -20, y: 0, z: 15 }, 1.0);
    b.add({ x: -20, y: 0, z: 15.8 }, 1.6);
    if (grouped) for (const i of [0, 1]) b.setGroup!(i, 7);
    b.setGoal(0, { x: 10, y: 0, z: 15 });
    b.setGoal(1, { x: 10, y: 0, z: 15.8 });
    const p = new Float64Array(3);
    const q = new Float64Array(3);
    const arrived = [Infinity, Infinity];
    let apart = 0;
    for (let t = 0; t < 45 / SIM_DT; t++) {
      sim.step(SIM_DT);
      b.position(0, p);
      b.position(1, q);
      if (p[0]! > 9 && arrived[0] === Infinity) arrived[0] = t * SIM_DT;
      if (q[0]! > 9 && arrived[1] === Infinity) arrived[1] = t * SIM_DT;
      // (Until they arrive: then the map's ambient people pick somewhere new to go.)
      if (arrived[0] === Infinity && arrived[1] === Infinity && Math.abs(p[0]! - q[0]!) > 1.5) apart++;
    }
    sim.dispose();
    return { gap: Math.abs(arrived[0]! - arrived[1]!), apartSeconds: apart * SIM_DT };
  }

  it('a slow and a fast friend walk together: alongside, and arrive together', async () => {
    const together = await walk(true);
    const alone = await walk(false);
    expect(alone.gap).toBeGreaterThan(8); // strangers: the fast one is long gone
    expect(together.gap).toBeLessThan(2);
    expect(together.apartSeconds).toBeLessThan(3); // more than 1.5 m apart along the way, briefly at most
  }, 60_000);
});

describe('perception', () => {
  it('a shout is heard in the room and through its door, not rooms away or on another storey', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    sim.jump(SWAP_AT - 120); // everyone seated
    const b = sim.backend as unknown as { lookYaw: Float64Array };
    const p = new Float64Array(3);
    sim.step(SIM_DT);
    // Shout in room F0-N0 (x -15..-5, z 1.5..8 on the ground floor).
    sim.shout(-10, 0, 5);
    for (let t = 0; t < 30; t++) sim.step(SIM_DT); // 1 s: past everyone's reaction time
    let inRoom = 0;
    let looked = 0;
    let farLooked = 0;
    let upstairsLooked = 0;
    for (let r = 0; r < 64; r++) {
      const a = sim.agentOf(r);
      sim.backend.position(a, p);
      const looking = !Number.isNaN(b.lookYaw[a]!);
      if (p[1]! > 2) upstairsLooked += looking ? 1 : 0;
      else if (p[0]! < -5 && p[2]! > 1.5) {
        inRoom++;
        looked += looking ? 1 : 0;
      } else if (p[0]! > 5 && p[2]! > 1.5) farLooked += looking ? 1 : 0; // room F0-N2, two rooms along
    }
    expect(inRoom).toBeGreaterThan(5);
    expect(looked).toBe(inRoom);
    expect(farLooked).toBe(0);
    expect(upstairsLooked).toBe(0);
    sim.dispose();
  });

  it('nobody glances at the player through a wall', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    const b = sim.backend;
    const crowd = b as unknown as { lookYaw: Float64Array };
    // The crowd's own glances at the player (people without records). The scenario's people get
    // theirs from src/social/encounters.ts, which turns these off: tests/encounters.test.ts checks
    // those don't go through walls either.
    b.setGlances?.(true);
    // Two NPCs walking along either side of the corridor's north wall, with the player in the
    // corridor 2 m from both: one sees them, the other is behind the wall in room F0-N1.
    const o = b.count;
    b.add({ x: 1, y: 0, z: -0.5 }, 1.0);
    b.add({ x: 1, y: 0, z: 2.5 }, 1.0);
    b.setGoal(o, { x: 2, y: 0, z: -0.5 });
    b.setGoal(o + 1, { x: 2, y: 0, z: 2.5 });
    const glances = [0, 0];
    for (let t = 0; t < 60; t++) {
      sim.viewer = { x: 2.2, y: 0, z: 0.6, yaw: 0, pitch: 0, fovY: 1, aspect: 1 };
      sim.player = { x: 2.2, y: 0, z: 0.6 };
      sim.step(SIM_DT);
      for (const k of [0, 1]) if (!Number.isNaN(crowd.lookYaw[o + k]!)) glances[k]!++;
    }
    expect(glances[0]).toBeGreaterThan(0); // same side of the wall
    expect(glances[1]).toBe(0); // behind the wall
    sim.dispose();
  });
});
