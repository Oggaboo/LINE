import { measureFlow } from './fixtures/flow';
import { describe, expect, it } from 'vitest';
import { AGENT_STRIDE, SIM_DT } from '../src/sim/protocol';

const S = AGENT_STRIDE;
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';

async function run(mapId: string, npcs: number, seconds: number, seed = 7) {
  const sim = await Simulation.create(loadMap(mapId), seed, { npcs, crowd: 'crowdline' });
  const start = sim.writeSnapshot().slice();
  let maxY = 0;
  for (let i = 0; i < seconds * 30; i++) {
    sim.step(SIM_DT);
    if (i % 30 === 0) {
      const s = sim.writeSnapshot();
      for (let k = 1; k < s.length; k += S) maxY = Math.max(maxY, s[k]!);
    }
  }
  return { sim, start, end: sim.writeSnapshot(), maxY };
}

function quality(sim: Simulation, start: Float32Array, end: Float32Array) {
  const n = end.length / S;
  let offMesh = 0;
  let moved = 0;
  let overlaps = 0;
  for (let i = 0; i < n; i++) {
    const o = i * S;
    const c = sim.nav.query.findClosestPoint({ x: end[o]!, y: end[o + 1]!, z: end[o + 2]! }, { halfExtents: { x: 1, y: 1, z: 1 } });
    if (!c.success || Math.hypot(c.point.x - end[o]!, c.point.z - end[o + 2]!) > 0.15) offMesh++;
    if (Math.hypot(end[o]! - start[o]!, end[o + 2]! - start[o + 2]!) > 5) moved++;
  }
  // Brute force is fine at test sizes.
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (Math.abs(end[i * S + 1]! - end[j * S + 1]!) > 1.5) continue;
      if (Math.hypot(end[i * S]! - end[j * S]!, end[i * S + 2]! - end[j * S + 2]!) < 0.4) overlaps++;
    }
  }
  return { n, offMesh, movedPct: (100 * moved) / n, overlaps };
}

describe('CROWDLINE crowd core', () => {
  it('plaza, 1,000 NPCs: everyone stays on the navmesh, keeps moving and barely overlaps', async () => {
    const { sim, start, end } = await run('plaza', 1000, 20);
    const q = quality(sim, start, end);
    sim.dispose();
    expect(q.n).toBe(1000);
    expect(q.offMesh).toBe(0);
    expect(q.movedPct).toBeGreaterThan(85);
    expect(q.overlaps).toBeLessThan(10); // < 1% of NPCs interpenetrating by > 10 cm
  });

  it('corridor: NPCs get through 1.2 m doors into classrooms', async () => {
    const { sim, end } = await run('corridor', 150, 30);
    sim.dispose();
    let inRooms = 0;
    for (let i = 0; i < end.length; i += S) if (Math.abs(end[i + 2]!) > 2) inRooms++;
    expect(inRooms).toBeGreaterThan(30);
  });

  it('stairwell: NPCs climb to the top floor', async () => {
    const { sim, maxY } = await run('stairwell', 100, 40);
    sim.dispose();
    expect(maxY).toBeGreaterThan(6.5);
  });

  it('is deterministic', async () => {
    const a = await run('plaza', 300, 10, 42);
    const b = await run('plaza', 300, 10, 42);
    const ha = a.sim.stateHash();
    const hb = b.sim.stateHash();
    a.sim.dispose();
    b.sim.dispose();
    expect(ha).toBe(hb);
  });

  it('5,000 NPCs fit in the 30 Hz tick budget', async () => {
    const sim = await Simulation.create(loadMap('plaza'), 1, { npcs: 5000, crowd: 'crowdline' });
    sim.player = { x: 0, y: 0, z: -21 };
    for (let i = 0; i < 60; i++) sim.step(SIM_DT);
    const t0 = performance.now();
    for (let i = 0; i < 60; i++) sim.step(SIM_DT);
    const avg = (performance.now() - t0) / 60;
    sim.dispose();
    // ~4 ms on the dev container; generous for slower CI machines.
    expect(avg).toBeLessThan(20);
  });

  it('NPCs bump into each other and react (flinch and look)', async () => {
    const sim = await Simulation.create(loadMap('plaza'), 11, { npcs: 2000, crowd: 'crowdline' });
    let bumps = 0;
    let flinching = 0;
    let looking = 0;
    for (let i = 0; i < 30 * 20; i++) {
      sim.step(SIM_DT);
      bumps += sim.lastStats.bumps;
      if (i % 30 === 0) {
        const s = sim.writeSnapshot();
        for (let k = 0; k < s.length; k += S) {
          if (s[k + 5]! > 0.2) flinching++;
          if (!Number.isNaN(s[k + 6]!)) looking++;
        }
      }
    }
    sim.dispose();
    expect(bumps).toBeGreaterThan(5); // some, from distracted walkers and tight spots (rare at this density, as in real crowds)
    expect(bumps).toBeLessThan(2000 * 20); // but not everyone, all the time
    expect(flinching).toBeGreaterThan(0);
    expect(looking).toBeGreaterThan(0);
  });

  it('population can grow and shrink without rebuilding the map', async () => {
    const sim = await Simulation.create(loadMap('plaza'), 3, { npcs: 100, crowd: 'crowdline' });
    sim.setPopulation(2000);
    expect(sim.agentCount).toBe(2000);
    sim.step(SIM_DT);
    sim.setPopulation(0);
    expect(sim.agentCount).toBe(0);
    sim.step(SIM_DT);
    sim.setPopulation(500);
    sim.setCrowd('detour');
    expect(sim.agentCount).toBe(500);
    sim.step(SIM_DT);
    sim.setPopulation(8000); // Detour is capped at 5,000
    expect(sim.agentCount).toBe(5000);
    sim.setCrowd('crowdline');
    sim.setPopulation(12000);
    expect(sim.agentCount).toBe(12000);
    sim.step(SIM_DT);
    sim.dispose();
  });
});

describe('counter-flow', () => {
  it('two groups crossing through a 2 m corridor in opposite directions all get through, at a realistic flow', async () => {
    const r = await measureFlow('two-way', 160, 150);
    expect(r.crossed).toBe(160);
    expect(r.specificFlow).toBeGreaterThan(0.8); // published two-way corridor flow: about 1.0-1.3 p/(m s)
  }, 60_000);
});
