/**
 * Time: timed events, the sun, flights, things overhead, and jumping into the middle of people's
 * trips (docs/engine/time.md).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { appearanceFor } from '../src/population/appearance';
import { hm } from '../src/population/clock';
import type { NpcRecord } from '../src/population/records';
import type { ScenarioInstance } from '../src/population/scenario';
import { SCENARIOS } from '../src/scenarios';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { approach, arrivals, flightAttitude, flightPosition } from '../src/time/flights';
import { skyFor, sunPosition } from '../src/time/sun';
import { Timeline } from '../src/time/timeline';
import { Rng } from '../src/core/rng';
import { MapBuilder, wallWithDoors } from '../src/world/builder';
import type { MapDef } from '../src/world/map';

describe('timed events', () => {
  it('fire in time order however big the steps, repeat, and stop at their end', () => {
    const fired: string[] = [];
    const tl = new Timeline(100, [
      { id: 'b', at: 130, run: () => fired.push('b') },
      { id: 'a', at: 110, every: 20, until: 170, run: (t, n) => fired.push(`a${n}@${t}`) },
    ]);
    tl.advance(105);
    expect(fired).toEqual([]);
    tl.advance(200); // one big step: all of them, in order (at the same time, by id)
    expect(fired).toEqual(['a0@110', 'a1@130', 'b', 'a2@150', 'a3@170']);
    tl.advance(400);
    expect(fired.length).toBe(5);
  });

  it('fire the same at 1 tick a step as at 64', () => {
    const at = (dt: number) => {
      const out: number[] = [];
      const tl = new Timeline(0, [{ id: 'x', at: 7.5, every: 13, until: 300, run: (t) => out.push(t) }]);
      for (let t = 0; t <= 300; t += dt) tl.advance(t);
      tl.advance(300);
      return out;
    };
    expect(at(SIM_DT)).toEqual(at(SIM_DT * 64));
  });

  it("a jump skips what it passes, and nothing fires twice", () => {
    const fired: number[] = [];
    const tl = new Timeline(0, [{ id: 'bus', at: 60, every: 60, run: (t) => fired.push(t) }]);
    tl.advance(130);
    expect(fired).toEqual([60, 120]);
    tl.jumpTo(500);
    tl.advance(500);
    expect(fired).toEqual([60, 120]);
    tl.advance(540);
    expect(fired).toEqual([60, 120, 540]);
    tl.advance(540);
    expect(fired).toEqual([60, 120, 540]);
  });

  it('lists markers for a stretch of the day, leaving out unmarked ones', () => {
    const tl = new Timeline(0, [
      { id: 'shops', at: hm(9, 0), label: 'Shops open' },
      { id: 'tick', at: 0, every: 60, marker: false },
    ]);
    const m = tl.markers(hm(8, 0), hm(10, 0));
    expect(m.map((o) => o.label)).toEqual(['Shops open']);
  });
});

describe('the sun', () => {
  // London, 7 October, summer time (solar noon about 12:49).
  const london = { latitude: 51.5, dayOfYear: 280, noon: hm(12, 49) };

  it('is low in the east-south-east at 8:40 and highest at noon', () => {
    const morning = sunPosition(hm(8, 40), london);
    expect(morning.elevation).toBeGreaterThan(9);
    expect(morning.elevation).toBeLessThan(16);
    expect(morning.azimuth).toBeGreaterThan(105);
    expect(morning.azimuth).toBeLessThan(130);
    const noon = sunPosition(hm(12, 49), london);
    // 90 - latitude + declination (about -5.6 degrees early in October).
    expect(noon.elevation).toBeCloseTo(90 - 51.5 - 5.6, 0);
    expect(Math.abs(noon.azimuth - 180)).toBeLessThan(1);
    expect(sunPosition(hm(2, 0), london).elevation).toBeLessThan(-20);
  });

  it("points the light the map's way: east is +x unless the map turns north", () => {
    const s = sunPosition(hm(7, 30), { ...london });
    expect(s.x).toBeGreaterThan(0.5); // east
    const turned = sunPosition(hm(7, 30), { ...london, north: Math.PI });
    expect(turned.x).toBeLessThan(-0.5); // north is +z, so east is -x
    expect(Math.hypot(s.x, s.y, s.z)).toBeCloseTo(1, 6);
  });

  it('gives no direct light at night and full light by day', () => {
    expect(skyFor(-10).intensity).toBe(0);
    expect(skyFor(40).intensity).toBeCloseTo(2.4, 6);
    expect(skyFor(5).intensity).toBeGreaterThan(0);
  });
});

describe('flights', () => {
  it('pass over the point at the time and height asked, descending at 3 degrees', () => {
    const f = approach({ id: 'a', over: { x: 10, z: -20 }, at: hm(8, 41), height: 300, heading: Math.PI / 2 });
    const p = new Float64Array(3);
    expect(flightPosition(f, hm(8, 41), p)).toBe(true);
    expect(p[0]).toBeCloseTo(10, 6);
    expect(p[1]).toBeCloseTo(300, 6);
    expect(p[2]).toBeCloseTo(-20, 6);
    // A minute earlier: 4.5 km back along the path (heading -x, so +x of it) and 236 m higher.
    flightPosition(f, hm(8, 40), p);
    expect(p[0]).toBeCloseTo(10 + 4500, 3);
    expect(p[1]).toBeCloseTo(300 + 4500 * Math.tan((3 * Math.PI) / 180), 3);
    const att = flightAttitude(f);
    expect(att.yaw).toBeCloseTo(Math.PI / 2, 6);
    expect(att.pitch).toBeCloseTo((-3 * Math.PI) / 180, 6);
    // Off its path before and after.
    expect(flightPosition(f, hm(8, 30), p)).toBe(false);
    expect(flightPosition(f, hm(8, 45), p)).toBe(false);
  });

  it('arrive at a steady rate, give or take the jitter', () => {
    const fs = arrivals({ prefix: 'arr', first: hm(8, 20), every: 140, until: hm(9, 5), jitter: 20, rng: new Rng(3), over: { x: 0, z: 0 }, height: 300, heading: 0 });
    expect(fs.length).toBe(Math.floor((hm(9, 5) - hm(8, 20)) / 140) + 1);
    fs.forEach((f, k) => expect(Math.abs(f.overhead - (hm(8, 20) + k * 140))).toBeLessThanOrEqual(20));
    expect(new Set(fs.map((f) => f.id)).size).toBe(fs.length);
  });
});

/**
 * A walled office (a desk setting: indoors) beside open ground, and two places far apart along a
 * road for a walk.
 */
function skyMap(): MapDef {
  const b = new MapBuilder();
  b.ground(60);
  wallWithDoors(b, 'x', -10, 0, -10, 0, 3.3, [[-5, 1.6]]);
  wallWithDoors(b, 'x', -10, 0, 0, 0, 3.3);
  wallWithDoors(b, 'z', -10, 0, -10, 0, 3.3);
  wallWithDoors(b, 'z', -10, 0, 0, 0, 3.3);
  b.place({ id: 'office', name: 'Office', kind: 'office', rect: [-9.7, -9.7, -0.3, -0.3], y: 0, setting: 'workplace' });
  b.place({ id: 'yard', name: 'Yard', kind: 'outdoor', rect: [5, 5, 15, 15], y: 0 });
  b.place({ id: 'west', name: 'West end', kind: 'outdoor', rect: [-50, 30, -44, 36], y: 0 });
  b.place({ id: 'east', name: 'East end', kind: 'outdoor', rect: [44, 30, 50, 36], y: 0 });
  b.place({ id: 'kiosk', name: 'Kiosk', kind: 'outdoor', rect: [20, -5, 26, 1], y: 0, slots: [{ position: { x: 23, y: 0, z: -2 }, yaw: 0, kind: 'stand', tag: 'counter' }] });
  return b.build({ id: 'test-sky', name: 'Sky', description: 'test', spawn: { position: { x: 0, y: 0, z: 20 }, yaw: 0 }, scenario: 'test-sky' });
}

const rec = (id: number, blocks: NpcRecord['schedule'] extends infer S ? (S extends { blocks: infer B } ? B : never) : never): NpcRecord => ({
  id,
  name: `npc ${id}`,
  role: 'test',
  appearance: appearanceFor(id),
  speed: 1.4,
  departure: [0, 0],
  schedule: { blocks },
});

SCENARIOS['test-sky'] = {
  id: 'test-sky',
  create(): ScenarioInstance {
    const records: NpcRecord[] = [];
    const day = (place: string) => [{ start: 0, end: 86400, activity: { place, mode: 'wander' as const } }];
    for (let k = 0; k < 20; k++) records.push(rec(records.length, day('office')));
    for (let k = 0; k < 20; k++) records.push(rec(records.length, day('yard')));
    // Walkers: at the west end until 600, then at the east end (a 94 m walk); a gap for the walk, as a plan makes.
    for (let k = 0; k < 6; k++) {
      records.push(
        rec(records.length, [
          { start: 0, end: 600, activity: { place: 'west', mode: 'wander' } },
          { start: 680, end: 86400, activity: { place: 'east', mode: 'wander' } },
        ]),
      );
    }
    // A hand-over at the kiosk's counter: the first is served until 600 and takes 30 s to go;
    // the second is due at the counter at 610.
    const counter = { place: 'kiosk', mode: 'stand' as const, slot: 'counter' };
    records.push({ ...rec(records.length, [{ start: 0, end: 600, activity: counter }, { start: 650, end: 86400, activity: { place: 'yard', mode: 'wander' } }]), departure: [30, 30] });
    records.push(rec(records.length, [{ start: 0, end: 560, activity: { place: 'yard', mode: 'wander' } }, { start: 610, end: 86400, activity: counter }]));
    return {
      name: 'sky',
      start: 300,
      moments: [],
      periods: [],
      records,
      flights: [approach({ id: 'low', over: { x: 0, z: 0 }, at: 400, height: 250, heading: Math.PI / 2 })],
      behaviourPacks: ['aircraft'],
    };
  },
};

afterAll(() => {
  delete SCENARIOS['test-sky'];
});

const run = (sim: Simulation, until: number) => {
  while (sim.clock.time < until) sim.step(SIM_DT);
};

describe('things overhead', () => {
  it('a plane is noticed by some of the people outdoors and none indoors', async () => {
    const sim = await Simulation.create(skyMap(), 4, { npcs: 0, crowd: 'crowdline' });
    // What would happen, for everyone (not left to chance): only the yard and the walkers perceive it.
    const p = new Float64Array(3);
    const outdoors = [];
    for (let r = 0; r < sim.eventWorld.records.length; r++) {
      sim.eventWorld.positionOf(r, p);
      outdoors.push(sim.eventWorld.outdoors(p[0]!, p[1]!, p[2]!));
    }
    expect(outdoors.slice(0, 20).every((o) => !o)).toBe(true);
    expect(outdoors.slice(20).every((o) => o)).toBe(true);
    const looked = new Set<number>();
    while (sim.clock.time < 430) {
      sim.step(SIM_DT);
      for (let r = 0; r < sim.eventWorld.records.length; r++) if (sim.behaviours.explain(r)?.includes('plane-overhead')) looked.add(r);
    }
    expect(looked.size).toBeGreaterThan(0);
    expect([...looked].every((r) => r >= 20)).toBe(true);
    // The timed event fired once, and is on the scenario's list.
    expect(sim.timed.markers(0, 86400).map((m) => m.id)).toEqual(['flight:low']);
    sim.dispose();
  }, 60_000);

  it('the aircraft pack: a minority look up, more of the curious', async () => {
    const sim = await Simulation.create(skyMap(), 4, { npcs: 0, crowd: 'crowdline' });
    const prev = sim.previewStimulus({ kind: 'aircraft', x: 0, y: 0, z: 0, sky: true, loud: 0.9, tags: ['aircraft', 'sky'] });
    expect(prev.perceived).toBe(28); // the yard, the walkers and the kiosk, not the office
    expect(prev.byRule['plane-overhead'] ?? 0).toBeLessThan(28 * 0.5);
    sim.dispose();
  }, 60_000);
});

describe('jumping in time', () => {
  it('a jump into a hand-over: the one still there keeps the spot, the next waits beside it, then takes it', async () => {
    const sim = await Simulation.create(skyMap(), 4, { npcs: 0, crowd: 'crowdline' });
    sim.jump(615);
    const p = new Float64Array(3);
    const at = (r: number) => (sim.eventWorld.positionOf(r, p), Math.hypot(p[0]! - 23, p[2]! + 2));
    expect(at(46)).toBeLessThan(0.1); // still at the counter, leaving at 630
    expect(at(47)).toBeGreaterThan(0.5); // beside it
    expect(at(47)).toBeLessThan(1.5);
    run(sim, 660);
    expect(at(46)).toBeGreaterThan(1);
    expect(at(47)).toBeLessThan(0.1);
    sim.dispose();
  }, 60_000);

  it('a jump into a walk puts the walkers on the way, and they get there', async () => {
    const sim = await Simulation.create(skyMap(), 4, { npcs: 0, crowd: 'crowdline' });
    sim.jump(630); // 30 s into the walk
    const p = new Float64Array(3);
    const walkers = [40, 41, 42, 43, 44, 45];
    for (const r of walkers) {
      sim.eventWorld.positionOf(r, p);
      // On the way: well clear of both ends.
      expect(p[0]).toBeGreaterThan(-44);
      expect(p[0]).toBeLessThan(44);
    }
    run(sim, 720);
    for (const r of walkers) {
      sim.eventWorld.positionOf(r, p);
      expect(p[0]).toBeGreaterThan(43);
    }
    sim.dispose();
  }, 60_000);

  it('a jump to just after a change of block leaves people where they were, about to go', async () => {
    const sim = await Simulation.create(skyMap(), 4, { npcs: 0, crowd: 'crowdline' });
    // Departure is [0, 0] here, so give them a moment: jump to the instant the block ends.
    sim.jump(600);
    const p = new Float64Array(3);
    for (const r of [40, 41, 42]) {
      sim.eventWorld.positionOf(r, p);
      expect(p[0]).toBeLessThan(-40); // still at the west end
    }
    sim.dispose();
  }, 60_000);
});
