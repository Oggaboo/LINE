/**
 * Reactions to a blocked way (docs/engine/reactions.md): three people stand chatting in front of
 * the stairwell door at a room swap; the player stands in it; the choice and the stair flow
 * people judge by.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { SIM_DT } from '../src/sim/protocol';
import { RouteChoice } from '../src/sim/route-choice';
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';
import { SWAP_AT } from './fixtures/building';
import { DUTY, registerBlockFixture } from './fixtures/blocking';

registerBlockFixture();

/**
 * In the ground floor's stairwell doorway (x 9.1 .. 10.9 at z -1.5): two in the opening, one just
 * behind. Only someone squeezing past, shoulders turned, gets through the gaps.
 */
const PLUG = [
  { x: 9.55, z: -1.5 },
  { x: 10.45, z: -1.5 },
  { x: 10.0, z: -2.0 },
];
/** In the corridor in front of that door: in the way, but there's room to go round. */
const HUDDLE = [
  { x: 9.3, z: -0.8 },
  { x: 10.0, z: -0.3 },
  { x: 10.7, z: -0.8 },
];

async function swap(
  map: string,
  opts: { huddle?: Array<{ x: number; z: number }>; player?: { x: number; y: number; z: number }; playerLeaves?: number; seconds?: number } = {},
) {
  const sim = await Simulation.create(loadMap(map), 1, { npcs: 0, crowd: 'crowdline' });
  sim.jump(SWAP_AT - 60);
  if (opts.huddle) opts.huddle.forEach((p, k) => sim.hold(k, { x: p.x, y: 0, z: p.z }, 0));
  if (opts.player) sim.player = opts.player;
  let released = NaN;
  let seatedAt = NaN;
  while (sim.clock.time < SWAP_AT + (opts.seconds ?? 300)) {
    sim.step(SIM_DT);
    if (opts.playerLeaves !== undefined && sim.clock.time > SWAP_AT + opts.playerLeaves) sim.player = null;
    if (opts.huddle && Number.isNaN(released) && sim.clock.time > SWAP_AT && [0, 1, 2].every((r) => !sim.isHeld(r))) released = sim.clock.time - SWAP_AT;
    const s = sim.scheduleStats!;
    if (Number.isNaN(seatedAt) && sim.clock.time > SWAP_AT + 5 && s.atSlot === s.scheduled - (map === 'fixture-block' ? 1 : 0)) seatedAt = sim.clock.time - SWAP_AT;
  }
  return { sim, released, seatedAt };
}

describe('reactions: people standing in the way', () => {
  it('a queue asks to get past and squeezes past; the person on duty tells them to move; everyone gets there', async () => {
    const { sim, released, seatedAt } = await swap('fixture-block', { huddle: PLUG });
    const st = sim.reactions.stats;
    const lines = (kind: string, to?: number[]) => sim.speech.filter((l) => l.kind === kind && (!to || to.includes(l.to))).length;
    expect(lines('ask', [0, 1, 2]) + lines('askAgain', [0, 1, 2])).toBeGreaterThan(3); // "excuse me"
    expect(st.ignored + st.madeRoom).toBeGreaterThan(0); // the people asked answer (or don't)
    // Someone with authority came over and told them to move, and they did.
    const order = sim.speech.find((l) => l.kind === 'order' && [0, 1, 2].includes(l.to));
    expect(order?.agent).toBe(DUTY);
    expect(lines('comply')).toBeGreaterThan(0);
    expect(released).toBeLessThan(150);
    // Everyone (the three included) in their new seats, within the five minutes.
    expect(seatedAt).toBeLessThan(300);
    sim.dispose();
  }, 120_000);

  it('with nobody to move them on they stay; people still get past them, and nobody is stuck for good', async () => {
    // Getting past takes a while: the gaps either side, between them and the door jambs, are a
    // few centimetres narrower than a person, so only someone squeezing past gets through (and
    // they don't until they've been held up long enough to try). Over seeds 1-8, 97% of the 61
    // are in their seats after five minutes and 99.6% after ten; the odd one is still squeezing
    // through at fifteen (docs/engine/reactions.md). Stuck for good is what mustn't happen:
    // nobody still on their way has been held up for more than a minute on end.
    const { sim } = await swap('fixture-building', { huddle: HUDDLE, seconds: 900 });
    expect([0, 1, 2].every((r) => sim.isHeld(r))).toBe(true);
    expect(sim.reactions.stats.orders).toBe(0);
    const s = sim.scheduleStats!;
    expect(s.atSlot).toBeGreaterThanOrEqual(s.scheduled - 3 - 1); // all but the three, give or take one
    for (let a = 3; a < sim.agentCount; a++) expect(sim.backend.heldTime?.(a) ?? 0).toBeLessThan(60);
    sim.dispose();
  }, 120_000);

  it('with nobody with authority in sight or earshot, someone held up goes and fetches them', async () => {
    const { sim, released } = await swap('fixture-fetch', { huddle: PLUG });
    const st = sim.reactions.stats;
    expect(st.fetched).toBeGreaterThan(0);
    expect(st.reported).toBeGreaterThan(0);
    const report = sim.speech.find((l) => l.kind === 'report');
    expect(report?.to).toBe(DUTY);
    const order = sim.speech.find((l) => l.kind === 'order' && [0, 1, 2].includes(l.to));
    expect(order?.agent).toBe(DUTY);
    expect(released).toBeLessThan(300);
    sim.dispose();
  }, 120_000);

  it('choices are drawn from the scored options (softmax), and the inspector shows them', async () => {
    const { sim } = await swap('fixture-block', { huddle: PLUG });
    let seen = 0;
    for (let a = 0; a < sim.agentCount; a++) {
      const i = sim.inspect(a);
      if (!i) continue;
      seen++;
      const total = i.options.reduce((s, o) => s + o.p, 0);
      expect(total).toBeCloseTo(1, 6);
      expect(i.options.find((o) => o.option === i.chosen)!.p).toBeGreaterThan(0);
      expect(i.annoyance).toBeGreaterThanOrEqual(0);
      expect(i.annoyance).toBeLessThanOrEqual(1);
    }
    expect(seen).toBeGreaterThan(5);
    sim.dispose();
  }, 120_000);

  it('is deterministic: the same seed says the same things at the same times', async () => {
    const a = await swap('fixture-block', { huddle: PLUG });
    const b = await swap('fixture-block', { huddle: PLUG });
    const said = (s: Simulation) => s.speech.map((l) => `${l.t.toFixed(3)} ${l.agent} ${l.kind} ${l.to} ${l.text}`);
    expect(said(a.sim)).toEqual(said(b.sim));
    expect(a.sim.stateHash()).toBe(b.sim.stateHash());
    a.sim.dispose();
    b.sim.dispose();
  }, 240_000);
});

describe('reactions: the player in the way', () => {
  it('people say excuse me to a player standing in the stairwell door and squeeze past; the person on duty tells them to move', async () => {
    // The player stands in the doorway for two minutes of the swap, then walks off.
    const { sim, seatedAt } = await swap('fixture-block', { player: { x: 10, y: 0, z: -1.6 }, playerLeaves: 120 });
    const toPlayer = sim.speech.filter((l) => l.to === -2);
    expect(toPlayer.filter((l) => l.kind === 'ask' || l.kind === 'askAgain').length).toBeGreaterThan(2);
    expect(sim.reactions.stats.squeezes).toBeGreaterThan(0); // shoulders turned, past them
    const told = toPlayer.find((l) => l.kind === 'orderPlayer');
    expect(told?.agent).toBe(DUTY);
    expect(seatedAt).toBeLessThan(300); // once the player has gone, everyone gets there
    sim.dispose();
  }, 120_000);
});

describe('route choice: a blocked staircase', () => {
  it('a stalled core counts as slow only while people can see why (someone standing in the way)', () => {
    const rc = new RouteChoice(
      [
        { id: 'a', rect: [0, 0, 4, 4], y0: 0, y1: 3.5 },
        { id: 'b', rect: [40, 0, 44, 4], y0: 0, y1: 3.5 },
      ],
      new Rng(1),
    );
    const pos = new Float64Array(3);
    // Ten people at core a's foot, waiting to go up; nobody gets onto the stairs.
    const at = (a: number, out: Float64Array) => {
      out[0] = 2 + (a % 5) * 0.6;
      out[1] = 0;
      out[2] = 6 + Math.floor(a / 5) * 0.6;
    };
    for (let a = 0; a < 10; a++) {
      at(a, pos);
      rc.choose(a, { x: pos[0]!, y: 0, z: pos[2]! }, { x: 2, y: 3.5, z: 2 }, at);
    }
    const committedTo = (k: number) => rc.load()[k]!;
    expect(committedTo(0) + committedTo(1)).toBe(10);
    const k = committedTo(0) >= committedTo(1) ? 0 : 1;
    const out: number[] = [];
    for (let t = 0; t < 30; t += 1 / 30) rc.update(t, at, () => true, out);
    // A stall people can't see the cause of: still judged by the map's flow.
    expect(rc.flowOf(k)).toBe(1);
    rc.setObstructed(k, true);
    for (let t = 30; t < 60; t += 1 / 30) rc.update(t, at, () => true, out);
    // Someone standing in the way, nothing moving: it looks as blocked as it is.
    expect(rc.flowOf(k)).toBeLessThan(0.1);
    rc.setObstructed(k, false);
    expect(rc.flowOf(k)).toBe(1);
  });
});
