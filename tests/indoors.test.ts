/**
 * Out of sight indoors (PlaceDef.hidden): two buildings whose insides aren't built, one with
 * stairs behind its front door and one with a lift. People living in one walk out to a square at
 * 60 s; people in the square go into the other at the same time.
 */
import { describe, expect, it } from 'vitest';
import type { Viewer } from '../src/population/lod';
import { appearanceFor } from '../src/population/appearance';
import type { NpcRecord } from '../src/population/records';
import { registerScenario } from '../src/scenarios';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { entrance, MapBuilder, type Rect } from '../src/world/builder';
import { loadMap, registerMap } from '../src/world/maps';

const A_DOOR = { x: -9, z: 0 };
const B_DOOR = { x: 9, z: 0 };
const N = 8;

registerMap('indoors', () => {
  const b = new MapBuilder();
  b.ground(40);
  // Two buildings north of a pavement (z < 0 is outside), each with its way in on the front.
  const A: Rect = [-15, 0, -3, 10];
  const B: Rect = [3, 0, 15, 10];
  const a = entrance(b, { id: 'a-stairs', name: 'A, the stairs', axis: 'x', at: 0, inward: 1, centre: A_DOOR.x, y: 0, kind: 'stairs', top: 12 });
  const l = entrance(b, { id: 'b-lift', name: 'B, the lift', axis: 'x', at: 0, inward: 1, centre: B_DOOR.x, y: 0, kind: 'lift', top: 15 });
  b.slab(A, [a.hole], 12, 12, 'wall');
  b.slab(B, [l.hole], 15, 15, 'wall');
  b.building({ id: 'a', name: 'A', use: 'flats', rect: A, floors: 4, entrances: ['a-stairs'] });
  b.building({ id: 'b', name: 'B', use: 'offices', rect: B, floors: 5, entrances: ['b-lift'], lift: true });
  b.place({ id: 'square', name: 'Square', kind: 'outdoor', rect: [-10, -16, 10, -9], y: 0, passage: true });
  // Two spots along the pavement, for someone walking past A's door.
  b.place({ id: 'west', name: 'West', kind: 'outdoor', rect: [-17, -1.4, -16, -0.6], y: 0, passage: true });
  b.place({ id: 'east', name: 'East', kind: 'outdoor', rect: [-2, -1.4, -1, -0.6], y: 0, passage: true });
  return b.build({ id: 'indoors', name: 'Indoors', description: 'test', spawn: { position: { x: 0, y: 0, z: -20 }, yaw: 0 }, scenario: 'indoors' });
});

registerScenario({
  id: 'indoors',
  create(_map, rng) {
    const records: NpcRecord[] = [];
    const add = (role: string, blocks: Array<[number, number, string]>) => {
      const id = records.length;
      records.push({ id, name: `${role}${id}`, role, appearance: appearanceFor(id), speed: rng.range(1.2, 1.5), departure: [0, 8], schedule: { blocks: blocks.map(([start, end, place]) => ({ start, end, activity: { place, mode: 'wander' } })) } });
    };
    for (let k = 0; k < N; k++) add('resident', [[0, 60, 'a-stairs'], [60, 86400, 'square']]);
    for (let k = 0; k < N; k++) add('worker', [[0, 60, 'square'], [60, 86400, 'b-lift']]);
    // Walks along the pavement past A's door, early on (while nobody's coming out of it).
    add('passer', [[0, 12, 'west'], [12, 86400, 'east']]);
    return { name: 'Indoors', records, start: 10, moments: [], periods: [] };
  },
});

const residents = Array.from({ length: N }, (_, k) => k);
const workers = Array.from({ length: N }, (_, k) => N + k);
const PASSER = 2 * N;

const run = (sim: Simulation, until: number, each?: () => void) => {
  while (sim.clock.time < until) {
    sim.step(SIM_DT);
    each?.();
  }
};

describe('out of sight indoors', () => {
  it('people indoors have no body; they come out of the door when they leave and vanish into the lift when they arrive', async () => {
    const sim = await Simulation.create(loadMap('indoors'), 1, { npcs: 0, crowd: 'crowdline' });
    const p = new Float64Array(3);
    const doorA = sim.objects.door('a-stairs-door');
    const doorB = sim.objects.door('b-lift-door');
    for (const r of residents) {
      expect(sim.indoors(r)).toBe(true);
      expect(sim.agentOf(r)).toBe(-1);
    }
    for (const r of workers) expect(sim.agentOf(r)).toBeGreaterThanOrEqual(0);
    // Walking past A's front door along the pavement doesn't open it.
    let openForPasser = 0;
    run(sim, 40, () => {
      if (sim.objects.doorOpen[doorA]! > 0) openForPasser++;
    });
    sim.backend.position(sim.agentOf(PASSER), p);
    expect(p[0]!).toBeGreaterThan(-4); // walked past
    expect(openForPasser).toBe(0);
    // At 60 s they come out: each gets a body just inside the door and walks out.
    const firstAt = new Map<number, number>();
    let doorOpened = false;
    run(sim, 160, () => {
      if (sim.objects.doorOpen[doorA]! > 0.5) doorOpened = true;
      for (const r of residents) {
        if (firstAt.has(r) || sim.agentOf(r) < 0) continue;
        sim.backend.position(sim.agentOf(r), p);
        firstAt.set(r, Math.hypot(p[0]! - A_DOOR.x, p[2]! - A_DOOR.z));
      }
    });
    expect(doorOpened).toBe(true);
    expect(firstAt.size).toBe(N);
    for (const d of firstAt.values()) expect(d).toBeLessThan(3);
    for (const r of residents) {
      expect(sim.indoors(r)).toBe(false);
      sim.backend.position(sim.agentOf(r), p);
      expect(p[2]!).toBeLessThan(-8); // in the square
    }
    // The workers went into the lift and are gone; its doors have shut behind them.
    run(sim, 200);
    for (const r of workers) {
      expect(sim.indoors(r)).toBe(true);
      expect(sim.agentOf(r)).toBe(-1);
    }
    expect(sim.objects.doorOpen[doorB]).toBe(0);
    expect(sim.objects.doorOpen[doorA]).toBe(0);
    sim.dispose();
  }, 120_000);

  it('nobody appears in an open doorway in view: they come out once the door has shut', async () => {
    const sim = await Simulation.create(loadMap('indoors'), 2, { npcs: 0, crowd: 'crowdline' });
    // Standing in front of A, looking at its door from 6 m.
    const v: Viewer = { x: A_DOOR.x, y: 0, z: -6, yaw: Math.PI, pitch: 0, fovY: (75 * Math.PI) / 180, aspect: 16 / 9 };
    sim.viewer = v;
    run(sim, 55);
    sim.doorAction('a-stairs-door', 'toggle'); // propped open
    run(sim, 90);
    for (const r of residents) {
      expect(sim.indoors(r)).toBe(true);
      expect(sim.agentOf(r)).toBe(-1);
    }
    sim.doorAction('a-stairs-door', 'toggle'); // shut again: they come down
    // ...and, though in view, get their bodies at the door as they come out of it.
    const p = new Float64Array(3);
    const firstAt = new Map<number, number>();
    run(sim, 130, () => {
      for (const r of residents) {
        if (firstAt.has(r) || sim.agentOf(r) < 0) continue;
        sim.backend.position(sim.agentOf(r), p);
        firstAt.set(r, Math.hypot(p[0]! - A_DOOR.x, p[2]! - A_DOOR.z));
      }
    });
    for (const r of residents) expect(sim.indoors(r)).toBe(false);
    expect(firstAt.size).toBe(N);
    for (const d of firstAt.values()) expect(d).toBeLessThan(3);
    sim.dispose();
  }, 120_000);

  it('nobody stops to stand in the way in to a building: standing spots are never inside it', async () => {
    const sim = await Simulation.create(loadMap('indoors'), 1, { npcs: 0, crowd: 'crowdline' });
    const out = new Float64Array(4);
    // A's way in: 2.4 m wide, 2.6 m deep, behind its door at z = 0 (stairs; see entrance()).
    const inRoom = (x: number, z: number) => Math.abs(x - A_DOOR.x) < 1.2 && z > -0.1 && z < 2.7;
    // From in the doorway and from just inside, the back of the room is the nearest edge clear of
    // the door; it is never offered.
    for (const z of [0.2, 0.6, 1.0, 1.4]) {
      if (sim.standingSpot(A_DOOR.x, 0, z, 6, out)) expect(inRoom(out[0]!, out[2]!), `from z ${z}: ${out[0]!.toFixed(2)}, ${out[2]!.toFixed(2)}`).toBe(false);
    }
    // From the pavement in front of the door there's still a spot, along the front, outside.
    expect(sim.standingSpot(A_DOOR.x, 0, -1, 6, out)).toBe(true);
    expect(inRoom(out[0]!, out[2]!)).toBe(false);
    expect(out[2]!).toBeLessThan(0);
    sim.dispose();
  }, 60_000);
});
