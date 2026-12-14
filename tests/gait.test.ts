/**
 * Gait (src/social/gait.ts): each person's own walk. Step length and cadence against speed and
 * height (the walk ratio), arms with something carried, how mood shows, the traits drawn from
 * a record, packing traits and state, and the simulation and replay carrying the state.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { APPEARANCE_FLOATS, appearanceFor } from '../src/population/appearance';
import type { NpcRecord } from '../src/population/records';
import type { ScenarioInstance } from '../src/population/scenario';
import { ReplayRecorder } from '../src/replay/replay';
import { SCENARIOS } from '../src/scenarios';
import { POSE_CHANNELS, gestureIndex, samplePose } from '../src/sim/gestures';
import { AGENT_STRIDE, F_RECORD, SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import {
  GAIT_PARAMS,
  HANDS_BOTH,
  HANDS_NONE,
  HANDS_ONE,
  STANDING_STYLES,
  gaitFrame,
  gaitTraitsFor,
  moodPace,
  neutralTraits,
  packGaitState,
  packGaitTraits,
  unpackGaitState,
  unpackGaitTraits,
  type GaitState,
} from '../src/social/gait';
import { MapBuilder } from '../src/world/builder';
import type { SlotDef } from '../src/world/map';

const calm = (o: Partial<GaitState> = {}): GaitState => ({ anger: 0, fear: 0, excitement: 0, hands: HANDS_NONE, hurry: 0, ...o });
const walk = (speed: number, o: { height?: number; state?: Partial<GaitState>; traits?: Partial<ReturnType<typeof neutralTraits>> } = {}) =>
  gaitFrame({ ...neutralTraits(), ...o.traits }, calm(o.state), speed, o.height ?? 1);

describe('gait: steps and cadence', () => {
  it('an average adult at 1.34 m/s takes about 113 steps a minute of about 0.71 m', () => {
    // Murakami and Otaka 2017: walk ratio 0.0063 m per step/min at their own pace.
    const f = walk(1.34);
    expect(f.cadence).toBeGreaterThan(108);
    expect(f.cadence).toBeLessThan(118);
    expect(f.step).toBeGreaterThan(0.68);
    expect(f.step).toBeLessThan(0.75);
    expect(f.step * (f.cadence / 60)).toBeCloseTo(1.34, 5); // step x cadence is the speed
    expect(f.amp).toBeCloseTo(1, 1);
  });

  it('near 1 m/s, about 98 steps a minute (Murakami and Otaka 2017: 98 at 1.03 m/s)', () => {
    const f = walk(1.03);
    expect(Math.abs(f.cadence - 98)).toBeLessThan(4);
  });

  it('faster walking lengthens the step and quickens the cadence together, at a constant walk ratio', () => {
    const speeds = [1.1, 1.3, 1.5, 1.8];
    const fs = speeds.map((v) => walk(v));
    for (let k = 1; k < fs.length; k++) {
      expect(fs[k]!.step).toBeGreaterThan(fs[k - 1]!.step);
      expect(fs[k]!.cadence).toBeGreaterThan(fs[k - 1]!.cadence);
    }
    for (const f of fs) expect(f.step / f.cadence).toBeCloseTo(GAIT_PARAMS.walkRatio, 6);
  });

  it('slower than about 1 m/s, steps stay longer and the cadence drops faster (the walk ratio rises)', () => {
    const slow = walk(0.5);
    expect(slow.step / slow.cadence).toBeGreaterThan(GAIT_PARAMS.walkRatio * 1.1);
    expect(slow.cadence).toBeLessThan(70);
    expect(walk(0).cadence).toBe(0);
  });

  it('a taller person at the same speed takes longer, slower steps (leg length to the 0.71)', () => {
    const tall = walk(1.4, { height: 1.9 / 1.75 });
    const short = walk(1.4, { height: 1.6 / 1.75 });
    const ratio = tall.step / short.step;
    // Donelan and Kram 1997: stride ~ L^0.71 at one speed, so 1.9 vs 1.6 m: about 13% longer.
    expect(ratio).toBeGreaterThan(1.1);
    expect(ratio).toBeLessThan(1.16);
    expect(tall.cadence).toBeLessThan(short.cadence);
  });

  it('stride over leg length matches walking at the same Froude number, at any height (Donelan and Kram 1997)', () => {
    // Table 1 at 1 g: stride / leg length at Fr = v^2 / (g L) of 0.1 .. 0.4. Leg: hip height, 0.531 of height.
    const table: Array<[number, number]> = [
      [0.1, 1.26],
      [0.2, 1.54],
      [0.3, 1.74],
      [0.4, 1.89],
    ];
    for (const height of [0.93, 1, 1.07]) {
      const leg = 0.531 * 1.75 * height;
      for (const [fr, rel] of table) {
        const f = walk(Math.sqrt(fr * 9.81 * leg), { height });
        expect(Math.abs((2 * f.step) / leg / rel - 1)).toBeLessThan(0.1);
      }
    }
  });

  it("older walkers' steps and cadence at their own pace (Hollman et al. 2011, men and women)", () => {
    const at = (age: number, speed: number) => gaitFrame({ ...gaitTraitsFor({ id: 9, age }, { ...GAIT_PARAMS, ratioSpread: 0 }), irritable: 0, spirits: 0 }, calm(), speed, 1);
    // 70-74 at 1.16 m/s: 0.69 m / 102 (men), 0.61 m / 113 (women).
    const a = at(72, 1.16);
    expect(a.step).toBeGreaterThan(0.58);
    expect(a.step).toBeLessThan(0.72);
    expect(a.cadence).toBeGreaterThan(100);
    expect(a.cadence).toBeLessThan(116);
    // 80-84 at 1.06 m/s: 0.65 m / 103 (men), 0.55 m / 110 (women).
    const b = at(82, 1.06);
    expect(b.step).toBeGreaterThan(0.53);
    expect(b.step).toBeLessThan(0.67);
    expect(b.cadence).toBeGreaterThan(100);
    expect(b.cadence).toBeLessThan(116);
  });

  it('older people take shorter steps at the same speed, most past 80 (Hollman et al. 2011)', () => {
    const young = gaitTraitsFor({ id: 5, age: 30 }, { ...GAIT_PARAMS, ratioSpread: 0 }).ratio;
    const old = gaitTraitsFor({ id: 5, age: 87 }, { ...GAIT_PARAMS, ratioSpread: 0 }).ratio;
    expect(young).toBe(1);
    expect(old).toBeLessThan(0.92);
  });
});

describe('gait: phones', () => {
  it('texting, the head is down about 30 degrees (Schabrun et al. 2014: 31.8 ± 10.8)', () => {
    const out = new Float32Array(POSE_CHANNELS.length);
    samplePose(gestureIndex('text'), 1, 0, 1, out);
    const head = out[POSE_CHANNELS.indexOf('head')]! + walk(1.0).head;
    expect(head).toBeLessThan(-0.37);
    expect(head).toBeGreaterThan(-0.74);
  });
});

describe('gait: hands', () => {
  it('something in one hand: that arm hardly swings, and the free one less too (Yu 2026)', () => {
    const free = walk(1.3);
    const bag = walk(1.3, { state: { hands: HANDS_ONE } });
    expect(bag.armR / free.armR).toBeCloseTo(0.28, 2);
    expect(bag.armL / free.armL).toBeCloseTo(0.63, 2);
    expect(bag.holdElbow).toBe(0);
  });

  it('a box in both arms: no swing, arms held in front, a little lean back', () => {
    const box = walk(1.3, { state: { hands: HANDS_BOTH } });
    expect(box.armR).toBe(0);
    expect(box.armL).toBe(0);
    expect(box.holdShoulder).toBeGreaterThan(0.3);
    expect(box.holdElbow).toBeGreaterThan(1);
    expect(box.lean).toBeGreaterThan(walk(1.3).lean);
    // The load doesn't change the steps (Ahn et al. 2022).
    expect(box.step).toBeCloseTo(walk(1.3).step, 6);
  });
});

describe('gait: how mood shows', () => {
  const base = walk(1.35);

  it('anger: bigger arm swing, elbows bent, a little longer step, chest forward', () => {
    const f = walk(1.35, { state: { anger: 1 } });
    expect(f.armR).toBeGreaterThan(base.armR * 1.3);
    expect(f.holdElbow).toBeGreaterThan(0.2);
    expect(f.step).toBeGreaterThan(base.step);
    expect(f.step / base.step).toBeLessThan(1.05);
    expect(f.lean).toBeLessThan(base.lean);
  });

  it('fear: shorter, quicker steps, less arm swing, elbows bent, wider steps', () => {
    const f = walk(1.35, { state: { fear: 1 } });
    expect(f.step).toBeLessThan(base.step);
    expect(f.cadence).toBeGreaterThan(base.cadence);
    expect(f.armR).toBeLessThan(base.armR);
    expect(f.holdElbow).toBeGreaterThan(0.2);
    expect(f.width).toBeGreaterThan(base.width);
  });

  it('down: less arm swing, less bounce, more sway, head down and slumped', () => {
    const f = walk(1.35, { traits: { spirits: -1 } });
    expect(f.armR).toBeLessThan(base.armR * 0.75);
    expect(f.bounce).toBeLessThan(base.bounce);
    expect(f.sway).toBeGreaterThan(base.sway);
    expect(f.head).toBeLessThan(-0.2);
    expect(f.lean).toBeLessThan(base.lean);
  });

  it('cheerful: bouncier, more arm swing, head up', () => {
    const f = walk(1.35, { traits: { spirits: 1 } });
    expect(f.bounce).toBeGreaterThan(base.bounce * 1.3);
    expect(f.armR).toBeGreaterThan(base.armR);
    expect(f.head).toBeGreaterThan(0);
  });

  it('someone irritable anyway walks as if that angry with nobody to be angry at', () => {
    const f = walk(1.35, { traits: { irritable: 1 } });
    const g = walk(1.35, { state: { anger: 1 } });
    expect(f.armR).toBeCloseTo(g.armR, 6);
    expect(f.step).toBeCloseTo(g.step, 6);
  });

  it('a stoop and a shuffle: bent forward, head down, knees low, little bounce', () => {
    const f = walk(1.0, { traits: { stoop: 1, shuffle: 1 } });
    const n = walk(1.0);
    expect(f.lean).toBeLessThan(-0.2);
    expect(f.head).toBeLessThan(n.head);
    expect(f.knee).toBeLessThan(0.5);
    expect(f.bounce).toBeLessThan(n.bounce * 0.5);
  });
});

describe('gait: traits from a record', () => {
  it('are the same every time for the same person, and differ between people', () => {
    const a = gaitTraitsFor({ id: 12, age: 40 });
    expect(gaitTraitsFor({ id: 12, age: 40 })).toEqual(a);
    const others = Array.from({ length: 50 }, (_, k) => gaitTraitsFor({ id: 100 + k, age: 40 }));
    expect(new Set(others.map((t) => t.ratio.toFixed(3))).size).toBeGreaterThan(40);
    const many = Array.from({ length: 400 }, (_, k) => gaitTraitsFor({ id: 1000 + k, age: 40 }));
    expect(new Set(many.map((t) => t.stand)).size).toBe(STANDING_STYLES.length);
  });

  it('a phone is the commonest way to stand and wait (Kruger et al. 2017: 62% used theirs)', () => {
    const ts = Array.from({ length: 4000 }, (_, k) => gaitTraitsFor({ id: k, age: 40 }));
    const counts = STANDING_STYLES.map((_, s) => ts.filter((t) => t.stand === s).length / ts.length);
    const phone = counts[STANDING_STYLES.indexOf('phone')]!;
    expect(phone).toBeGreaterThan(0.38);
    expect(phone).toBeLessThan(0.52);
    for (const c of counts) expect(c).toBeLessThanOrEqual(phone);
  });

  it('most people are middling today; about one in seven down, one in seven cheerful', () => {
    const ts = Array.from({ length: 4000 }, (_, k) => gaitTraitsFor({ id: k, age: 40 }));
    const down = ts.filter((t) => t.spirits < 0).length / ts.length;
    const up = ts.filter((t) => t.spirits > 0).length / ts.length;
    expect(down).toBeGreaterThan(0.11);
    expect(down).toBeLessThan(0.19);
    expect(up).toBeGreaterThan(0.11);
    expect(up).toBeLessThan(0.19);
  });

  it('someone down today walks slower, by up to a tenth (Homagain 2022: 11% when felt); nobody else does', () => {
    expect(moodPace({ ...neutralTraits(), spirits: -1 })).toBeCloseTo(0.9, 6);
    expect(moodPace({ ...neutralTraits(), spirits: 0 })).toBe(1);
    expect(moodPace({ ...neutralTraits(), spirits: 1 })).toBe(1);
  });

  it('a few young people limp, more old ones (mostly mildly); a pronounced stoop for some old people; a shuffle for few', () => {
    const many = (age: number) => Array.from({ length: 4000 }, (_, k) => gaitTraitsFor({ id: k, age }));
    const share = (ts: ReturnType<typeof many>, f: (t: ReturnType<typeof many>[number]) => boolean) => ts.filter(f).length / ts.length;
    const young = many(25);
    const old = many(82);
    expect(share(young, (t) => t.limp !== 0)).toBeLessThan(0.05);
    // Verghese et al. 2006, Mahlknecht et al. 2013: non-neurological gait disorders.
    expect(share(old, (t) => t.limp !== 0)).toBeGreaterThan(0.15);
    expect(share(old, (t) => t.limp !== 0)).toBeLessThan(0.4);
    expect(share(old, (t) => Math.abs(t.limp) > 0.5) / share(old, (t) => t.limp !== 0)).toBeLessThan(0.35);
    expect(share(young, (t) => t.stoop > 0 || t.shuffle > 0)).toBe(0);
    // Katzman et al. 2012: hyperkyphosis in about a fifth of 70-79s.
    const stooped = share(old, (t) => t.stoop >= 0.5);
    expect(stooped).toBeGreaterThan(0.15);
    expect(stooped).toBeLessThan(0.35);
    // Barrett et al. 2010: ageing doesn't lower the feet; a shuffle comes with a disorder (2-7%).
    const shuffling = share(old, (t) => t.shuffle > 0);
    expect(shuffling).toBeGreaterThan(0.02);
    expect(shuffling).toBeLessThan(0.1);
  });

  it("a record's gait sets any trait", () => {
    const t = gaitTraitsFor({ id: 3, age: 30, gait: { limp: 1, stand: 2, spirits: -1 } });
    expect(t.limp).toBe(1);
    expect(t.stand).toBe(2);
    expect(t.spirits).toBe(-1);
  });
});

describe('gait: packing', () => {
  it('traits pack into one whole number below 2^24 (exact in a float32) and back', () => {
    for (let id = 0; id < 300; id++) {
      const t = gaitTraitsFor({ id, age: 18 + (id % 70) });
      const v = packGaitTraits(t);
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(1);
      expect(v).toBeLessThan(2 ** 24);
      expect(Math.fround(v)).toBe(v);
      const u = unpackGaitTraits(v);
      expect(Math.abs(u.ratio - t.ratio)).toBeLessThan(0.04);
      expect(Math.abs(u.arms - t.arms)).toBeLessThan(0.08);
      expect(u.stand).toBe(t.stand);
      expect(Math.sign(u.limp)).toBe(Math.sign(t.limp));
    }
  });

  it('no limp and middling spirits come back exactly 0; 0 unpacks as an average walker', () => {
    const u = unpackGaitTraits(packGaitTraits(neutralTraits()));
    expect(u.limp).toBe(0);
    expect(u.spirits).toBe(0);
    expect(u.stoop).toBe(0);
    expect(u.irritable).toBe(0);
    expect(unpackGaitTraits(0)).toEqual(neutralTraits());
  });

  it('state packs into 16 bits and back', () => {
    const v = packGaitState(0.8, 0.3, 1, HANDS_BOTH, 1);
    expect(v).toBeLessThan(2 ** 16);
    const s = unpackGaitState(v);
    expect(s.anger).toBeCloseTo(0.8, 1);
    expect(s.fear).toBeCloseTo(0.3, 1);
    expect(s.excitement).toBe(1);
    expect(s.hands).toBe(HANDS_BOTH);
    expect(s.hurry).toBe(1);
    expect(unpackGaitState(0)).toEqual(calm());
  });
});

// ---- The simulation sends each person's state with the snapshot; replay keeps it.

const made: string[] = [];
afterAll(() => {
  for (const id of made) delete SCENARIOS[id];
});

function line(id: string, carries: Array<string | undefined>) {
  const b = new MapBuilder();
  b.ground(20);
  const slots: SlotDef[] = carries.map((_, k) => ({ position: { x: -6 + k * 4, y: 0, z: 0 }, yaw: 0, kind: 'stand' }));
  b.place({ id: 'yard', name: 'Yard', kind: 'outdoor', rect: [-15, -5, 15, 5], y: 0, slots });
  SCENARIOS[id] = {
    id,
    create(): ScenarioInstance {
      const records: NpcRecord[] = carries.map((carry, k) => ({
        id: k,
        name: `npc ${k}`,
        role: 'test',
        appearance: appearanceFor(k),
        speed: 1.3,
        departure: [0, 0],
        ...(carry ? { carry } : {}),
        schedule: { blocks: [{ start: 0, end: 86400, activity: { place: 'yard', mode: 'stand' as const, slot: k } }] },
      }));
      return { name: id, start: 0, moments: [], periods: [], records };
    },
  };
  made.push(id);
  return b.build({ id, name: id, description: 'test', spawn: { position: { x: 0, y: 0, z: 12 }, yaw: Math.PI }, scenario: id });
}

describe('gait: in the simulation and replay', () => {
  it("each row's state carries what's in their hands and how angry they are", async () => {
    const sim = await Simulation.create(line('gait-line', [undefined, 'bag', 'box', undefined]), 1, { npcs: 0, crowd: 'crowdline' });
    for (let k = 0; k < 20; k++) sim.step(SIM_DT);
    sim.behaviours.feel(3, 'anger', 0.9);
    sim.step(SIM_DT);
    const snap = sim.writeSnapshot();
    const gait = sim.writeGait();
    const n = snap.length / AGENT_STRIDE;
    expect(gait.length).toBe(n);
    const byRecord = new Map<number, ReturnType<typeof unpackGaitState>>();
    for (let row = 0; row < n; row++) byRecord.set(snap[row * AGENT_STRIDE + F_RECORD]! | 0, unpackGaitState(gait[row]!));
    expect(byRecord.size).toBe(4);
    expect(byRecord.get(0)!.hands).toBe(HANDS_NONE);
    expect(byRecord.get(1)!.hands).toBe(HANDS_ONE);
    expect(byRecord.get(2)!.hands).toBe(HANDS_BOTH);
    expect(byRecord.get(3)!.anger).toBeGreaterThan(0.6);
    expect(byRecord.get(0)!.anger).toBe(0);
    // Each record's traits travel in the roster, packed after its looks.
    const roster = sim.rosterAppearance()!;
    expect(roster.length % APPEARANCE_FLOATS).toBe(0);
    expect(unpackGaitTraits(roster[2 * APPEARANCE_FLOATS + 8]!).stand).toBe(gaitTraitsFor({ id: 2, age: undefined, appearance: appearanceFor(2) }).stand);
  });

  it('a replay frame keeps the gait state', () => {
    const rec = new ReplayRecorder({ hz: 10 });
    const snap = new Float32Array(3 * AGENT_STRIDE);
    for (let k = 0; k < 3; k++) snap[k * AGENT_STRIDE + F_RECORD] = k;
    const gait = new Uint16Array([packGaitState(1, 0, 0, 0, 0), 0, packGaitState(0, 0, 0, HANDS_BOTH, 0)]);
    expect(rec.add(snap, 0, { gait })).toBe(true);
    gait[0] = 0; // the sender's buffer is reused: the frame must have its own copy
    const kept = rec.frames[0]!.gait!;
    expect(unpackGaitState(kept[0]!).anger).toBe(1);
    expect(unpackGaitState(kept[2]!).hands).toBe(HANDS_BOTH);
  });
});
