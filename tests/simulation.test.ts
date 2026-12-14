import { describe, expect, it } from 'vitest';
import { AGENT_STRIDE, SIM_DT } from '../src/sim/protocol';

const S = AGENT_STRIDE;
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';

async function run(mapId: string, seed: number, steps: number) {
  const sim = await Simulation.create(loadMap(mapId), seed, { npcs: 12, crowd: 'crowdline' });
  const start = sim.writeSnapshot().slice();
  for (let i = 0; i < steps; i++) sim.step(SIM_DT);
  const end = sim.writeSnapshot().slice();
  const hash = sim.stateHash();
  sim.dispose();
  return { start, end, hash };
}

describe('simulation', () => {
  it('same seed, same run', async () => {
    const a = await run('corridor', 1234, 300);
    const b = await run('corridor', 1234, 300);
    expect(a.hash).toBe(b.hash);
  });

  it('different seed, different run', async () => {
    const a = await run('corridor', 1, 300);
    const b = await run('corridor', 2, 300);
    expect(a.hash).not.toBe(b.hash);
  });

  it('probe NPCs actually walk somewhere', async () => {
    const { start, end } = await run('baseplate', 99, 450); // 15 s
    let moved = 0;
    for (let i = 0; i < start.length; i += S) {
      if (Math.hypot(end[i]! - start[i]!, end[i + 2]! - start[i + 2]!) > 2) moved++;
    }
    expect(moved).toBeGreaterThanOrEqual(6);
  });

  it('probe NPCs use the stairs', async () => {
    const sim = await Simulation.create(loadMap('stairwell'), 5, { npcs: 12, crowd: 'crowdline' });
    let maxY = 0;
    for (let i = 0; i < 30 * 60; i++) {
      sim.step(SIM_DT);
      const s = sim.writeSnapshot();
      for (let k = 1; k < s.length; k += S) maxY = Math.max(maxY, s[k]!);
    }
    sim.dispose();
    expect(maxY).toBeGreaterThan(3); // someone reached at least the first floor
  });
});
