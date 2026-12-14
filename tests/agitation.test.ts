/**
 * Annoyance and how it escalates (docs/engine/agitation.md), against what's known:
 *  - someone sat next to on an otherwise empty bench closes up and, often, leaves (Felipe and
 *    Sommer 1966: about a third within two minutes, none of the people left alone); hardly
 *    anyone says anything about it;
 *  - people stared at leave sooner (Ellsworth, Carlsmith and Henson 1972);
 *  - most confrontations stop at words: a push is far rarer than a remark;
 *  - quiet places need more before anyone speaks up;
 *  - a uniform is put up with (Bickman 1974: the direction, not the size);
 *  - a weapon in view: people get away, or put their hands up;
 *  - friends back each other up; an apology takes the heat out of it;
 *  - the labels and the feed say who is annoyed with the player, and why.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { appearanceFor } from '../src/population/appearance';
import { personalityOf, type NpcRecord, type Personality } from '../src/population/records';
import type { ScenarioInstance } from '../src/population/scenario';
import { SCENARIOS } from '../src/scenarios';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { AGITATION_LADDER, AGITATION_NAMES, AGITATION_PARAMS, AGITATION_PLAYER, Agitation } from '../src/social/agitation';
import { compile } from '../src/social/expr';
import type { SpeechLine } from '../src/social/speech';
import { MapBuilder } from '../src/world/builder';
import type { MapDef, SlotDef } from '../src/world/map';

// ---- A square of benches, each well apart from the next.

const PITCH = 12;
const SIDE = 6;
const N = SIDE * SIDE;
const seatAt = (k: number) => ({ x: -30 + (k % SIDE) * PITCH, y: 0, z: -30 + Math.floor(k / SIDE) * PITCH });
const made: string[] = [];
afterAll(() => {
  for (const id of made) delete SCENARIOS[id];
});

type Activity = NonNullable<NpcRecord['schedule']>['blocks'][number]['activity'];
function person(id: number, activity: Activity, extra: Partial<NpcRecord> = {}): NpcRecord {
  return { id, name: `npc ${id}`, role: 'test', appearance: appearanceFor(id), speed: 1.4, departure: [0, 0], schedule: { blocks: [{ start: 0, end: 86400, activity }] }, ...extra };
}

/** One seat on each bench (facing -z), one person on each, all day; the square has `setting`. */
function benches(id: string, setting: string): MapDef {
  const b = new MapBuilder();
  b.ground(45);
  const slots: SlotDef[] = [];
  for (let k = 0; k < N; k++) slots.push({ position: seatAt(k), yaw: 0, kind: 'seat' });
  b.place({ id: 'square', name: 'Square', kind: 'outdoor', rect: [-36, -36, 36, 36], y: 0, slots, setting });
  SCENARIOS[id] = {
    id,
    create(): ScenarioInstance {
      const records: NpcRecord[] = [];
      for (let k = 0; k < N; k++) records.push(person(k, { place: 'square', mode: 'seat', slot: k }));
      return { name: id, start: 0, moments: [], periods: [], records };
    },
  };
  made.push(id);
  return b.build({ id, name: id, description: 'test', spawn: { position: { x: 0, y: 0, z: 40 }, yaw: 0 }, scenario: id, setting });
}

/**
 * Where the player is during a trial, from the person's seat: beside them (close: 0.65 m
 * between centres, looking at the ground ahead), 3 m along (apart), 3 m in front looking at
 * their face (stare) or away (look away), 1 m in front looking at them after a shove (shove),
 * 1.3 m in front staring (glare), or 4 m in front with a raised bat (bat).
 */
type How = 'close' | 'apart' | 'stare' | 'look away' | 'shove' | 'bat' | 'glare';

function spot(how: How, s: { x: number; z: number }) {
  switch (how) {
    case 'close':
      return { x: s.x + 0.65, y: 0, z: s.z, yaw: 0, pitch: -1.2 };
    case 'apart':
      return { x: s.x + 3, y: 0, z: s.z, yaw: 0, pitch: -1.2 };
    case 'stare':
      return { x: s.x, y: 0, z: s.z - 3, yaw: Math.PI, pitch: -0.13 };
    case 'look away':
      return { x: s.x, y: 0, z: s.z - 3, yaw: 0, pitch: 0 };
    case 'shove':
      return { x: s.x, y: 0, z: s.z - 1, yaw: Math.PI, pitch: -0.35 };
    case 'bat':
      return { x: s.x, y: 0, z: s.z - 4, yaw: Math.PI, pitch: -0.1 };
    case 'glare':
      return { x: s.x, y: 0, z: s.z - 1.3, yaw: Math.PI, pitch: -0.3 };
  }
}

interface Trial {
  r: number;
  /** Seconds into the trial they first got 1.5 m from their seat, or NaN. */
  left: number;
  acts: string[];
  level: number;
  fear: number;
}

/** The player goes to each person in turn and does `how` for `seconds`. */
async function trials(map: MapDef, how: How, seconds: number, opts: { wear?: string; seed?: number; only?: number } = {}) {
  const sim = await Simulation.create(map, opts.seed ?? 3, { npcs: 0, crowd: 'crowdline' });
  if (opts.wear) sim.setPlayerSignals({ wear: opts.wear });
  if (how === 'bat') sim.setPlayerSignals({ carry: 'bat', raised: true });
  const w = sim.eventWorld;
  const ag = sim.agitation!;
  const p = new Float64Array(3);
  const lines: SpeechLine[] = [];
  const seen = new WeakSet<SpeechLine>();
  for (let k = 0; k < 30; k++) sim.step(SIM_DT);
  const out: Trial[] = [];
  for (let r = 0; r < (opts.only ?? N); r++) {
    const s = seatAt(r);
    const at = spot(how, s);
    const before = { ...ag.stats.acts };
    const trial: Trial = { r, left: NaN, acts: [], level: 0, fear: 0 };
    for (let k = 0; k < seconds * 30; k++) {
      sim.player = { x: at.x, y: at.y, z: at.z };
      sim.viewer = { ...at, fovY: 1, aspect: 1 };
      sim.step(SIM_DT);
      if (how === 'shove' && k === 15) sim.playerAct(r, 'alt');
      if (k % 15 !== 0) continue;
      for (const l of sim.speech) if (!seen.has(l)) (seen.add(l), lines.push(l));
      trial.level = Math.max(trial.level, ag.levelOf(r));
      trial.fear = Math.max(trial.fear, sim.behaviours.moodOf(r).fear);
      w.positionOf(r, p);
      if (Number.isNaN(trial.left) && Math.hypot(p[0]! - s.x, p[2]! - s.z) > 1.5) trial.left = k / 30;
    }
    for (const [id, c] of Object.entries(ag.stats.acts)) for (let j = before[id] ?? 0; j < c; j++) trial.acts.push(id);
    out.push(trial);
    // Off to the next bench, well out of the way first.
    for (let k = 0; k < 30; k++) {
      sim.player = { x: s.x + PITCH / 2, y: 0, z: s.z + PITCH / 2 };
      sim.viewer = { ...sim.player, yaw: 0, pitch: -1.2, fovY: 1, aspect: 1 };
      sim.step(SIM_DT);
    }
  }
  return { sim, trials: out, stats: ag.stats, lines };
}
type Trials = Awaited<ReturnType<typeof trials>>;

const share = (ts: Trial[], f: (t: Trial) => boolean) => ts.filter(f).length / ts.length;
const leftWithin = (s: number) => (t: Trial) => !Number.isNaN(t.left) && t.left <= s;
const WORDS = ['say something', 'confront', 'tell them', 'warn', 'tell them to put it down'];
const said = (t: Trial) => t.acts.some((a) => WORDS.includes(a));
const count = (ts: Trials, ids: string[]) => ids.reduce((n, id) => n + (ts.stats.acts[id] ?? 0), 0);

describe('the ladder', () => {
  it('compiles, and a broken option is named', () => {
    const ag = new Agitation(1, { next: () => 0.5 } as never, { behaviours: {} as never, busy: () => false, opinion: () => 0, playerView: () => null });
    expect(ag.params.rungs).toEqual(AGITATION_PARAMS.rungs);
    for (const o of AGITATION_LADDER) {
      if (o.if) compile(o.if, AGITATION_NAMES);
      compile(o.weight, AGITATION_NAMES);
    }
    expect(() => ag.setLadder([{ id: 'bad', rung: 1, weight: 'nonsense + 1', do: 'look 1' }])).toThrow(/bad/);
    // From the confrontation on, there's always a way out: leaving is never ruled out.
    for (let rung = 3; rung <= 5; rung++) expect(AGITATION_LADDER.some((o) => o.rung === rung && !o.if && o.ends === 'leave')).toBe(true);
  });

  it("the default ladder doesn't use age (no measured effect to give it); a ladder that adds `older` can", () => {
    const compiled = (ladder: typeof AGITATION_LADDER) => ladder.map((o) => ({ ...o, when: o.if ? compile(o.if, AGITATION_NAMES) : null, score: compile(o.weight, AGITATION_NAMES) }));
    /** The chance of `id` at its rung, averaged over 1,000 people, shoved while standing by a stranger. */
    const chance = (ladder: ReturnType<typeof compiled>, id: string, older: number) => {
      const rung = ladder.find((o) => o.id === id)!.rung;
      let sum = 0;
      for (let r = 0; r < 1000; r++) {
        const p = personalityOf({ id: r });
        const env: Record<string, number> = { ...p, fear: 0.1, anger: 0.4, level: rung, distance: 1.2, walking: 0, seated: 0, authority: 0, older, staff: 0, uniform: 0, threat: 0, backing: 0, voice: 1, opinion: 0, player: 1, random: 0.5 };
        for (const c of ['stare', 'close', 'follow', 'bump', 'shove', 'film', 'block', 'threat', 'backing', 'shout']) env[`by_${c}`] = c === 'shove' ? 1 : 0;
        const here = ladder.filter((o) => o.rung === rung && (!o.when || o.when(env) !== 0));
        const w = here.map((o) => Math.exp(o.score(env) / AGITATION_PARAMS.softness));
        sum += w[here.findIndex((o) => o.id === id)]! / w.reduce((a, b) => a + b, 0);
      }
      return sum / 1000;
    };
    const stock = compiled(AGITATION_LADDER);
    for (const id of ['let it go', 'confront', 'push', 'fight']) expect(chance(stock, id, 1)).toBe(chance(stock, id, 0));
    // A map's own ladder can make older people less ready to push.
    const own = compiled(AGITATION_LADDER.map((o) => (o.id === 'push' ? { ...o, weight: `${o.weight} - older` } : o)));
    expect(chance(own, 'push', 1)).toBeLessThan(chance(own, 'push', 0) * 0.5);
    expect(chance(own, 'push', 0)).toBeCloseTo(chance(stock, 'push', 0), 10);
  });
});

describe('the player and people sat on benches', () => {
  const street = benches('test-benches', 'street');
  const office = benches('test-benches-quiet', 'workplace');
  const runs: Record<string, Trials> = {};
  const ready = (async () => {
    runs.close = await trials(street, 'close', 120);
    runs.apart = await trials(street, 'apart', 120, { seed: 4 });
    runs.stare = await trials(street, 'stare', 120);
    runs.glare = await trials(street, 'glare', 120, { seed: 6 });
    runs.away = await trials(street, 'look away', 120, { seed: 4 });
    runs.shove = await trials(street, 'shove', 90);
    runs.quietShove = await trials(office, 'shove', 90);
    runs.police = await trials(street, 'close', 120, { wear: 'police' });
    runs.bat = await trials(street, 'bat', 30);
    runs.noBat = await trials(street, 'stare', 30, { seed: 5 });
  })();

  it('sat next to: about a third leave within two minutes, nobody 3 m away does, and hardly anyone says a word (Felipe and Sommer 1966)', async () => {
    await ready;
    const c = share(runs.close!.trials, leftWithin(120));
    const a = share(runs.apart!.trials, leftWithin(120));
    console.log('close: left', c.toFixed(2), 'apart: left', a.toFixed(2), JSON.stringify(runs.close!.stats.acts));
    expect(c).toBeGreaterThan(0.2);
    expect(c).toBeLessThan(0.65);
    expect(a).toBeLessThan(0.05);
    // Before anyone leaves, they close up (Felipe and Sommer's blocking and turning away).
    expect(runs.close!.stats.acts['close up'] ?? 0).toBeGreaterThan(N * 0.4);
    expect(share(runs.close!.trials, said)).toBeLessThan(0.1);
    expect(count(runs.close!, ['push', 'fight'])).toBe(0);
  }, 900_000);

  it('stared at: they leave sooner than when the same person looks away (Ellsworth et al. 1972)', async () => {
    await ready;
    const s = share(runs.stare!.trials, leftWithin(120));
    const a = share(runs.away!.trials, leftWithin(120));
    const when = runs.stare!.trials.map((t) => t.left).filter((x) => !Number.isNaN(x)).sort((p, q) => p - q);
    console.log('stare: left', s.toFixed(2), 'median after', when[Math.floor(when.length / 2)], 's, said', share(runs.stare!.trials, said).toFixed(2), 'look away: left', a.toFixed(2), JSON.stringify(runs.stare!.stats.acts));
    expect(s).toBeGreaterThan(a + 0.15);
    expect(a).toBeLessThan(0.05);
  }, 900_000);

  it('most of it stops at words: a push is far rarer than a remark', async () => {
    await ready;
    const words = count(runs.shove!, WORDS) + count(runs.glare!, WORDS);
    const pushes = count(runs.shove!, ['push', 'fight']) + count(runs.glare!, ['push', 'fight']);
    console.log('shove:', JSON.stringify(runs.shove!.stats.acts), 'glare:', JSON.stringify(runs.glare!.stats.acts), 'words', words, 'pushes', pushes);
    expect(words).toBeGreaterThan(10);
    expect(pushes).toBeLessThan(words * 0.2);
  }, 900_000);

  it('in a quiet place people speak up less', async () => {
    await ready;
    const street = share(runs.shove!.trials, said);
    const quiet = share(runs.quietShove!.trials, said);
    console.log('said after a shove: street', street.toFixed(2), 'workplace', quiet.toFixed(2));
    expect(quiet).toBeLessThan(street);
  }, 900_000);

  it('a uniform is put up with: much less annoyance, far fewer leave (Bickman 1974, the direction)', async () => {
    await ready;
    const mean = (ts: Trial[]) => ts.reduce((s, t) => s + t.level, 0) / ts.length;
    console.log('peak annoyance: own clothes', mean(runs.close!.trials).toFixed(2), 'police', mean(runs.police!.trials).toFixed(2));
    expect(mean(runs.police!.trials)).toBeLessThan(mean(runs.close!.trials) * 0.6);
    expect(share(runs.police!.trials, leftWithin(120))).toBeLessThan(share(runs.close!.trials, leftWithin(120)) * 0.5);
  }, 900_000);

  it('a raised bat: fear, and most get away or put their hands up within half a minute', async () => {
    await ready;
    const bat = runs.bat!.trials;
    const fled = share(bat, (t) => t.acts.some((a) => a === 'get away' || a === 'hands up'));
    console.log('bat:', JSON.stringify(runs.bat!.stats.acts), 'fear', (bat.reduce((s, t) => s + t.fear, 0) / bat.length).toFixed(2));
    expect(fled).toBeGreaterThan(0.6);
    expect(share(bat, (t) => t.fear > 0.3)).toBeGreaterThan(0.8);
    expect(share(runs.noBat!.trials, (t) => t.acts.some((a) => a === 'get away' || a === 'hands up'))).toBe(0);
  }, 900_000);

  it('the same seed, the same reactions', async () => {
    await ready;
    const again = await trials(street, 'close', 120, { only: 12 });
    expect(again.trials.map((t) => [t.left, t.acts.join()])).toEqual(runs.close!.trials.slice(0, 12).map((t) => [t.left, t.acts.join()]));
    again.sim.dispose();
  }, 900_000);

  afterAll(() => {
    for (const r of Object.values(runs)) r.sim.dispose();
  });
});

// ---- Friends, and saying sorry.

/** Three friends standing together by a wall, and a fourth person alone 20 m off. */
function friends(id: string, hot: Partial<Personality>): MapDef {
  const b = new MapBuilder();
  b.ground(30);
  const slots: SlotDef[] = [0, 1, 2, 3].map((k) => ({ position: { x: k < 3 ? -1 + k : 20, y: 0, z: 0 }, yaw: 0, kind: 'stand' as const }));
  b.place({ id: 'spot', name: 'Spot', kind: 'outdoor', rect: [-25, -25, 25, 25], y: 0, slots });
  SCENARIOS[id] = {
    id,
    create(): ScenarioInstance {
      const records = [0, 1, 2, 3].map((k) => person(k, { place: 'spot', mode: 'stand', slot: k }, k < 3 ? { group: 1, personality: k === 0 ? hot : undefined } : {}));
      return { name: id, start: 0, moments: [], periods: [], records };
    },
  };
  made.push(id);
  return b.build({ id, name: id, description: 'test', spawn: { position: { x: 0, y: 0, z: 20 }, yaw: 0 }, scenario: id });
}

describe('friends and apologies', () => {
  it('friends back up someone the player shoves; a stranger 20 m off stays out of it', async () => {
    const sim = await Simulation.create(friends('test-friends', { boldness: 0.9, temperament: 0.9, patience: 0.1, politeness: 0.2 }), 2, { npcs: 0, crowd: 'crowdline' });
    const ag = sim.agitation!;
    for (let k = 0; k < 60; k++) sim.step(SIM_DT);
    for (let k = 0; k < 30 * 40; k++) {
      sim.player = { x: -1, y: 0, z: -1.1 };
      sim.viewer = { ...sim.player, yaw: Math.PI, pitch: -0.3, fovY: 1, aspect: 1 };
      sim.step(SIM_DT);
      if (k === 10) sim.playerAct(0, 'alt');
    }
    console.log('friends:', JSON.stringify(ag.stats), [0, 1, 2, 3].map((r) => sim.describe(r)));
    expect(ag.stats.felt.backing ?? 0).toBeGreaterThanOrEqual(2);
    expect(ag.focusOf(1) === AGITATION_PLAYER || ag.rungOf(1) > 0).toBe(true);
    expect(ag.levelOf(3)).toBe(0);
    // The friends did something about it (backed them up, or kept out of it), visibly.
    expect((ag.stats.acts['back them up'] ?? 0) + (ag.stats.acts['stay out of it'] ?? 0)).toBeGreaterThanOrEqual(1);
    sim.dispose();
  }, 120_000);

  it('the labels and the feed say what happened: who is annoyed with you, and why', async () => {
    const sim = await Simulation.create(friends('test-labels', { boldness: 0.9, temperament: 0.9, patience: 0.1, politeness: 0.2 }), 2, { npcs: 0, crowd: 'crowdline' });
    const ag = sim.agitation!;
    for (let k = 0; k < 60; k++) sim.step(SIM_DT);
    const place = () => {
      sim.player = { x: -1, y: 0, z: -1.1 };
      sim.viewer = { ...sim.player, yaw: Math.PI, pitch: -0.3, fovY: 1, aspect: 1 };
    };
    place();
    // Before: the three friends nearby, calm and named; the stranger 21 m off isn't labelled.
    const calm = sim.labels();
    expect(calm.map((l) => l.record).sort()).toEqual([0, 1, 2]);
    for (const l of calm) {
      expect(l.name).toBe(sim.eventWorld.records[l.record]!.name);
      expect(l.tone).toBe(0);
      expect(l.doing).not.toBe('');
    }
    for (let k = 0; k < 30 * 6; k++) {
      place();
      sim.step(SIM_DT);
      if (k === 10) sim.playerAct(0, 'alt');
    }
    // After a shove: the one shoved is annoyed with you, says why, and the label is coloured to match.
    const shoved = sim.labels().find((l) => l.record === 0)!;
    expect(ag.focusOf(0)).toBe(AGITATION_PLAYER);
    expect(shoved.state).toContain('annoyed with you');
    expect(shoved.state).toContain('you shoved them');
    expect(shoved.tone).toBe(ag.levelOf(0) >= 0.6 ? 2 : 1);
    expect(sim.feed().some((r) => r.text === 'You shoved someone' && r.record === 0)).toBe(true);
    sim.dispose();
  }, 120_000);

  it('saying sorry takes most of it away, and they say so', async () => {
    const sim = await Simulation.create(friends('test-sorry', { politeness: 0.8 }), 2, { npcs: 0, crowd: 'crowdline' });
    const ag = sim.agitation!;
    for (let k = 0; k < 60; k++) sim.step(SIM_DT);
    // Stand right up close to the person at the far end (alone) until they're annoyed.
    let k = 0;
    for (; k < 30 * 200 && ag.levelOf(3) < 0.25; k++) {
      sim.player = { x: 20.62, y: 0, z: 0 };
      sim.viewer = { ...sim.player, yaw: 0, pitch: -1.2, fovY: 1, aspect: 1 };
      sim.step(SIM_DT);
    }
    const before = ag.levelOf(3);
    expect(before).toBeGreaterThanOrEqual(0.25);
    expect(sim.actLabel(3).use).toBe('apologise');
    const n = sim.speech.length;
    sim.playerAct(3, 'use');
    expect(ag.levelOf(3)).toBeLessThan(before * 0.6);
    expect(sim.speech.slice(n).some((l) => l.kind === 'apologyOk' || l.kind === 'apologyNo')).toBe(true);
    expect(ag.stats.apologies).toBe(1);
    sim.dispose();
  }, 120_000);
});
