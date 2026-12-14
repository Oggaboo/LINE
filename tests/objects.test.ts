/** World objects: doors (closed, locked, re-routing) and light switches with NPCs restoring them. */
import { describe, expect, it } from 'vitest';
import { initNav, buildNavWorld, setDoorLocked } from '../src/nav/navmesh';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { MapBuilder, wallWithDoors } from '../src/world/builder';
import type { DoorState, MapDef } from '../src/world/map';
import { loadMap, registerMap } from '../src/world/maps';
import { registerFixture, SWAP_AT } from './fixtures/building';

registerFixture();

/** A 10 x 10 m room with a door in the west wall and one in the south wall. */
function twoDoorRoom(state: DoorState): MapDef {
  const b = new MapBuilder();
  b.ground(30);
  wallWithDoors(b, 'z', -5, 5, -5, 0, 3, [[0, 1.6, 'west', state]]);
  wallWithDoors(b, 'x', -5.1, 5.1, -5, 0, 3, [[0, 1.6, 'south', state]]);
  wallWithDoors(b, 'z', -5, 5, 5, 0, 3);
  wallWithDoors(b, 'x', -5.1, 5.1, 5, 0, 3);
  b.point('in', 0, 0, 0);
  b.point('out', -12, 0, 0);
  return b.build({ id: `two-doors-${state}`, name: 'Two doors', description: 'test', spawn: { position: { x: -12, y: 0, z: 0 }, yaw: 0 } });
}
registerMap('two-doors-open', () => twoDoorRoom('open'));
registerMap('two-doors-closed', () => twoDoorRoom('closed'));

const run = (sim: Simulation, seconds: number, each?: () => void) => {
  for (let k = 0; k < seconds * 30; k++) {
    each?.();
    sim.step(SIM_DT);
  }
};

describe('doors', () => {
  it('a locked door is cut out of routes; the rest of the floor is untouched', async () => {
    await initNav();
    const nav = buildNavWorld(loadMap('two-doors-open'));
    const route = () => nav.query.computePath({ x: -12, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { filter: nav.filter, halfExtents: { x: 1, y: 1.5, z: 1 } }).path;
    expect(route().some((p) => p.z < -4)).toBe(false); // straight in through the west door
    setDoorLocked(nav, 'west', true);
    const around = route();
    expect(around.at(-1)!.x).toBeCloseTo(0, 0); // still gets in...
    expect(around.some((p) => p.z < -4)).toBe(true); // ...through the south door
    nav.query.destroy();
    nav.navMesh.destroy();
  });

  it('locking a door mid-walk re-routes the people heading through it', async () => {
    const sim = await Simulation.create(loadMap('two-doors-open'), 1, { npcs: 0, crowd: 'crowdline' });
    const b = sim.backend;
    for (let k = 0; k < 6; k++) b.add({ x: -14, y: 0, z: -2 + k * 0.8 }, 1.3);
    for (let k = 0; k < 6; k++) b.setGoal(k, { x: 1, y: 0, z: 1 });
    run(sim, 2);
    sim.doorAction('west', 'lock');
    let wentSouth = 0;
    const p = new Float64Array(3);
    const seenSouth = new Uint8Array(6);
    run(sim, 40, () => {
      for (let k = 0; k < 6; k++) {
        b.position(k, p);
        if (p[2]! < -4.5 && Math.abs(p[0]!) < 1.5) seenSouth[k] = 1;
      }
    });
    for (let k = 0; k < 6; k++) wentSouth += seenSouth[k]!;
    expect(wentSouth).toBe(6); // everyone went round through the south door
    sim.dispose();
  }, 30_000);

  it('the Detour backend honours locks too', async () => {
    const sim = await Simulation.create(loadMap('two-doors-open'), 1, { npcs: 0, crowd: 'detour' });
    const b = sim.backend;
    sim.doorAction('west', 'lock');
    for (let k = 0; k < 4; k++) b.add({ x: -14, y: 0, z: -2 + k }, 1.3);
    for (let k = 0; k < 4; k++) b.setGoal(k, { x: 1, y: 0, z: 1 });
    const p = new Float64Array(3);
    const seenSouth = new Uint8Array(4);
    run(sim, 40, () => {
      for (let k = 0; k < 4; k++) {
        b.position(k, p);
        if (p[2]! < -4.5 && Math.abs(p[0]!) < 1.5) seenSouth[k] = 1;
      }
    });
    expect(seenSouth.reduce((a, v) => a + v, 0)).toBe(4);
    sim.dispose();
  }, 30_000);

  it('people shut in behind a locked door wait inside it, and leave once it is unlocked', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    sim.doorAction('door-F0-N0', 'lock'); // group 0 is inside, and leaves at the swap
    run(sim, SWAP_AT + 120 - sim.clock.time);
    const door = sim.objects.doors[sim.objects.door('door-F0-N0')]!;
    const p = new Float64Array(3);
    for (let r = 0; r < 16; r++) {
      sim.backend.position(sim.agentOf(r), p);
      expect(p[2]!).toBeGreaterThan(1.5); // still in the room...
      expect(Math.hypot(p[0]! - door.position.x, p[2]! - door.position.z)).toBeLessThan(6); // ...gathered by the door
    }
    sim.doorAction('door-F0-N0', 'unlock');
    run(sim, 120);
    expect(sim.scheduleStats!.atSlot).toBe(64);
    sim.dispose();
  }, 60_000);

  it('closed doors open for people and swing shut after them', async () => {
    const sim = await Simulation.create(loadMap('two-doors-closed'), 1, { npcs: 0, crowd: 'crowdline' });
    const b = sim.backend;
    b.add({ x: -10, y: 0, z: 0 }, 1.3);
    b.setGoal(0, { x: 2, y: 0, z: 0 });
    const w = sim.objects.door('west');
    let maxOpen = 0;
    let gotIn = false;
    const p = new Float64Array(3);
    run(sim, 15, () => {
      maxOpen = Math.max(maxOpen, sim.objects.doorOpen[w]!);
      b.position(0, p);
      if (p[0]! > -3) gotIn = true;
    });
    expect(maxOpen).toBe(1);
    expect(gotIn).toBe(true);
    expect(sim.objects.doorOpen[w]).toBe(0); // shut again after the last person
    sim.dispose();
  });

  it('people whose destination is locked wait outside, and go in once it is unlocked', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    sim.doorAction('door-F1-N2', 'lock'); // group 0's next room
    // 64 people through one 2 m stair core: the last of the other groups sit down 140-180 s after
    // the change, depending on the seed.
    run(sim, SWAP_AT + 180 - sim.clock.time);
    expect(sim.scheduleStats!.atSlot).toBe(48); // the other three groups
    expect(sim.scheduleStats!.travelling).toBe(16); // group 0, waiting
    // ...in the corridor near the locked door, standing by a wall (either side), out of the way:
    // not in a neighbouring room, nor on the floor below, nor in the middle of the corridor.
    const door = sim.objects.doors[sim.objects.door('door-F1-N2')]!;
    const p = new Float64Array(3);
    const xs: number[] = [];
    let byWall = 0;
    for (let r = 0; r < 16; r++) {
      sim.backend.position(sim.agentOf(r), p);
      expect(Math.abs(p[1]! - door.position.y)).toBeLessThan(0.5);
      expect(Math.abs(p[2]!)).toBeLessThan(1.5);
      if (Math.abs(p[2]!) > 0.4) byWall++; // by a wall, not in the middle of the corridor
      expect(Math.abs(p[0]! - 6.7)).toBeLessThan(8); // near the door (x 6.7)
      xs.push(p[0]!);
    }
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(3); // spread along the walls, not a huddle
    // Most by a wall (people aren't perfect, and it's a snapshot of people still settling). The
    // stairwell door is 3 m along, and nobody waits in front of a throughway
    // (WAIT_PARAMS.throughwayClear), so that stretch of wall is out. Over seeds 1-8: 11-15 of
    // the 16 (mean 13.9; 13-16, mean 14.4, before the throughway clearance).
    expect(byWall).toBeGreaterThanOrEqual(11);
    sim.doorAction('door-F1-N2', 'unlock');
    run(sim, 120);
    expect(sim.scheduleStats!.atSlot).toBe(64);
    sim.dispose();
  }, 60_000);
});

registerMap('two-doors-glass', () => {
  const m = twoDoorRoom('closed');
  for (const d of m.doors ?? []) d.glass = true;
  return { ...m, id: 'two-doors-glass' };
});

describe('doors hide what is behind them', () => {
  it('a leaf blocks sight as far as it covers the doorway: shut, half open, wide open, glass, another floor', async () => {
    const sim = await Simulation.create(loadMap('two-doors-closed'), 1, { npcs: 0, crowd: 'crowdline' });
    const o = sim.objects;
    const w = o.door('west'); // in the wall x = -5, 1.6 m wide, centred on z = 0, hinged at z = -0.78
    // Shut: a line straight through the doorway is blocked.
    expect(o.blocksSight(-3, 0, 0, -8, 0)).toBe(true);
    // ...but not on another floor.
    expect(o.blocksSight(-3, 5, 0, -8, 0)).toBe(false);
    // Half open: the leaf stands diagonally into the room from the hinge, hiding the middle of
    // the doorway but not its far side.
    o.doorOpen[w] = 0.5;
    expect(o.blocksSight(-3, 0, 0, -8, 0)).toBe(true);
    expect(o.blocksSight(-3, 0, 0.6, -8, 0.6)).toBe(false);
    // Wide open: back against the hinge side, out of the way.
    o.doorOpen[w] = 1;
    expect(o.blocksSight(-3, 0, 0, -8, 0)).toBe(false);
    sim.dispose();
    const glass = await Simulation.create(loadMap('two-doors-glass'), 1, { npcs: 0, crowd: 'crowdline' });
    expect(glass.objects.blocksSight(-3, 0, 0, -8, 0)).toBe(false);
    glass.dispose();
  });

  it("someone can't see through a shut door until it opens, and doesn't glance at the player through it", async () => {
    const sim = await Simulation.create(loadMap('two-doors-closed'), 1, { npcs: 0, crowd: 'crowdline' });
    const b = sim.backend;
    const crowd = b as unknown as { lookYaw: Float64Array };
    const sees = (a: number, x: number, z: number) => (sim as unknown as { sees(a: number, x: number, z: number): boolean }).sees(a, x, z);
    // Someone inside the room, 2.4 m from the west door (too far to open it), as index 1 (every
    // third person doesn't glance on their own); index 0 is out of the way in a corner.
    b.add({ x: 3, y: 0, z: 3 }, 1.0);
    b.add({ x: -2.6, y: 0, z: 0 }, 1.0);
    // Both stand about where they are (with nowhere to be, they'd soon wander off somewhere;
    // pinned people don't glance at all).
    const linger = (sim as unknown as { linger: Float64Array }).linger;
    linger[0] = linger[1] = 1e9;
    b.setGlances?.(true);
    let glances = 0;
    const watch = (frames: number) => {
      for (let k = 0; k < frames; k++) {
        // The player outside, 2.2 m from the door: too far to open it.
        sim.viewer = { x: -7.2, y: 0, z: 0, yaw: 0, pitch: 0, fovY: 1, aspect: 1 };
        sim.player = { x: -7.2, y: 0, z: 0 };
        sim.step(SIM_DT);
        if (!Number.isNaN(crowd.lookYaw[1]!)) glances++;
      }
    };
    watch(45);
    expect(sim.objects.doorOpen[sim.objects.door('west')]).toBe(0);
    expect(sees(1, -7.2, 0)).toBe(false);
    expect(glances).toBe(0);
    sim.doorAction('west', 'toggle');
    watch(45);
    expect(sim.objects.doorOpen[sim.objects.door('west')]).toBe(1);
    expect(sees(1, -7.2, 0)).toBe(true);
    expect(glances).toBeGreaterThan(0);
    sim.dispose();
  });
});

describe('light switches', () => {
  it('lights switched off in an occupied room are turned back on by someone with the restoring role', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    sim.jump(SWAP_AT - 120);
    run(sim, 1);
    sim.lightAction('light-F0-N0', false);
    expect(sim.objects.lightOn[0]).toBe(0);
    let away = 0;
    run(sim, 40, () => {
      away = Math.max(away, 64 - sim.scheduleStats!.atSlot);
    });
    expect(sim.objects.lightOn[0]).toBe(1); // restored
    expect(away).toBe(1); // one person got up to do it...
    run(sim, 10);
    expect(sim.scheduleStats!.atSlot).toBe(64); // ...and went back to their seat
    sim.dispose();
  }, 30_000);
});
