/**
 * Simple behaviours (docs/engine/behaviours.md): the expression language, rules and their errors,
 * stimuli in a busy building (startle, panic spreading by screams, people going back to normal),
 * shoving back, determinism, and data-driven gestures.
 */
import { describe, expect, it } from 'vitest';
import { POSE_CHANNELS, checkGesture, defineGesture, gestureIndex, samplePose } from '../src/sim/gestures';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { BEHAVIOUR_NAMES, compileBehaviour, describeBehaviours, parseStep } from '../src/social/behaviours';
import { compile } from '../src/social/expr';
import { loadMap } from '../src/world/maps';
import { registerFixture, SWAP_AT } from './fixtures/building';

registerFixture();

describe('the expression language', () => {
  it('works out values, and says what is wrong', () => {
    const names = ['boldness', 'fear', 'distance'];
    expect(compile('0.2 + 0.6 * boldness', names)({ boldness: 0.5 })).toBeCloseTo(0.5);
    expect(compile('boldness > 0.6 and fear < 0.3', names)({ boldness: 0.7, fear: 0.1 })).toBe(1);
    expect(compile('not (distance < 5) || fear >= 0.5', names)({ distance: 3, fear: 0.5 })).toBe(1);
    expect(compile('clamp(1.2 - distance / 25, 0, 1)', names)({ distance: 40 })).toBe(0);
    expect(compile('max(fear, boldness) - -1', names)({ fear: 0.2, boldness: 0.4 })).toBeCloseTo(1.4);
    expect(() => compile('braveness > 1', names)).toThrow(/unknown name 'braveness'.*known: boldness, fear, distance/);
    expect(() => compile('1 +', names)).toThrow(/ends too soon/);
    expect(() => compile('min(1)', names)).toThrow(/takes 2/);
  });
});

describe('rules', () => {
  it('steps from strings or objects; rules checked with errors that say what is allowed', () => {
    expect(parseStep('flee 12 run')).toEqual({ verb: 'flee', args: { distance: 12, run: true } });
    expect(parseStep("say 'Watch out!' loud")).toEqual({ verb: 'say', args: { words: 'Watch out!', loud: true } });
    expect(parseStep('gesture wave 3')).toEqual({ verb: 'gesture', args: { name: 'wave', seconds: 3 } });
    expect(parseStep('emit scream loud=0.9')).toEqual({ verb: 'emit', args: { kind: 'scream', loud: '0.9' } });
    expect(parseStep({ flee: 8, for: 5 })).toEqual({ verb: 'flee', args: { distance: 8, seconds: 5 } });
    expect(parseStep({ approach: { distance: 3, run: true } })).toEqual({ verb: 'approach', args: { distance: 3, run: true } });
    expect(() => parseStep('teleport 4')).toThrow(/unknown step 'teleport'.*flee/);
    expect(() => parseStep('flee far')).toThrow(/distance must be a number/);
    expect(() => compileBehaviour({ id: 'x', on: 'bang', do: 'flee', colour: 'red' } as never)).toThrow(/unknown field 'colour'/);
    expect(() => compileBehaviour({ id: 'x', on: 'bang', who: 'nerve > 1', do: 'flee' })).toThrow(/unknown name 'nerve'/);
    expect(() => compileBehaviour({ id: 'x', on: 'bang', mood: { joy: 1 } as never, do: 'flee' })).toThrow(/unknown mood 'joy'/);
    expect(compileBehaviour({ id: 'x', on: ['bang', '#danger'], who: { role: 'student', within: 10 }, do: { pick: [{ weight: 'fear', do: 'flee' }, { weight: 1, do: 'look' }] } }).options.length).toBe(2);
    // The language describes itself: every name and verb, for whoever is writing rules.
    const help = describeBehaviours();
    for (const n of BEHAVIOUR_NAMES) expect(help).toContain(n);
    for (const v of ['flee', 'cower', 'emit', 'gesture', 'follow']) expect(help).toContain(v);
  });
});

/** The fixture building's corridor at the swap, busy. */
async function busy(seed: number) {
  const sim = await Simulation.create(loadMap('fixture-building'), seed, { npcs: 0, crowd: 'crowdline' });
  sim.director.params.auto = false;
  sim.jump(SWAP_AT - 20);
  for (let k = 0; k < 32 * 30; k++) sim.step(SIM_DT);
  return sim;
}

describe('stimuli in a busy building', () => {
  it('a bang: everyone near starts, the timid run and scream, panic spreads, then everyone goes back to normal', async () => {
    const sim = await busy(3);
    const w = sim.eventWorld;
    for (const p of ['startle', 'panic', 'brave']) expect(sim.behaviours.use(p).errors).toEqual([]);
    const at = { x: 0, y: 0, z: 0 };
    // Who's near, and how far, before.
    const p = new Float64Array(3);
    const before = new Map<number, number>();
    w.forEachNear(at.x, at.y, at.z, 15, (r) => {
      w.positionOf(r, p);
      before.set(r, Math.hypot(p[0]!, p[2]!));
    });
    expect(before.size).toBeGreaterThan(10);
    sim.emit({ kind: 'bang', ...at, loud: 1, danger: 0.8, tags: ['loud', 'danger'] });
    let maxReacting = 0;
    let scared = 0;
    for (let k = 0; k < 8 * 30; k++) {
      sim.step(SIM_DT);
      let n = 0;
      for (const r of before.keys()) if (sim.behaviours.reacting(r)) n++;
      maxReacting = Math.max(maxReacting, n);
    }
    for (const r of before.keys()) if (sim.behaviours.moodOf(r).fear > 0.2) scared++;
    // Further away than before: people got away from it.
    let fled = 0;
    for (const [r, d0] of before) {
      w.positionOf(r, p);
      if (Math.hypot(p[0]!, p[2]!) > d0 + 4) fled++;
    }
    expect(maxReacting).toBeGreaterThan(before.size * 0.5);
    expect(scared).toBeGreaterThan(3);
    expect(fled).toBeGreaterThan(2);
    // Screams were set off by people panicking: a chain (more stimuli than the one bang).
    expect(sim.behaviours.stats.stimuli).toBeGreaterThan(1);
    // Explained: the inspector says why.
    const someone = [...before.keys()].find((r) => sim.behaviours.explain(r));
    expect(sim.behaviours.explain(someone!)).toMatch(/(heard|saw) (bang|scream) \d+ m away.*→ (startle|panic|brave)/);
    // A minute and a half later: nobody still reacting, nobody held by a behaviour.
    for (let k = 0; k < 90 * 30; k++) sim.step(SIM_DT);
    for (const r of before.keys()) {
      expect(sim.behaviours.reacting(r)).toBe(false);
      expect(sim.behaviours.holds(r)).toBe(false);
    }
    sim.dispose();
  }, 120_000);

  it('the same seed gives the same reactions', async () => {
    const run = async () => {
      const sim = await busy(5);
      sim.behaviours.use('panic');
      sim.emit({ kind: 'bang', x: 0, y: 0, z: 0, loud: 1, danger: 0.8, tags: ['loud', 'danger'] });
      for (let k = 0; k < 6 * 30; k++) sim.step(SIM_DT);
      const h = sim.stateHash();
      sim.dispose();
      return h;
    };
    expect(await run()).toBe(await run());
  }, 120_000);

  it('a preview says who would react, changing nothing', async () => {
    const run = async (preview: boolean) => {
      const sim = await busy(3);
      for (const p of ['startle', 'panic']) sim.behaviours.use(p);
      const bang = { kind: 'bang', x: 0, y: 0, z: 0, loud: 1, danger: 0.8, tags: ['loud', 'danger'] };
      const seen = preview ? sim.previewStimulus(bang) : null;
      // Nothing happened: no moods, nobody reacting, no stimulus counted.
      if (seen) {
        expect(seen.perceived).toBeGreaterThan(10);
        expect((seen.byRule.startle ?? 0) + (seen.byRule.panic ?? 0)).toBeGreaterThan(seen.perceived * 0.4);
        expect(seen.examples[0]).toMatch(/: (startle|panic): /);
        expect(sim.behaviours.stats.stimuli).toBe(0);
      }
      sim.emit(bang);
      for (let k = 0; k < 3 * 30; k++) sim.step(SIM_DT);
      const h = sim.stateHash();
      const perceived = sim.behaviours.stats.perceived;
      sim.dispose();
      return { h, perceived, seen };
    };
    const a = await run(true);
    const b = await run(false);
    // The same world afterwards as without the preview, and it counted (about) who'd notice.
    expect(a.h).toBe(b.h);
    expect(a.seen!.perceived).toBeLessThanOrEqual(b.perceived);
  }, 120_000);

  it('shoved: the angry or bold shove back, the rest get away, onlookers look', async () => {
    const sim = await busy(4);
    sim.behaviours.use('fight-back');
    const w = sim.eventWorld;
    // Two people near each other.
    const p = new Float64Array(3);
    const near: number[] = [];
    w.forEachNear(0, 0, 0, 6, (r) => near.push(r));
    const [a, b] = near as [number, number];
    w.positionOf(b, p);
    sim.emit({ kind: 'shove', x: p[0]!, y: p[1]!, z: p[2]!, from: a, target: b, loud: 0.4, tags: ['shove'] });
    for (let k = 0; k < 3 * 30; k++) sim.step(SIM_DT);
    expect(sim.behaviours.explain(b)).toMatch(/fight-back: (say "Oi!" loud, fight 1|say "Get off me!", flee 4)/);
    expect(sim.behaviours.moodOf(b).anger).toBeGreaterThan(0.3);
    sim.dispose();
  }, 120_000);
});

describe('gestures as data', () => {
  it('built-ins and your own: keyframes, loops, one-offs', () => {
    expect(gestureIndex('cower')).toBeGreaterThan(0);
    const out = new Float32Array(POSE_CHANNELS.length);
    samplePose(gestureIndex('point'), 5, 0.3, 1, out);
    expect(out[0]).toBeCloseTo(1.45); // right shoulder straight out
    samplePose(gestureIndex('cower'), 0, 0, 0.5, out);
    expect(out[4]).toBeCloseTo(0.275); // crouch, half eased in
    const k = defineGesture({ name: 'salute', seconds: 2, loop: false, keys: [{ at: 0 }, { at: 0.25, rShoulder: 2.5, rElbow: 2.2 }, { at: 1, rShoulder: 2.5, rElbow: 2.2 }] });
    expect(gestureIndex('salute')).toBe(k);
    samplePose(k, 10, 0, 1, out); // a one-off holds its last pose
    expect(out[0]).toBeCloseTo(2.5);
    samplePose(k, 0.25, 0, 1, out); // half way to the first key
    expect(out[0]).toBeGreaterThan(0.5);
    expect(out[0]).toBeLessThan(2);
    expect(checkGesture({ name: 'bad', keys: [{ at: 2, wrist: 1 } as never] }).join(' ')).toMatch(/0\.\.1.*unknown channel 'wrist'/);
    expect(defineGesture({ name: 'salute', keys: [{ at: 0, rShoulder: 2 }] })).toBe(k); // redefined, same index
  });
});
