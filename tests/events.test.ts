/**
 * The event machinery (docs/engine/events.md): coroutine scripts, the director (casting,
 * reservations, pacing, abstract resolution, the log), the confrontation model and the audience.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { EventDirector, type EventType } from '../src/events/director';
import { ScriptRunner, type Script, type Wait } from '../src/events/script';
import type { EventWorld } from '../src/events/world';
import { personalityOf } from '../src/population/records';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { Audience } from '../src/social/audience';
import { Confrontation } from '../src/social/confrontation';
import { loadMap } from '../src/world/maps';
import { registerFixture, SWAP_AT } from './fixtures/building';

registerFixture();

/** Just enough world for the director: a clock, who has a body, holds. */
function fakeWorld(n: number) {
  const held = new Set<number>();
  const bodies = new Set<number>(Array.from({ length: n }, (_, k) => k));
  const w = {
    time: 0,
    records: Array.from({ length: n }, (_, id) => ({ id, name: `p${id}`, role: 'x' })),
    hasBody: (r: number) => bodies.has(r),
    // Everyone in a row along x, a metre apart.
    positionOf: (r: number, out: Float64Array) => {
      out[0] = r;
      out[1] = 0;
      out[2] = 0;
    },
    isHeld: (r: number) => held.has(r),
    release: (r: number) => void held.delete(r),
    goTo: (r: number) => {
      held.add(r);
      return true;
    },
  };
  return { w: w as unknown as EventWorld & { time: number }, held, bodies };
}

describe('scripts', () => {
  it('waits for the clock, for a condition, and times out down the failure path', () => {
    let t = 0;
    let flag = false;
    const log: string[] = [];
    function* script(): Script {
      log.push('start');
      yield { kind: 'time', at: 5 } as Wait;
      log.push(`at ${t}`);
      const met = yield { kind: 'until', test: () => flag, deadline: 20 } as Wait;
      log.push(`flag ${met} at ${t}`);
      const never = yield { kind: 'until', test: () => false, deadline: 30 } as Wait;
      log.push(`timed out ${!never} at ${t}`);
      return 'done well';
    }
    const runner = new ScriptRunner(script());
    for (t = 0; t <= 40 && !runner.done; t++) {
      if (t === 12) flag = true;
      runner.step(t);
    }
    expect(log).toEqual(['start', 'at 5', 'flag true at 12', 'timed out true at 30']);
    expect(runner.outcome).toBe('done well');
  });

  it('a stopped script runs its finally block', () => {
    let cleaned = false;
    function* script(): Script {
      try {
        yield { kind: 'time', at: 100 } as Wait;
        return 'finished';
      } finally {
        cleaned = true;
      }
    }
    const r = new ScriptRunner(script());
    r.step(0);
    r.stop('interrupted');
    expect(cleaned).toBe(true);
    expect(r.outcome).toBe('interrupted');
  });
});

describe('the director', () => {
  /** A two-person event: they're held for 10 s, then it ends. */
  const pair = (extra: Partial<EventType<number[]>> = {}): EventType<number[]> => ({
    id: 'pair',
    label: 'Pair',
    cast: (w, ctx) => {
      const free = w.records.map((_, r) => r).filter((r) => !ctx.reserved(r));
      return free.length >= 2 ? free.slice(0, 2) : null;
    },
    members: (c) => c,
    *script(w, run, c) {
      run.stage('together');
      for (const r of c) w.goTo(r, { x: 0, y: 0, z: 0 }, 0);
      yield run.wait(10);
      return 'parted';
    },
    resolve: () => 'parted, abstractly',
    ...extra,
  });

  it('casts, reserves the cast (nobody in two events), releases them at the end, and logs it', () => {
    const { w, held } = fakeWorld(5);
    const d = new EventDirector(new Rng(1));
    d.params.auto = false;
    d.register(pair());
    const a = d.start('pair', w)!;
    const b = d.start('pair', w)!;
    expect(a.cast).toEqual([0, 1]);
    expect(b.cast).toEqual([2, 3]); // 0 and 1 are taken
    expect(d.start('pair', w)).toBeNull(); // only 4 left... 1 free: can't cast
    expect(held.size).toBe(4);
    for (w.time = 0; w.time < 12; w.time += 1) d.step(w);
    expect(held.size).toBe(0);
    expect(d.log.map((e) => e.outcome)).toEqual(['parted', 'parted']);
    expect(d.log[0]!.stages[0]!.label).toBe('together');
    expect(d.start('pair', w)!.cast).toEqual([0, 1]); // free again
  });

  it('keeps a live event together: its scene, its cast and whoever it involves, till it ends', () => {
    const { w } = fakeWorld(6);
    const d = new EventDirector(new Rng(3));
    d.params.auto = false;
    d.register(
      pair({
        *script(w, run, c) {
          for (const r of c) w.goTo(r, { x: 0, y: 0, z: 0 }, 0);
          run.involve(4); // someone fetched
          yield run.wait(5);
          run.setScene(10, 0, 3);
          yield run.wait(5);
          return 'parted';
        },
      }),
    );
    const e = d.start('pair', w)!;
    expect(d.scenes()).toEqual([{ id: e.id, x: 0.5, y: 0, z: 0, fixed: false }]); // between 0 and 1
    expect([0, 1, 4].every((r) => d.involves(r))).toBe(true);
    expect(d.involves(2)).toBe(false);
    for (w.time = 0; w.time < 6; w.time += 1) d.step(w);
    expect(d.scenes()[0]).toMatchObject({ x: 10, z: 3, fixed: true });
    for (; w.time < 12; w.time += 1) d.step(w);
    expect(d.scenes()).toEqual([]);
    expect([0, 1, 4].some((r) => d.involves(r))).toBe(false);
  });

  it('certainty: fixed always happens, preventable can be stopped, forced turns a stop into a near miss', () => {
    // A script that someone tries to stop before it happens, and again after.
    const tried: Array<[string, boolean]> = [];
    const stoppable = (certainty?: 'fixed' | 'preventable' | 'forced') =>
      pair({
        id: `stoppable-${certainty ?? 'default'}`,
        certainty,
        *script(_w, run) {
          yield run.wait(1);
          const before = run.prevent('someone noticed');
          tried.push([`${run.certainty} before`, before]);
          if (before) return 'prevented';
          expect(run.mustHappen).toBe(true);
          run.happened();
          expect(run.mustHappen).toBe(false);
          yield run.wait(1);
          tried.push([`${run.certainty} after`, run.prevent('broken up')]);
          return 'happened';
        },
      });
    const { w } = fakeWorld(8);
    const d = new EventDirector(new Rng(5));
    d.params.auto = false;
    for (const c of ['fixed', 'preventable', 'forced'] as const) d.register(stoppable(c));
    d.register(stoppable());
    for (const id of ['stoppable-fixed', 'stoppable-preventable', 'stoppable-forced']) d.start(id, w);
    for (w.time = 0; w.time < 5; w.time += 1) d.step(w);
    expect(tried).toEqual([
      ['fixed before', false],
      ['preventable before', true],
      ['forced before', false],
      ['fixed after', true],
      ['forced after', true],
    ]);
    const byType = (id: string) => d.log.find((e) => e.type === id)!;
    expect(byType('stoppable-preventable').outcome).toBe('prevented');
    expect(byType('stoppable-forced').outcome).toBe('happened');
    expect(byType('stoppable-forced').data.nearMisses).toBe(1);
    expect(byType('stoppable-forced').stages.some((s) => s.label === 'near miss: someone noticed')).toBe(true);
    // A request can make a preventable type forced.
    d.start('stoppable-default', w, undefined, 0, 'forced');
    for (; w.time < 10; w.time += 1) d.step(w);
    expect(byType('stoppable-default').data.certainty).toBe('forced');
    expect(byType('stoppable-default').outcome).toBe('happened');
  });

  it('a fixed event keeps being tried till it can be cast, gets its cast bodies, and starts at its set times', () => {
    const { w, bodies } = fakeWorld(4);
    let embodied = 0;
    (w as unknown as { embody: (r: number) => boolean }).embody = (r) => {
      embodied++;
      bodies.add(r);
      return true;
    };
    let castable = false;
    const d = new EventDirector(new Rng(6));
    d.params.auto = false;
    d.register(pair({ id: 'late', certainty: 'fixed', cast: () => (castable ? [0, 1] : null) }));
    d.register(pair({ id: 'daily', certainty: 'fixed', times: [100], cast: () => [2, 3] }));
    bodies.delete(0); // no body: given one
    w.time = 0;
    expect(d.start('late', w)).toBeNull(); // can't be cast yet...
    for (w.time = 0; w.time < 300; w.time += 1) {
      if (w.time === 200) castable = true;
      d.step(w);
    }
    const late = d.log.find((e) => e.type === 'late')!;
    expect(late.start).toBe(200); // ...tried till it could be (a preventable request gives up)
    expect(late.live).toBe(true);
    expect(embodied).toBe(1);
    expect(d.log.filter((e) => e.type === 'daily').map((e) => e.start)).toEqual([100]);
    // Not when the clock jumps past it.
    d.stopAll(w);
    w.time = 86400 + 500;
    d.step(w);
    expect(d.log.filter((e) => e.type === 'daily').length).toBe(1);
  });

  it("someone in an event that can't be stopped yet ignores being moved on (a near miss)", () => {
    const { w } = fakeWorld(4);
    const d = new EventDirector(new Rng(7));
    d.params.auto = false;
    d.register(pair({ id: 'forced', certainty: 'forced' }));
    d.register(pair({ id: 'free' }));
    const e = d.start('forced', w)!;
    expect(d.allows(e.cast[0]!, 'told to move on', 0)).toBe(false);
    expect(e.data.nearMisses).toBe(1);
    const f = d.start('free', w)!;
    expect(d.allows(f.cast[0]!, 'told to move on', 0)).toBe(true);
    expect(d.allows(3 + 100, 'told to move on', 0)).toBe(true); // in no event
  });

  it('starts events on its own within their window and pacing', () => {
    const { w } = fakeWorld(40);
    const d = new EventDirector(new Rng(2));
    d.params.maxRunning = 10;
    d.register(pair({ rate: 30, window: (t) => t >= 1000 && t < 4600, minGap: 300, maxPerDay: 6 }));
    for (w.time = 0; w.time < 8000; w.time += 1) d.step(w);
    const starts = d.log.map((e) => e.start);
    expect(starts.length).toBeGreaterThan(3);
    expect(starts.length).toBeLessThanOrEqual(6);
    expect(starts.every((t) => t >= 1000 && t < 4600)).toBe(true);
    for (let k = 1; k < starts.length; k++) expect(starts[k]! - starts[k - 1]!).toBeGreaterThanOrEqual(300);
  });

  it('away from the viewer (no bodies) it settles the event abstractly; without a way to, it skips it', () => {
    const { w, bodies } = fakeWorld(4);
    bodies.clear();
    const d = new EventDirector(new Rng(3));
    d.register(pair());
    const e = d.start('pair', w)!;
    expect(e.live).toBe(false);
    expect(e.outcome).toBe('parted, abstractly');
    d.register({ ...pair(), id: 'live-only', resolve: undefined });
    expect(d.start('live-only', w)).toBeNull();
  });

  it('stops an event whose cast loses their body, and releases everyone', () => {
    const { w, held, bodies } = fakeWorld(4);
    const d = new EventDirector(new Rng(4));
    d.register(pair());
    d.start('pair', w);
    bodies.delete(1);
    w.time = 1;
    d.step(w);
    expect(d.log[0]!.outcome).toBe('interrupted');
    expect(held.size).toBe(0);
  });

  it('is deterministic', () => {
    const go = () => {
      const { w } = fakeWorld(40);
      const d = new EventDirector(new Rng(9));
      d.params.maxRunning = 10;
      d.register(pair({ rate: 20 }));
      for (w.time = 0; w.time < 3600; w.time += 1) d.step(w);
      return d.log.map((e) => `${e.start} ${e.cast.join(',')} ${e.outcome}`);
    };
    expect(go()).toEqual(go());
  });
});

describe('confrontation model', () => {
  const outcomes = (audience: number, n = 600) => {
    const out: Record<string, number> = {};
    for (let k = 0; k < n; k++) {
      const c = new Confrontation({ ...personalityOf({ id: 9000 + k }), authority: 1 }, { ...personalityOf({ id: k }), authority: 0 }, new Rng(k));
      c.audience = audience;
      while (!c.outcome) c.answer(c.nextAuthorityMove());
      out[c.outcome] = (out[c.outcome] ?? 0) + 1;
    }
    return out;
  };

  it('in private most people back down; in front of a crowd fewer do (face-saving grows with the audience)', () => {
    const alone = outcomes(0);
    const crowd = outcomes(27);
    expect((alone.complied ?? 0) + (alone.deescalated ?? 0)).toBeGreaterThan(0.95 * 600);
    expect(crowd.sentOut ?? 0).toBeGreaterThan(3 * (alone.sentOut ?? 0) + 20);
    // ...and all three outcomes happen in front of a class.
    expect(crowd.complied).toBeGreaterThan(60);
    expect(crowd.deescalated).toBeGreaterThan(60);
    expect(crowd.sentOut).toBeGreaterThan(30);
  });

  it('keeps its choices for the inspector, probabilities adding to 1', () => {
    const c = new Confrontation({ ...personalityOf({ id: 1 }), authority: 1 }, { ...personalityOf({ id: 2 }), authority: 0 }, new Rng(5));
    c.audience = 10;
    c.answer(c.nextAuthorityMove());
    for (const ch of [c.lastAuthority!, c.lastSubject!]) expect(ch.options.reduce((s, o) => s + o.p, 0)).toBeCloseTo(1, 6);
  });
});

describe('audience', () => {
  it('a seated room turns to look, whispers, and settles once it is over; seated looks time out', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    sim.jump(SWAP_AT - 200);
    for (let k = 0; k < 90; k++) sim.step(SIM_DT); // everyone sat down
    const w = sim.eventWorld;
    // Something heated at the front of room F0-N0, between two of its people.
    const room = w.place('F0-N0')!;
    const focus = { x: (room.min.x + room.max.x) / 2, y: room.min.y, z: (room.min.z + room.max.z) / 2 };
    const a = new Audience(focus, [], new Rng(3), 0.7);
    a.heat = 0.9;
    let noise = 0;
    for (let k = 0; k < 20 * 30; k++) {
      sim.step(SIM_DT);
      a.step(w);
      noise = Math.max(noise, a.noise);
    }
    const [seated] = a.counts;
    expect(seated).toBeGreaterThan(10);
    expect(a.attention).toBeGreaterThan(0.5);
    expect(a.watching).toBeGreaterThan(8);
    expect(noise).toBeGreaterThan(0);
    a.end(w);
    for (let k = 0; k < 60 * 30; k++) {
      sim.step(SIM_DT);
      a.step(w);
    }
    expect(a.attention).toBeLessThan(0.1);
    expect(a.stoodUp).toBe(0);
    sim.dispose();
  }, 120_000);
});
