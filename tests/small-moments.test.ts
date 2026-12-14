/**
 * Small moments (docs/engine/small-moments.md): trips, dropped shopping, running late, asking a
 * stranger, holding a door; helping and the bystander effect; spacing near the player by what
 * they've seen.
 */
import { appendFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { helpChance, MOMENT_PARAMS, PACER_PARAMS, SMALL_MOMENTS } from '../src/events/small-moments';
import { appearanceFor } from '../src/population/appearance';
import type { NpcRecord } from '../src/population/records';
import type { ScenarioInstance } from '../src/population/scenario';
import type { ScheduleBlock } from '../src/population/schedule';
import { SCENARIOS } from '../src/scenarios';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { MapBuilder, wallWithDoors } from '../src/world/builder';
import type { MapDef } from '../src/world/map';

/** What each run saw, for the sprint notes: MOMENTS_OUT=<file>. */
const log = (row: string) => process.env.MOMENTS_OUT && appendFileSync(process.env.MOMENTS_OUT, row + '\n');

describe('helping a stranger, by the numbers', () => {
  it('one passer-by on their own helps at the situation rate; with more watching, each helps a little less, and someone more often', () => {
    const b = MOMENT_PARAMS.bystander;
    expect(helpChance(0.5, 1, b)).toBe(0.5);
    expect(helpChance(0.5, 0, b)).toBe(0);
    // Fischer et al. 2011's effect sizes by number of others, as odds: about 0.45 with one other
    // and 0.29 with five or more (p1 0.5).
    expect(helpChance(0.5, 2, b)).toBeCloseTo(0.446, 2);
    expect(helpChance(0.5, 6, b)).toBeCloseTo(0.291, 2);
    expect(helpChance(0.5, 12, b)).toBe(helpChance(0.5, 6, b));
    for (let n = 2; n <= 12; n++) expect(helpChance(0.5, n, b)).toBeLessThanOrEqual(helpChance(0.5, n - 1, b));
    // Someone helps more often with more about (as in observed public events, Philpot et al. 2020).
    const any = (n: number) => 1 - Math.pow(1 - helpChance(0.5, n, b), n);
    expect(any(2)).toBeGreaterThan(any(1));
    for (let n = 2; n <= 12; n++) expect(any(n)).toBeGreaterThan(any(1));
    expect(any(6)).toBeGreaterThan(any(2));
  });
});

/** A street 120 m long between two walls, a shop with a shut door on its north side, kerbs along it. */
function streetMap(id: string): MapDef {
  const b = new MapBuilder();
  b.ground(70);
  wallWithDoors(b, 'x', -60, 60, -4, 0, 3.3, [[0, 1.6, 'shop', 'closed']]);
  wallWithDoors(b, 'x', -60, 60, 4, 0, 3.3);
  wallWithDoors(b, 'x', -5, 5, -10, 0, 3.3);
  wallWithDoors(b, 'z', -10, -4, -5, 0, 3.3);
  wallWithDoors(b, 'z', -10, -4, 5, 0, 3.3);
  b.place({ id: 'shop', name: 'Shop', kind: 'shop', rect: [-4.7, -9.7, 4.7, -4.3], y: 0, setting: 'service' });
  b.place({ id: 'west', name: 'West end', kind: 'outdoor', rect: [-58, -3.4, -46, 3.4], y: 0 });
  b.place({ id: 'east', name: 'East end', kind: 'outdoor', rect: [46, -3.4, 58, 3.4], y: 0 });
  for (let x = -40; x <= 40; x += 5) b.anchor('kerb', x, 0, 3);
  return b.build({ id, name: 'Street', description: 'test', spawn: { position: { x: 0, y: 0, z: 2 }, yaw: 0 }, scenario: id, setting: 'street' });
}

const base = (id: number, blocks: ScheduleBlock[], speed: number): NpcRecord => ({
  id,
  name: `npc ${id}`,
  role: 'test',
  appearance: appearanceFor(id),
  speed,
  age: 18 + ((id * 13) % 58),
  departure: [0, 0],
  schedule: { blocks },
});
const wander = (place: string) => ({ place, mode: 'wander' as const });

/** When the late ones leave (s), and when the first pair goes to the shop. */
const LATE = 250;
const SHOPPERS = 420;

function streetScenario(id: string, extra: Partial<ScenarioInstance> = {}): void {
  SCENARIOS[id] = {
    id,
    create(): ScenarioInstance {
      const records: NpcRecord[] = [];
      // Up and down the street, from 200 s: a leg of 102 m in 110 s (time enough), half with a bag.
      for (let i = 0; i < 120; i++) {
        const [a, b] = i % 2 === 0 ? ['west', 'east'] : ['east', 'west'];
        const blocks: ScheduleBlock[] = [];
        let end = 200 + ((i * 7) % 140);
        blocks.push({ start: 0, end, activity: wander(a) });
        for (let k = 1; end < 4000; k++) {
          const start = end + 110;
          end = start + 15;
          blocks.push({ start, end, activity: wander(k % 2 ? b : a) });
        }
        const r = base(records.length, blocks, 1.35 + (i % 7) * 0.05);
        if (i % 2 === 0) r.carry = i % 4 === 0 ? 'bag' : 'coffee';
        records.push(r);
      }
      // Late: due at the other end 45 s after leaving, a 100 m walk.
      for (let k = 0; k < 6; k++) {
        const leave = LATE + k * 6;
        records.push(base(records.length, [{ start: 0, end: leave, activity: wander(k % 2 ? 'east' : 'west') }, { start: leave + 45, end: 86400, activity: wander(k % 2 ? 'west' : 'east') }], 1.4));
      }
      // Into the shop in pairs, one a few metres behind the other, every minute and a half, due
      // when they get there (early, they'd wait outside the door).
      for (let k = 0; k < 12; k++) {
        const leave = SHOPPERS + Math.floor(k / 2) * 90;
        const from = Math.floor(k / 2) % 2 ? 'east' : 'west';
        records.push(base(records.length, [{ start: 0, end: leave, activity: wander(from) }, { start: leave + 40, end: 86400, activity: wander('shop') }], k % 2 ? 1.3 : 1.45));
      }
      return { name: 'street', start: 0, moments: [], periods: [], records, ...extra };
    },
  };
}
streetScenario('test-moments');
streetScenario('test-moments-paced', { smallMoments: true });

afterAll(() => {
  delete SCENARIOS['test-moments'];
  delete SCENARIOS['test-moments-paced'];
});

const PLAYER = { x: 0, y: 0, z: 2 };

function stand(sim: Simulation): void {
  sim.viewer = { ...PLAYER, yaw: 0, pitch: 0, fovY: 1, aspect: 1 };
  sim.player = { ...PLAYER };
}

describe('small moments play out near the player', () => {
  it('each in the catalogue: a trip, dropped shopping, running late, asking the way or for a photo, a door held', async () => {
    const sim = await Simulation.create(streetMap('test-moments'), 3, { npcs: 0, crowd: 'crowdline' });
    // The catalogue on request (the pacer is off in this scenario).
    for (const type of (await import('../src/events/small-moments')).momentTypes()) sim.director.register(type);
    sim.jump(LATE - 10);
    const outcomes: Record<string, string> = {};
    const entries: Record<string, (typeof sim.director.log)[number]> = {};
    const play = (id: string, by: number) => {
      // Asked for until it can be cast (up to 90 s), then played to the end.
      while (sim.clock.time < by && !sim.director.log.some((e) => e.type === id)) {
        if (!sim.director.waiting) sim.startEvent(id, { near: PLAYER });
        for (let k = 0; k < 30; k++) {
          stand(sim);
          sim.step(SIM_DT);
        }
      }
      const e = sim.director.log.find((x) => x.type === id);
      if (!e) return;
      while (e.end === null && sim.clock.time < by + 120) {
        stand(sim);
        sim.step(SIM_DT);
      }
      entries[id] = e;
      outcomes[id] = e.outcome ?? 'still going';
    };
    play('late', LATE + 120);
    play('trip-kerb', sim.clock.time + 60);
    play('drop-shopping', sim.clock.time + 60);
    play('ask-way', sim.clock.time + 60);
    play('ask-photo', sim.clock.time + 60);
    if (sim.clock.time < SHOPPERS + 60) sim.jump(SHOPPERS + 60);
    play('hold-door', SHOPPERS + 400);
    expect(outcomes).toMatchObject({
      late: expect.stringMatching(/^(made it|missed it)$/),
      'trip-kerb': expect.stringMatching(/^(caught themselves|asked if alright)$/),
      'drop-shopping': expect.stringMatching(/^(helped|picked it up alone)$/),
      'ask-way': expect.stringMatching(/^(helped|brushed off)$/),
      'ask-photo': expect.stringMatching(/^(helped|brushed off)$/),
      'hold-door': 'held',
    });
    for (const e of Object.values(entries)) {
      // Played out with bodies, in sight of the player, and the thing itself happened.
      expect(e.live).toBe(true);
      expect(e.data.happenedAt).toBeDefined();
      expect(Math.hypot(e.where!.x - PLAYER.x, e.where!.z - PLAYER.z)).toBeLessThan(MOMENT_PARAMS.castRange[1] + 2);
    }
    // Dropped shopping: someone carrying a bag; a trip at the kerb: by a kerb anchor.
    expect(sim.eventWorld.records[entries['drop-shopping']!.cast[0]!]!.carry).toBe('bag');
    const kerb = entries['trip-kerb']!.where!;
    expect(Math.abs(kerb.z - 3)).toBeLessThan(MOMENT_PARAMS.anchorRange + 0.5);
    // Asking: two people, strangers.
    expect(entries['ask-way']!.cast.length).toBe(2);
    // ...and what happened near the player is in the feed, by who it happened to (since the
    // jump to the shop: a jump clears the feed).
    const feed = sim.feed(60, 1e6, 40).map((f) => f.text);
    expect(feed.some((t) => t.endsWith('holds a door (held)'))).toBe(true);
    sim.dispose();
  }, 240_000);

  it('holding a door: only for people whose route goes through it, not past it', async () => {
    const sim = await Simulation.create(streetMap('test-moments'), 3, { npcs: 0, crowd: 'crowdline' });
    sim.jump(SHOPPERS + 60);
    // The shop's doorway, 1.6 m wide in the wall at z = -4. People walking along the street pass
    // within a metre or two of it, with destinations beyond its line (the street's ends): a
    // destination beyond isn't enough.
    const through = (r: number) => sim.eventWorld.routeThrough!(r, -1, -4, 1, -4, 0);
    let walkers = 0;
    let shoppers = 0;
    for (let k = 0; k < 240; k++) {
      for (let s = 0; s < 15; s++) {
        stand(sim);
        sim.step(SIM_DT);
      }
      for (let r = 0; r < 126; r++) if (through(r) === true) walkers++;
      for (let r = 126; r < 138; r++) if (through(r) === true) shoppers++;
    }
    expect(walkers).toBe(0);
    expect(shoppers).toBeGreaterThan(20);
    sim.dispose();
  }, 120_000);
});

describe('spacing (R12)', () => {
  it('a minute or two apart near the player, the same one not again for five minutes, favouring what they have not seen', async () => {
    const sim = await Simulation.create(streetMap('test-moments-paced'), 4, { npcs: 0, crowd: 'crowdline' });
    const pacer = sim.moments!;
    expect(pacer).not.toBeNull();
    // The player has seen plenty of people tripping already today (anywhere or at a kerb: the same
    // kind of thing).
    pacer.seen.set('trip', 200);
    expect(pacer.chance('trip-kerb')).toBeLessThan(pacer.chance('ask-way') / 100);
    sim.jump(300);
    for (let k = 0; k < 25 * 60 * 30; k++) {
      stand(sim);
      sim.step(SIM_DT);
    }
    const started = pacer.started;
    const ids = new Set(started.map((s) => s.id));
    const ours = sim.director.log.filter((e) => SMALL_MOMENTS.some((m) => m.id === e.type));
    log(`25 minutes: ${started.length} moments, ${ids.size} ids; gaps ${started.slice(1).map((s, k) => Math.round(s.t - started[k]!.t)).join(', ')}`);
    log(`  ${ours.map((e) => `${e.type} (${e.outcome}${e.data.onlookers !== undefined ? `, ${String(e.data.onlookers)} watching` : ''})`).join('; ')}`);
    log(`  seen: ${[...pacer.seen].map(([k, v]) => `${k} ${Math.round(v)}`).join(', ')}`);
    // About one every one to two and a half minutes: 25 minutes gives 10 to 25.
    expect(started.length).toBeGreaterThanOrEqual(8);
    expect(ids.size).toBeGreaterThanOrEqual(4);
    for (let k = 1; k < started.length; k++) {
      expect(started[k]!.t - started[k - 1]!.t).toBeGreaterThanOrEqual(PACER_PARAMS.gap[0]);
      const before = started.slice(0, k).filter((s) => s.id === started[k]!.id).at(-1);
      if (before) expect(started[k]!.t - before.t).toBeGreaterThanOrEqual(PACER_PARAMS.again);
      // Never the same kind twice running (plenty of others can be cast on this street).
      const kind = (id: string) => SMALL_MOMENTS.find((m) => m.id === id)!.kind;
      expect(kind(started[k]!.id)).not.toBe(kind(started[k - 1]!.id));
    }
    // Never two at once near the player.
    for (let k = 1; k < ours.length; k++) expect(ours[k]!.start).toBeGreaterThanOrEqual(ours[k - 1]!.end ?? Infinity);
    // What they'd already seen wasn't picked; what they saw now counts (it was in sight).
    expect(ids.has('trip')).toBe(false);
    expect(ids.has('trip-kerb')).toBe(false);
    for (const id of ids) expect(pacer.seen.get(SMALL_MOMENTS.find((m) => m.id === id)!.kind) ?? 0).toBeGreaterThan(0);
    sim.dispose();
  }, 300_000);
});
