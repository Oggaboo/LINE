/**
 * Strangers on the street: walking pace, phones and hurry; glances; people who know each other;
 * looking where others look; people approaching passers-by; where people stand to take a call
 * (docs/engine/encounters.md).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { edgeDistance } from '../src/nav/navdata';
import { openingDistance } from '../src/nav/spaces';
import { appearanceFor } from '../src/population/appearance';
import { compilePlan } from '../src/population/plans';
import type { NpcRecord } from '../src/population/records';
import type { ScenarioInstance } from '../src/population/scenario';
import type { ScheduleBlock } from '../src/population/schedule';
import { SCENARIOS } from '../src/scenarios';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { ENCOUNTER_PARAMS, Familiarity, PLAYER, followChance } from '../src/social/encounters';
import { PACE_PARAMS, ageOf, hurryFor, textingFactor } from '../src/social/pace';
import type { SpeechLine } from '../src/social/speech';
import { MapBuilder, wallWithDoors } from '../src/world/builder';
import type { MapDef } from '../src/world/map';
import { loadMap } from '../src/world/maps';
import { registerFixture, SWAP_AT } from './fixtures/building';

registerFixture();

describe('pace, by the numbers', () => {
  it('texting slows people more the older they are (Alapatt et al. 2020)', () => {
    expect(textingFactor(25)).toBeCloseTo(0.89, 6);
    expect(textingFactor(45)).toBeCloseTo((0.83 + 0.74) / 2, 6);
    expect(textingFactor(80)).toBeCloseTo(0.7, 6);
    expect(textingFactor(10)).toBeCloseTo(0.89, 6);
    // An age for everyone, the same every run.
    expect(ageOf({ id: 7 })).toBe(ageOf({ id: 7 }));
    expect(ageOf({ id: 7, age: 33 })).toBe(33);
  });

  it('people walk faster only when they would be late, and never past hurryMax', () => {
    const p = { ...PACE_PARAMS, hurryMargin: 0 };
    expect(hurryFor(100, 100, 1.4, p)).toBe(1); // 71 s at their pace: time enough
    expect(hurryFor(100, 60, 1.4, p)).toBeCloseTo(100 / 60 / 1.4, 6);
    expect(hurryFor(100, 10, 1.4, p)).toBe(p.hurryMax);
    expect(hurryFor(100, -5, 1.4, p)).toBe(p.hurryMax);
    // A margin of -30 s: they don't bother until they'd be more than half a minute late.
    expect(hurryFor(100, 50, 1.4, { ...p, hurryMargin: -30 })).toBe(1);
  });
});

describe('looking where others look, by the numbers', () => {
  it('rises with the size of the group and levels off well below everyone (Gallup et al. 2012)', () => {
    const f = [1, 2, 5, 10, 15, 30, 60].map((n) => followChance(n));
    for (let k = 1; k < f.length; k++) expect(f[k]).toBeGreaterThan(f[k - 1]!);
    expect(f[0]).toBeCloseTo(0.042, 2);
    expect(f[4]).toBeCloseTo(0.49, 1);
    expect(f[6]).toBeLessThan(ENCOUNTER_PARAMS.follow.m);
    // Levelling off: the second fifteen add far less than the first.
    expect(f[5]! - f[4]!).toBeLessThan((f[4]! - f[0]!) / 2);
    expect(followChance(0)).toBe(0);
  });
});

describe('arrivals in waves', () => {
  it('people off a train take the last one that gets them in on time, then come up together', () => {
    const train = { first: 7 * 3600, every: 150, spread: [5, 50] as [number, number] };
    const offs: number[] = [];
    for (let k = 0; k < 200; k++) {
      const s = compilePlan(
        {
          steps: [
            { activity: { place: 'platform', mode: 'wander' }, departs: train },
            { activity: { place: 'desk', mode: 'wander' }, at: 8 * 3600 + 1800, flex: 600 },
          ],
          until: 10 * 3600,
        },
        { start: 7 * 3600, travel: () => 300, depart: 10, rng: new Rng(k + 1) },
      );
      const off = s.blocks[0]!.end;
      offs.push(off);
      // Off a train: a departure plus 5 to 50 s, never later than leaves time for the walk.
      const since = (off - train.first) % train.every;
      expect(since).toBeGreaterThanOrEqual(5 - 1e-6);
      expect(since).toBeLessThanOrEqual(50 + 1e-6);
      expect(off + 10 + 300).toBeLessThanOrEqual(s.blocks[1]!.start + 1e-6);
      // ...and the last such train: the one after would make them late.
      expect(off + train.every + 310).toBeGreaterThan(s.blocks[1]!.start);
    }
    // Waves: the times off a train bunch into a third of each 150 s.
    const bins = new Array(6).fill(0);
    for (const o of offs) bins[Math.floor(((o - train.first) % train.every) / 25)]++;
    expect(bins[0] + bins[1]).toBeGreaterThan(offs.length * 0.8);
  });
});

// ---- A street to walk down.

/**
 * A street 8 m wide and 120 m long between two walls, with a shop door in the north wall, people
 * walking up and down it, five people standing by the north wall looking up at something, and
 * someone with a clipboard.
 */
function streetMap(id: string, setting: string, scenario = 'test-street'): MapDef {
  const b = new MapBuilder();
  b.ground(70);
  wallWithDoors(b, 'x', -60, 60, -4, 0, 3.3, [[0, 1.6]]);
  wallWithDoors(b, 'x', -60, 60, 4, 0, 3.3);
  // The shop behind the door.
  wallWithDoors(b, 'x', -5, 5, -10, 0, 3.3);
  wallWithDoors(b, 'z', -10, -4, -5, 0, 3.3);
  wallWithDoors(b, 'z', -10, -4, 5, 0, 3.3);
  b.place({ id: 'shop', name: 'Shop', kind: 'shop', rect: [-4.7, -9.7, 4.7, -4.3], y: 0, setting: 'service' });
  b.place({ id: 'west', name: 'West end', kind: 'outdoor', rect: [-58, -3.4, -46, 3.4], y: 0 });
  b.place({ id: 'east', name: 'East end', kind: 'outdoor', rect: [46, -3.4, 58, 3.4], y: 0 });
  const watch = [0, 1, 2, 3, 4].map((k) => ({ position: { x: -22 + k * 0.9, y: 0, z: -3.1 }, yaw: Math.PI, kind: 'stand' as const }));
  b.place({ id: 'watch', name: 'By the wall', kind: 'outdoor', rect: [-23, -3.5, -17, -2.5], y: 0, slots: watch });
  b.place({ id: 'pitch', name: 'Mid-street', kind: 'outdoor', rect: [16, -2, 24, 2], y: 0 });
  return b.build({ id, name: 'Street', description: 'test', spawn: { position: { x: 0, y: 0, z: 30 }, yaw: 0 }, scenario, setting });
}

const WALKERS = 200;
/** A leg from one end to the other: 102 m, about 70 s at 1.5 m/s; the time given (s). */
const LEG = 110;
const DWELL = 15;
/** Walkers set off from 300 s; before that the street is left to the friends. */
const SHUTTLE = 300;
const FRIEND_PAIRS = 3;

const base = (id: number, blocks: ScheduleBlock[], speed = 1.5): NpcRecord => ({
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

function streetScenario(id: string, extra: Partial<ScenarioInstance> = {}): void {
  SCENARIOS[id] = {
    id,
    create(): ScenarioInstance {
      const records: NpcRecord[] = [];
      const relations: Array<[number, number, number]> = [];
      // Friends, in pairs from opposite ends, before anyone else sets off: three with time to
      // spare (due in 10 minutes) and three due at the other end in 100 s. A pair at a time, so
      // that they see each other first.
      for (let k = 0; k < FRIEND_PAIRS * 2; k++) {
        const leave = 10 + k * 40;
        const due = k < FRIEND_PAIRS ? leave + 600 : leave + 100;
        const a = records.length;
        records.push(base(a, [{ start: 0, end: leave, activity: wander('west') }, { start: due, end: 86400, activity: wander('east') }]));
        records.push(base(a + 1, [{ start: 0, end: leave, activity: wander('east') }, { start: due, end: 86400, activity: wander('west') }]));
        relations.push([a, a + 1, 0.6]);
      }
      // Walkers up and down the street: half start at each end.
      for (let i = 0; i < WALKERS; i++) {
        const [a, b] = i % 2 === 0 ? ['west', 'east'] : ['east', 'west'];
        const blocks: ScheduleBlock[] = [];
        let end = SHUTTLE + ((i * 7) % 140);
        blocks.push({ start: 0, end, activity: wander(a) });
        // A third have two minutes to spare (time to stop for a call).
        const leg = LEG + (i % 3 === 0 ? 120 : 0);
        for (let k = 1; end < 3000; k++) {
          const start = end + leg;
          end = start + DWELL;
          blocks.push({ start, end, activity: wander(k % 2 ? b : a) });
        }
        const r = base(records.length, blocks, 1.35 + (i % 7) * 0.05);
        // Some know each other: acquaintances (a club) and familiar strangers (the same bus).
        if (i % 10 === 0) r.circles = [`club-${(i / 10) % 4}`];
        if (i % 10 === 5) r.routines = [`bus-${((i - 5) / 10) % 4}`];
        records.push(r);
      }
      // Late: due at the other end 40 s after leaving, a 100 m walk, along a street that's still
      // quiet (in a crowd nobody can hurry much).
      for (let k = 0; k < 10; k++) {
        const leave = SHUTTLE - 45 + k * 4;
        records.push(base(records.length, [{ start: 0, end: leave, activity: wander('west') }, { start: leave + 40, end: 86400, activity: wander('east') }], 1.4 + k * 0.03));
      }
      // Watching something up on the north wall, all day.
      for (let k = 0; k < 5; k++) records.push(base(records.length, [{ start: 0, end: 86400, activity: { place: 'watch', mode: 'stand', slot: k } }]));
      // Someone with a clipboard, slowly about mid-street.
      const c = base(records.length, [{ start: 0, end: 86400, activity: wander('pitch') }], 0.55);
      c.approach = { lines: ['Got a minute for the canal?'], stop: 0.05 };
      records.push(c);
      return { name: 'street', start: 0, moments: [], periods: [], records, relations, encounters: { chat: 1, chatSeconds: [10, 20] }, ...extra };
    },
  };
}
streetScenario('test-street');
streetScenario('test-street-off', { pace: false, encounters: false });

afterAll(() => {
  delete SCENARIOS['test-street'];
  delete SCENARIOS['test-street-off'];
});

const FIRST_WATCHER = FRIEND_PAIRS * 4 + WALKERS + 10;

interface Run {
  sim: Simulation;
  lines: SpeechLine[];
  /** Per sample (each second), walking travellers: who, speed, phone, hurrying, where along the street. */
  walking: Array<{ r: number; v: number; phone: string; hurry: boolean; x: number; want: number }>;
  calls: number;
  standingCalls: Array<{ edge: number; door: number }>;
  chatted: Set<number>;
  /** The friends' phones: who was on theirs at each second (keyed second * 1000 + record). */
  friendPhones: Set<number>;
  ms: number;
}

async function walk(map: MapDef, seconds: number): Promise<Run> {
  const sim = await Simulation.create(map, 5, { npcs: 0, crowd: 'crowdline' });
  const w = sim.eventWorld;
  const nav = (sim as unknown as { navData: Parameters<typeof edgeDistance>[0] }).navData;
  const lines: SpeechLine[] = [];
  const seen = new WeakSet<SpeechLine>();
  const out: Run = { sim, lines, walking: [], calls: 0, standingCalls: [], chatted: new Set(), friendPhones: new Set(), ms: 0 };
  const v = new Float64Array(3);
  const p = new Float64Array(3);
  const d = new Float64Array(3);
  const still = new Map<number, number>();
  const t0 = performance.now();
  for (let k = 0; k < seconds * 30; k++) {
    sim.step(SIM_DT);
    if (k % 30 !== 0) continue;
    for (const l of sim.speech) {
      if (seen.has(l)) continue;
      seen.add(l);
      lines.push(l);
    }
    // The watchers keep looking up at the top of the wall.
    for (let r = FIRST_WATCHER; r < FIRST_WATCHER + 5; r++) {
      w.gesture(r, 'lookUp', 1.5);
      w.lookAt(r, -20, -4.5, 1.5);
    }
    if (!sim.pace) continue;
    for (let r = 0; r < FIRST_WATCHER; r++) {
      const chat = sim.encounters!.chattingWith(r);
      if (chat >= 0) out.chatted.add(r);
      const phone = sim.pace.phoneOf(r);
      if (r < FRIEND_PAIRS * 4 && phone !== 'none') out.friendPhones.add(Math.round(k / 30) * 1000 + r);
      if (w.isCasual?.(r)) {
        if (phone === 'call' && chat < 0 && sim.encounters!.describe(r) === '') {
          out.calls++;
          // Got there: still for three seconds running.
          if (w.velocityOf!(r, v) && Math.hypot(v[0]!, v[2]!) > 0.2) {
            still.delete(r);
            continue;
          }
          still.set(r, (still.get(r) ?? 0) + 1);
          if (still.get(r)! < 3) continue;
          w.positionOf(r, p);
          out.standingCalls.push({ edge: edgeDistance(nav, p[0]!, p[1]!, p[2]!, 5), door: openingDistance(nav.spaces!, p[0]!, p[1]!, p[2]!) });
        }
        continue;
      }
      if (!w.walking?.(r) || Number.isNaN(w.trip!(r, d)) || !w.velocityOf!(r, v)) continue;
      const s = Math.hypot(v[0]!, v[2]!);
      if (s < 0.3) continue;
      if (phone === 'call') out.calls++;
      w.positionOf(r, p);
      out.walking.push({ r, v: s, phone, hurry: sim.pace.isHurrying(r), x: p[0]!, want: sim.pace.paceOf(r) * w.records[r]!.speed });
    }
  }
  out.ms = (performance.now() - t0) / (seconds * 30);
  return out;
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1]!;
};

describe('strangers on the street', () => {
  let street: Run;
  let leisure: Run;
  const ready = (async () => {
    street = await walk(streetMap('test-street', 'street'), 900);
    leisure = await walk(streetMap('test-street-leisure', 'leisure'), 600);
  })();

  it('commuters walk at 1.4 to 1.7 m/s, a leisure street at 0.8 to 1.2', async () => {
    await ready;
    const free = (r: Run) => r.walking.filter((x) => x.phone === 'none' && !x.hurry).map((x) => x.v);
    expect(median(free(street))).toBeGreaterThan(1.35);
    expect(median(free(street))).toBeLessThan(1.7);
    expect(median(free(leisure))).toBeGreaterThan(0.8);
    expect(median(free(leisure))).toBeLessThan(1.2);
  }, 600_000);

  it('about 7% are texting and 6% on a call at any moment; texting slows them by about a fifth', async () => {
    await ready;
    const all = street.walking.length + street.standingCalls.length;
    const texting = street.walking.filter((x) => x.phone === 'text');
    expect(texting.length / street.walking.length).toBeGreaterThan(0.04);
    expect(texting.length / street.walking.length).toBeLessThan(0.11);
    expect(street.calls / all).toBeGreaterThan(0.03);
    expect(street.calls / all).toBeLessThan(0.1);
    // Speed against their own, texting or not (people not hurrying).
    const own = (r: number) => street.sim.eventWorld.records[r]!.speed;
    const rel = (ph: string) => street.walking.filter((x) => x.phone === ph && !x.hurry).map((x) => x.v / own(x.r));
    const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
    const ratio = mean(rel('text')) / mean(rel('none'));
    expect(ratio).toBeGreaterThan(0.72);
    expect(ratio).toBeLessThan(0.9);
  }, 600_000);

  it('the late walk faster, but nobody faster than 2 m/s', async () => {
    await ready;
    // The ten due 40 s after setting off on a 100 m walk, in the open street (not the crowd at
    // either end): as fast as they'll go.
    const first = FRIEND_PAIRS * 4 + WALKERS;
    const late = street.walking.filter((x) => x.r >= first && x.r < first + 10 && Math.abs(x.x) < 40);
    expect(late.length).toBeGreaterThan(20);
    expect(late.filter((x) => x.hurry).length).toBeGreaterThan(late.length * 0.6);
    const own = (r: number) => street.sim.eventWorld.records[r]!.speed;
    expect(median(late.map((x) => x.v / own(x.r)))).toBeGreaterThan(1.12);
    // A few others, held up, walk a little faster to make up the time.
    expect(street.walking.filter((x) => x.hurry && x.r < first).length).toBeLessThan(street.walking.length * 0.1);
    // Nobody sets out to walk faster than 2 m/s (stepping round someone, a moment faster).
    for (const x of street.walking) expect(x.want).toBeLessThanOrEqual(PACE_PARAMS.walkMax + 1e-6);
    const v = street.walking.map((x) => x.v).sort((a, b) => a - b);
    expect(v[Math.floor(v.length * 0.99)]).toBeLessThan(PACE_PARAMS.walkMax);
  }, 600_000);

  it('strangers glance from a distance, then look away as they pass: none, one, or a few looks', async () => {
    await ready;
    const e = street.sim.encounters!.stats;
    expect(e.strangers).toBeGreaterThan(1000);
    // Nobody glances at a stranger from closer than 2.4 m.
    expect(e.closeGlances).toBe(0);
    // No look: 15% of those paying attention; half the looks from people on the phone.
    const none = e.decided[0] / e.strangers;
    expect(none).toBeGreaterThan(0.12);
    expect(none).toBeLessThan(0.3);
    const looked = e.strangers - e.decided[0];
    const g = ENCOUNTER_PARAMS.glances;
    for (const k of [1, 2, 3] as const) expect(e.decided[k] / looked).toBeCloseTo(g[k] / (1 - g[0]), 1);
    // A leisure street: more looking about.
    const l = leisure.sim.encounters!.stats;
    expect(l.decided[0] / l.strangers).toBeLessThan(none * 0.6);
  }, 600_000);

  it("strangers never say hello; people who know each other do, and are answered", async () => {
    await ready;
    const w = street.sim.eventWorld;
    const hellos = street.lines.filter((l) => l.kind === 'hello' && l.to >= 0);
    expect(hellos.length).toBeGreaterThan(10);
    for (const l of hellos) expect(w.familiarity!(l.agent, l.to)).toBeGreaterThanOrEqual(Familiarity.Acquaintance);
    // Answered: the other says hello back within a few seconds.
    const between = (l: SpeechLine, m: SpeechLine) => m.agent === l.to && m.to === l.agent;
    let greetings = 0;
    let answered = 0;
    for (const l of hellos) {
      if (hellos.some((m) => between(l, m) && m.t <= l.t && l.t - m.t < 4 && m !== l)) continue; // a reply
      greetings++;
      if (hellos.some((m) => between(l, m) && m.t > l.t && m.t - l.t < 4)) answered++;
    }
    expect(greetings).toBeGreaterThan(5);
    expect(answered / greetings).toBeGreaterThan(0.8);
    const e = street.sim.encounters!.stats;
    expect(e.familiar).toBeGreaterThan(5); // the same faces off the same bus
    // ...and once is enough: met again, they only look.
    expect(e.again).toBeGreaterThan(0);
  }, 600_000);

  it('friends with time to spare stop to talk where they meet, then carry on; friends due soon wave and walk on', async () => {
    await ready;
    const w = street.sim.eventWorld;
    // Someone on their phone doesn't stop: a pair with time to spare stops unless one of them
    // was on theirs when they met (about one pair in four, at the street's phone shares).
    const onPhone = (r: number, t: number) => [-1, 0, 1].some((d) => street.friendPhones.has((Math.round(t) + d) * 1000 + r));
    let stopped = 0;
    for (let k = 0; k < FRIEND_PAIRS * 2; k++) {
      const a = k * 2;
      const b = a + 1;
      const spoke = street.lines.find((l) => (l.agent === a && l.to === b) || (l.agent === b && l.to === a));
      expect(spoke).toBeDefined();
      if (k < FRIEND_PAIRS) {
        expect(street.chatted.has(a)).toBe(street.chatted.has(b));
        if (street.chatted.has(a)) stopped++;
        else expect(onPhone(a, spoke!.t) || onPhone(b, spoke!.t)).toBe(true);
      } else expect(street.chatted.has(a)).toBe(false);
      // Everyone got where they were going.
      const p = new Float64Array(3);
      w.positionOf(a, p);
      expect(p[0]).toBeGreaterThan(44);
      w.positionOf(b, p);
      expect(p[0]).toBeLessThan(-44);
    }
    expect(stopped).toBeGreaterThanOrEqual(1);
    expect(street.lines.filter((l) => l.kind === 'chat').length).toBeGreaterThanOrEqual(stopped * 2);
  }, 600_000);

  it('passers-by look where a group is looking about as often as Gallup found, and a few stop', async () => {
    await ready;
    const e = street.sim.encounters!.stats;
    let passers = 0;
    let expected = 0;
    let looks = 0;
    for (const [n, c] of Object.entries(e.followPassers)) {
      passers += c;
      // People on the phone look half as much: about 7% of attention lost on average.
      expected += c * followChance(Number(n)) * 0.93;
      looks += e.followLooks[Number(n)] ?? 0;
    }
    expect(passers).toBeGreaterThan(100);
    expect(Math.abs(looks / passers - expected / passers)).toBeLessThan(0.08);
    expect(e.followStops).toBeGreaterThan(0);
    expect(e.followStops).toBeLessThan(looks * 0.35);
  }, 600_000);

  it('someone with a clipboard makes their pitch to people coming their way; most walk on', async () => {
    await ready;
    const e = street.sim.encounters!.stats;
    expect(e.pitches).toBeGreaterThan(20);
    expect(e.pitchStops / e.pitches).toBeLessThan(0.2);
    expect(street.lines.some((l) => l.kind === 'canvass')).toBe(true);
  }, 600_000);

  it('calls taken standing still are taken at the edge, not in a doorway', async () => {
    await ready;
    const s = [...street.standingCalls, ...leisure.standingCalls];
    expect(s.length).toBeGreaterThan(10);
    // At the wall (0.4 m in from the edge of the walkable floor), but for a few the crowd kept
    // from their spot; never in the doorway.
    expect(median(s.map((x) => x.edge))).toBeLessThan(0.8);
    expect(s.filter((x) => x.edge > 1.2).length).toBeLessThan(s.length * 0.1);
    for (const x of s) expect(x.door).toBeGreaterThan(1.5);
  }, 600_000);

  it('costs little: the same street with and without', async () => {
    await ready;
    const sim = await Simulation.create(streetMap('test-street-off', 'street', 'test-street-off'), 5, { npcs: 0, crowd: 'crowdline' });
    const until = 500;
    while (sim.clock.time < until - 100) sim.step(SIM_DT);
    const t0 = performance.now();
    while (sim.clock.time < until) sim.step(SIM_DT);
    const off = (performance.now() - t0) / (100 * 30);
    const on = await Simulation.create(streetMap('test-street-2', 'street'), 5, { npcs: 0, crowd: 'crowdline' });
    while (on.clock.time < until - 100) on.step(SIM_DT);
    const t1 = performance.now();
    while (on.clock.time < until) on.step(SIM_DT);
    const with_ = (performance.now() - t1) / (100 * 30);
    // Measured: about 0.5 ms a tick with, 0.4 without (222 people, all in full detail; three runs alone).
    expect(with_).toBeLessThan(off * 1.5 + 0.1);
    sim.dispose();
    on.dispose();
  }, 600_000);

  it('the same seed, the same street', async () => {
    const run = async () => {
      const sim = await Simulation.create(streetMap('test-street', 'street'), 9, { npcs: 0, crowd: 'crowdline' });
      while (sim.clock.time < SHUTTLE + 90) sim.step(SIM_DT);
      const p = new Float64Array(3);
      const pos: number[] = [];
      for (let r = 0; r < sim.agentCount; r += 7) {
        sim.eventWorld.positionOf(r, p);
        pos.push(Math.round(p[0]! * 1000), Math.round(p[2]! * 1000));
      }
      const out = { pos, stats: JSON.stringify(sim.encounters!.stats), lines: sim.speech.map((l) => `${l.t}:${l.agent}:${l.kind}`) };
      sim.dispose();
      return out;
    };
    const a = await run();
    const b = await run();
    expect(b).toEqual(a);
  }, 600_000);

  afterAll(() => {
    street?.sim.dispose();
    leisure?.sim.dispose();
  });
});

describe('the player', () => {
  // The fixture building's class change: people walk along the ground-floor corridor. The player
  // stands in the corridor (glanced at like anyone else), or in room F0-S1 behind its wall, more
  // than glanceFar from where its door can be seen through.
  for (const [where, at, seen] of [
    ['in the corridor', { x: 2, y: 0, z: 0.6 }, true],
    ['behind the wall', { x: 4, y: 0, z: -4 }, false],
  ] as const) {
    it(`people glance at the player ${where}${seen ? '' : ': never through the wall'}`, async () => {
      const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
      const S = sim as unknown as { encounters: { target: Int32Array } };
      let glances = 0;
      while (sim.clock.time < SWAP_AT + 60) {
        sim.viewer = { ...at, yaw: 0, pitch: 0, fovY: 1, aspect: 1 };
        sim.player = { ...at };
        sim.step(SIM_DT);
        for (let r = 0; r < 64; r++) if (S.encounters.target[r] === PLAYER) glances++;
      }
      if (seen) expect(glances).toBeGreaterThan(0);
      else expect(glances).toBe(0);
      sim.dispose();
    }, 120_000);
  }
});
