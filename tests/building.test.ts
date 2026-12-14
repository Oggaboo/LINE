/**
 * Schedules and population LOD across storeys, on the test-fixture building (two storeys, ten
 * seated rooms, one stair core, a yard; 64 people swap rooms between the storeys at 600 s).
 */
import { describe, expect, it } from 'vitest';
import type { LodHost, Viewer } from '../src/population/lod';
import { initNav, buildNavWorld, connectivityFailures } from '../src/nav/navmesh';
import { AGENT_STRIDE, F_POSE, F_RECORD, SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { ChunkGraph } from '../src/world/chunks';
import { loadMap } from '../src/world/maps';
import { registerFixture, SWAP_AT } from './fixtures/building';

registerFixture();
const MAP = 'fixture-building';
const FOV = (75 * Math.PI) / 180;

const run = (sim: Simulation, until: number, each?: () => void) => {
  while (sim.clock.time < until) {
    each?.();
    sim.step(SIM_DT);
  }
};

/** Wraps the simulation's LOD host to record every body change and whether it was in view. */
function watch(sim: Simulation, viewer: Viewer) {
  const host = (sim as unknown as { lodHost: LodHost }).lodHost;
  const lod = sim.lod!;
  const pos = new Float64Array(3);
  const log = { spawns: 0, despawns: 0, inView: 0, perRecord: new Map<number, number>() };
  const seen = (r: number) => {
    host.positionOf(r, pos);
    const vc = sim.chunks.chunkAt(viewer.x, viewer.y + 0.5, viewer.z);
    return lod.visible(viewer, pos[0]!, pos[1]!, pos[2]!, vc);
  };
  const spawn = host.spawn;
  const despawn = host.despawn;
  host.spawn = (r) => {
    if (seen(r)) log.inView++;
    log.spawns++;
    log.perRecord.set(r, (log.perRecord.get(r) ?? 0) + 1);
    spawn(r);
  };
  host.despawn = (r) => {
    if (seen(r)) log.inView++;
    log.despawns++;
    despawn(r);
  };
  return log;
}

describe('fixture building', () => {
  it('is fully connected', async () => {
    await initNav();
    const map = loadMap(MAP);
    const nav = buildNavWorld(map);
    expect(connectivityFailures(nav.query, map)).toEqual([]);
    nav.query.destroy();
    nav.navMesh.destroy();
  });

  it('chunks: storeys and the outside, with portal hops', () => {
    const g = new ChunkGraph(loadMap(MAP));
    const at = (x: number, y: number, z: number) => g.names[g.chunkAt(x, y, z)];
    expect(at(0, 0.5, 0)).toBe('Floor 0');
    expect(at(0, 4, 0)).toBe('Floor 1');
    expect(at(-30, 0.5, 0)).toBe('Outside');
    const c = (n: string) => g.names.indexOf(n);
    expect(g.distance(c('Outside'), c('Floor 1'))).toBe(2);
  });

  it('a map without chunks is one chunk', () => {
    const g = new ChunkGraph(loadMap('plaza'));
    expect(g.count).toBe(1);
    expect(g.chunkAt(10, 0, 10)).toBe(0);
  });
});

describe('schedules across storeys', () => {
  it('everyone swaps rooms between storeys and sits down', async () => {
    const sim = await Simulation.create(loadMap(MAP), 1, { npcs: 0, crowd: 'crowdline' });
    expect(sim.agentCount).toBe(64);
    run(sim, SWAP_AT - 1);
    expect(sim.scheduleStats!.atSlot).toBe(64);
    run(sim, SWAP_AT + 15);
    expect(sim.scheduleStats!.travelling).toBeGreaterThan(20);
    run(sim, SWAP_AT + 180);
    expect(sim.scheduleStats!.atSlot).toBe(64);
    sim.dispose();
  }, 60_000);

  it('a jump puts everyone where their schedule says, instantly', async () => {
    const sim = await Simulation.create(loadMap(MAP), 2, { npcs: 0, crowd: 'crowdline' });
    sim.jump(SWAP_AT + 300);
    sim.step(SIM_DT);
    expect(sim.scheduleStats!.atSlot).toBe(64);
    sim.dispose();
  });

  it('is deterministic, and every body carries its record id', async () => {
    const go = async () => {
      const sim = await Simulation.create(loadMap(MAP), 7, { npcs: 0, crowd: 'crowdline' });
      run(sim, SWAP_AT + 30);
      const snap = sim.writeSnapshot();
      const ids = Array.from({ length: sim.agentCount }, (_, i) => snap[i * AGENT_STRIDE + F_RECORD]!);
      const hash = sim.stateHash();
      const roster = sim.rosterAppearance()!;
      sim.dispose();
      return { ids, hash, roster };
    };
    const a = await go();
    const b = await go();
    expect(a.hash).toBe(b.hash);
    expect(a.ids).toEqual(a.ids.map((_, i) => i));
    expect(a.roster).toEqual(b.roster);
  });
});

describe('population LOD', () => {
  it('without a viewer, everyone has a body', async () => {
    const sim = await Simulation.create(loadMap(MAP), 1, { npcs: 0, crowd: 'crowdline' });
    run(sim, SWAP_AT - 5);
    expect(sim.bodyCount).toBe(64);
    sim.dispose();
  });

  it('a seated NPC who loses its body and gets it back is in the same seat, seated', async () => {
    const sim = await Simulation.create(loadMap(MAP), 1, { npcs: 0, crowd: 'crowdline' });
    run(sim, SWAP_AT - 8);
    const host = (sim as unknown as { lodHost: LodHost }).lodHost;
    const before = new Float64Array(3);
    sim.backend.position(10, before);
    host.despawn(10);
    expect(sim.agentOf(10)).toBe(-1);
    run(sim, SWAP_AT - 5);
    expect(sim.scheduleStats!.atSlot).toBe(64); // still seated, logically
    host.spawn(10);
    run(sim, SWAP_AT - 3);
    const after = new Float64Array(3);
    sim.backend.position(10, after);
    expect(Math.hypot(after[0]! - before[0]!, after[2]! - before[2]!)).toBeLessThan(0.05);
    const snap = sim.writeSnapshot();
    let pose = -1;
    for (let k = 0; k < snap.length / AGENT_STRIDE; k++) if (snap[k * AGENT_STRIDE + F_RECORD] === 10) pose = snap[k * AGENT_STRIDE + F_POSE]!;
    expect(pose).toBeGreaterThan(0.99);
    sim.dispose();
  });

  it('viewer out in the yard: the upper storey runs without bodies, everyone still swaps, nobody flips back and forth', async () => {
    const sim = await Simulation.create(loadMap(MAP), 1, { npcs: 0, crowd: 'crowdline' });
    const viewer: Viewer = { x: -45, y: 0, z: 0, yaw: Math.PI / 2, pitch: 0, fovY: FOV, aspect: 16 / 9 }; // facing away (-x)
    sim.viewer = viewer;
    sim.player = { x: viewer.x, y: viewer.y, z: viewer.z };
    const log = watch(sim, viewer);
    run(sim, SWAP_AT - 1);
    expect(sim.bodyCount).toBeLessThanOrEqual(32 + 4); // floor 0 (+ anyone near the boundary)
    expect(sim.scheduleStats!.atSlot).toBe(64);
    run(sim, SWAP_AT + 240);
    expect(sim.scheduleStats!.atSlot).toBe(64);
    expect(log.inView).toBe(0);
    expect(Math.max(...log.perRecord.values())).toBeLessThanOrEqual(2);
    sim.dispose();
  }, 60_000);

  it('walking in from the yard and up the stairs during the swap: no body appears or vanishes in view', async () => {
    const sim = await Simulation.create(loadMap(MAP), 3, { npcs: 0, crowd: 'crowdline' });
    // Start at the far end of the yard, facing the building, long enough for the upper storey
    // to lose its bodies; then walk in and up.
    const v: Viewer = { x: -38, y: 0, z: 0, yaw: -Math.PI / 2, pitch: 0, fovY: FOV, aspect: 16 / 9 };
    let waitFor = 8;
    sim.viewer = v;
    const log = watch(sim, v);
    // Yard -> main door -> corridor -> stair core -> landing -> floor 1 -> corridor, looking ahead.
    const path = [
      [-38, 0, 0], [-16, 0, 0], [3, 0, 0], [6.5, 0, -3], [6.5, 0, -6.5], [9.5, 0.9, -6.5], [11.8, 1.75, -6.5],
      [11.8, 1.75, -4.5], [9.5, 2.6, -4.5], [6.5, 3.5, -4.5], [6.5, 3.5, 0], [-12, 3.5, 0],
    ];
    let seg = 0;
    let along = 0;
    run(sim, SWAP_AT + 120, () => {
      if (waitFor > 0) waitFor -= SIM_DT;
      else if (seg < path.length - 1) {
        const a = path[seg]!;
        const b = path[seg + 1]!;
        const len = Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!);
        along += 1.4 * SIM_DT;
        if (along >= len) {
          seg++;
          along = 0;
        } else {
          const u = along / len;
          v.x = a[0]! + (b[0]! - a[0]!) * u;
          v.y = a[1]! + (b[1]! - a[1]!) * u;
          v.z = a[2]! + (b[2]! - a[2]!) * u;
          v.yaw = Math.atan2(-(b[0]! - a[0]!), -(b[2]! - a[2]!));
        }
      } else v.yaw += 0.4 * SIM_DT;
      sim.player = { x: v.x, y: v.y, z: v.z };
    });
    expect(log.despawns).toBeGreaterThan(10); // the LOD really did something
    expect(log.spawns).toBeGreaterThan(10);
    expect(log.inView).toBe(0);
    sim.dispose();
  }, 60_000);
});
