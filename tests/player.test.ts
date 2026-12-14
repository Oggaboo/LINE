/** The player is a person to the crowd: people steer round them and can't walk through them. */
import { describe, expect, it } from 'vitest';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';
import { registerFlowMap } from './fixtures/flow';

registerFlowMap();

describe('the player in the crowd', () => {
  it('standing in the middle of a corridor: people go round on either side, nobody through', async () => {
    const sim = await Simulation.create(loadMap('flow-test'), 2, { npcs: 0, crowd: 'crowdline' });
    sim.player = { x: 0, y: 0, z: 0 }; // the middle of the 2 m corridor (x -8..8)
    const b = sim.backend;
    for (let i = 0; i < 30; i++) b.add({ x: -20 + (i % 5) * 0.8, y: 0, z: -4 + Math.floor(i / 5) * 1.4 }, 1.3);
    for (let i = 0; i < 30; i++) b.setGoal(i, { x: 20, y: 0, z: 0 });
    const p = new Float64Array(3);
    let closest = Infinity;
    const passed = new Uint8Array(30);
    const sides = [0, 0];
    for (let k = 0; k < 30 * 90; k++) {
      sim.step(SIM_DT);
      for (let i = 0; i < 30; i++) {
        b.position(i, p);
        closest = Math.min(closest, Math.hypot(p[0]!, p[2]!));
        if (!passed[i] && p[0]! > 0.5) {
          passed[i] = 1;
          sides[p[2]! > 0 ? 1 : 0]!++;
        }
      }
    }
    expect(closest).toBeGreaterThan(0.45); // body radii 0.25 + 0.3 = 0.55, with a little give
    expect(passed.reduce((a, v) => a + v, 0)).toBe(30); // everyone got past
    expect(Math.min(...sides)).toBeGreaterThan(3); // on both sides
    sim.dispose();
  }, 60_000);
});
