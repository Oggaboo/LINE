import { afterAll, describe, expect, it } from 'vitest';
import type { Rng } from '../src/core/rng';
import { appearanceFor } from '../src/population/appearance';
import { formatTime, hm, WorldClock } from '../src/population/clock';
import type { NpcRecord } from '../src/population/records';
import type { ScenarioInstance } from '../src/population/scenario';
import { blockAt, type ScheduleBlock } from '../src/population/schedule';
import { SCENARIOS } from '../src/scenarios';
import { AGENT_STRIDE, F_POSE, SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { MapBuilder, seating, wallWithDoors } from '../src/world/builder';
import type { MapDef } from '../src/world/map';

const run = (sim: Simulation, until: number) => {
  while (sim.clock.time < until) sim.step(SIM_DT);
};

describe('world clock', () => {
  it('formats and advances', () => {
    expect(hm(9, 45, 30)).toBe(35130);
    expect(formatTime(hm(9, 5, 7))).toBe('09:05:07');
    expect(formatTime(hm(23, 59) + 120, false)).toBe('00:01');
    const c = new WorldClock(hm(8, 0));
    for (let i = 0; i < 30; i++) c.advance(SIM_DT);
    expect(c.time).toBeCloseTo(hm(8, 0, 1), 9);
  });

  it('finds the block in effect (or the next one)', () => {
    const blocks: ScheduleBlock[] = [
      { start: 100, end: 200, activity: { place: 'a', mode: 'wander' } },
      { start: 200, end: 300, activity: { place: 'b', mode: 'wander' } },
    ];
    expect(blockAt(blocks, 50)).toBe(0);
    expect(blockAt(blocks, 199.9)).toBe(0);
    expect(blockAt(blocks, 200)).toBe(1);
    expect(blockAt(blocks, 300)).toBe(-1);
  });
});

/**
 * A room with one seat and a wait area, and a yard. "First" sits in the seat until 60 s and then
 * leaves slowly (20 s departure delay); "second" heads for the same seat at 60 s, arrives
 * before first has left, and must wait beside it.
 */
function seatSwapMap(): MapDef {
  const b = new MapBuilder();
  b.ground(30);
  b.place({
    id: 'room',
    name: 'Room',
    kind: 'room',
    rect: [-3, -3, 3, 3],
    y: 0,
    entry: { x: 0, y: 0, z: 2 },
    slots: [{ position: { x: 0, y: 0, z: 0 }, yaw: 0, kind: 'seat' }],
  });
  b.place({ id: 'yard', name: 'Yard', kind: 'outdoor', rect: [10, -4, 16, 4], y: 0 });
  return b.build({
    id: 'test-seat-swap',
    name: 'Seat swap',
    description: 'test',
    spawn: { position: { x: -10, y: 0, z: 0 }, yaw: 0 },
    scenario: 'test-seat-swap',
  });
}

const record = (id: number, departure: [number, number], blocks: ScheduleBlock[], home: string): NpcRecord => ({
  id,
  name: `npc ${id}`,
  role: 'test',
  appearance: appearanceFor(id),
  speed: 1.4,
  departure,
  schedule: { blocks },
  home,
});

SCENARIOS['test-seat-swap'] = {
  id: 'test-seat-swap',
  create(_map: MapDef, _rng: Rng): ScenarioInstance {
    const room = { place: 'room', mode: 'seat' as const, slot: 0 };
    const yard = { place: 'yard', mode: 'wander' as const };
    return {
      name: 'seat swap',
      start: 30,
      moments: [],
      periods: [],
      records: [
        record(0, [20, 20], [{ start: 0, end: 60, activity: room }, { start: 60, end: 86400, activity: yard }], 'room'),
        record(1, [0, 0], [{ start: 0, end: 60, activity: yard }, { start: 60, end: 86400, activity: room }], 'yard'),
      ],
    };
  },
};
/**
 * Two rooms facing each other across a 3 m corridor, doors 3 m apart, nine seats each. At 60 s
 * the two groups swap rooms: the "let them out first" queues on both sides must not wait on
 * each other.
 */
function roomSwapMap(): MapDef {
  const b = new MapBuilder();
  b.ground(25);
  for (const s of [1, -1]) {
    wallWithDoors(b, 'x', -5, 5, s * 1.5, 0, 3.3, [[-3, 1.6]]);
    wallWithDoors(b, 'x', -5, 5, s * 8, 0, 3.3);
    wallWithDoors(b, 'z', Math.min(s * 1.5, s * 8), Math.max(s * 1.5, s * 8), -5, 0, 3.3);
    wallWithDoors(b, 'z', Math.min(s * 1.5, s * 8), Math.max(s * 1.5, s * 8), 5, 0, 3.3);
    const seats = seating(b, { x: -1.5, z: s * 4, y: 0, cols: 3, rows: 3, colPitch: 2.1, rowPitch: s * 1.2, facing: '+x' });
    b.place({
      id: s > 0 ? 'north' : 'south',
      name: s > 0 ? 'North' : 'South',
      kind: 'room',
      rect: s > 0 ? [-4.7, 1.8, 4.7, 7.7] : [-4.7, -7.7, 4.7, -1.8],
      y: 0,
      entry: { x: -3, y: 0, z: s * 2.6 },
      slots: seats,
    });
  }
  return b.build({
    id: 'test-room-swap',
    name: 'Room swap',
    description: 'test',
    spawn: { position: { x: -12, y: 0, z: 0 }, yaw: 0 },
    scenario: 'test-room-swap',
  });
}

SCENARIOS['test-room-swap'] = {
  id: 'test-room-swap',
  create(): ScenarioInstance {
    const records: NpcRecord[] = [];
    for (const [from, to] of [['north', 'south'], ['south', 'north']] as const) {
      for (let k = 0; k < 9; k++) {
        const id = records.length;
        const seat = (place: string) => ({ place, mode: 'seat' as const, slot: k });
        records.push(record(id, [0, 15], [{ start: 0, end: 60, activity: seat(from) }, { start: 60, end: 86400, activity: seat(to) }], from));
      }
    }
    return { name: 'room swap', start: 50, moments: [], periods: [], records };
  },
};

afterAll(() => {
  delete SCENARIOS['test-seat-swap'];
  delete SCENARIOS['test-room-swap'];
});

describe('schedules and slots', () => {
  it('a seat changes hands: the next user waits beside it until the last one has gone', async () => {
    const sim = await Simulation.create(seatSwapMap(), 1, { npcs: 0, crowd: 'crowdline' });
    const pos = new Float64Array(3);
    const pose = (i: number) => sim.writeSnapshot()[i * AGENT_STRIDE + F_POSE]!;
    run(sim, 59);
    expect(sim.scheduleStats!.atSlot).toBe(1);
    expect(pose(0)).toBeGreaterThan(0.99); // first is seated

    // Second walks over (about 11 m) while first is still sitting out its departure delay.
    run(sim, 76);
    expect(pose(0)).toBeGreaterThan(0.99);
    sim.backend.position(1, pos);
    expect(Math.hypot(pos[0]!, pos[2]!)).toBeLessThan(2.5); // beside the seat, not on it
    expect(pose(1)).toBe(0);

    // First gets up at 80 s and leaves; second sits down.
    run(sim, 95);
    sim.backend.position(0, pos);
    expect(Math.hypot(pos[0]!, pos[2]!)).toBeGreaterThan(1);
    sim.backend.position(1, pos);
    expect(Math.hypot(pos[0]!, pos[2]!)).toBeLessThan(0.1);
    expect(pose(1)).toBeGreaterThan(0.99);
    sim.dispose();
  });

  it('two groups swap facing rooms without the doorway queues waiting on each other', async () => {
    const sim = await Simulation.create(roomSwapMap(), 1, { npcs: 0, crowd: 'crowdline' });
    run(sim, 59);
    expect(sim.scheduleStats!.atSlot).toBe(18);
    run(sim, 75);
    expect(sim.scheduleStats!.atSlot).toBeLessThan(18); // on the move
    run(sim, 180);
    expect(sim.scheduleStats!.atSlot).toBe(18);
    sim.dispose();
  });

});
