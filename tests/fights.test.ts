/**
 * The models a fight is built from (docs/engine/events.md): the scuffle, the spectators and
 * rumours. School-free: the test building, and fake worlds.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import type { EventWorld } from '../src/events/world';
import { personalityOf } from '../src/population/records';
import { SIM_DT } from '../src/sim/protocol';
import { Simulation } from '../src/sim/simulation';
import { Rumours } from '../src/social/rumours';
import { Scuffle } from '../src/social/scuffle';
import { SPECTATOR_PARAMS, Spectators } from '../src/social/spectators';
import { loadMap } from '../src/world/maps';
import { registerFixture, SWAP_AT } from './fixtures/building';

registerFixture();

describe('scuffle', () => {
  /** How often it gets to blows, out of n random pairs, with this many watching. */
  const toBlows = (watching: number, n = 400) => {
    let fights = 0;
    for (let k = 0; k < n; k++) {
      const s = new Scuffle(personalityOf({ id: k }), personalityOf({ id: 5000 + k }), 0.6, new Rng(k));
      s.watching = watching;
      s.noise = watching > 10 ? 0.5 : 0;
      while (s.stage !== 'over' && s.beats < 20) {
        s.next();
        if (s.stage === 'fighting') {
          fights++;
          break;
        }
      }
    }
    return fights / n;
  };

  it('a crowd eggs them on: more fights come to blows in front of one', () => {
    const alone = toBlows(0);
    const crowd = toBlows(40);
    expect(crowd).toBeGreaterThan(alone + 0.1);
  });

  it('someone held back backs off more often', () => {
    let free = 0;
    let held = 0;
    for (let k = 0; k < 400; k++) {
      for (const hold of [0, 0.8]) {
        const s = new Scuffle(personalityOf({ id: k }), personalityOf({ id: 7000 + k }), 0.6, new Rng(k + 1));
        s.held[0] = s.held[1] = hold;
        while (s.stage !== 'over' && s.beats < 20) s.next();
        if (s.backedOff >= 0) hold ? held++ : free++;
      }
    }
    expect(held).toBeGreaterThan(free * 1.3);
  });
});

describe('rumours', () => {
  /** A fake world with nobody near anybody: only phones and videos carry it. */
  const world = { time: 0, hasBody: () => false, isSeated: () => false } as unknown as EventWorld & { time: number };
  // A line of people, each with the next five as contacts.
  const contacts = (r: number) => (r < 300 ? [r + 1, r + 2, r + 3, r + 4, r + 5] : []);

  it('drifts as it is retold: people end up believing different versions', () => {
    const rs = new Rumours(new Rng(1), contacts);
    const rm = rs.start('fight', [100, 200], 0, 0);
    rs.saw(0, rm.id, 0);
    for (let r = 0; r < 300; r++) if (rs.belief(r, rm.id)) rs.phone(r, rm.id, 0);
    const st = rs.stats(rm.id);
    expect(st.knowers).toBeGreaterThan(250);
    expect(st.versions[1]!).toBeGreaterThan(st.knowers * 0.1); // the wrong version, for plenty
    expect(st.versions[0]!).toBeGreaterThan(st.versions[1]!); // the true one still the commoner
  });

  it('a video goes round by itself, and is believed', () => {
    const rs = new Rumours(new Rng(2), contacts);
    const rm = rs.start('fight', [1, 2], 0, 0);
    rs.filmed(0, rm.id, 0);
    for (world.time = 0; world.time < 1800; world.time += 2) rs.step(world);
    const st = rs.stats(rm.id);
    expect(st.byVia.video).toBeGreaterThan(30);
    expect(st.versions[1]).toBe(0);
  });
});

describe('spectators', () => {
  it('a crowd forms round a scene, spaced, at a distance, and goes when told', async () => {
    const sim = await Simulation.create(loadMap('fixture-building'), 1, { npcs: 0, crowd: 'crowdline' });
    sim.jump(SWAP_AT - 20);
    for (let k = 0; k < 35 * 30; k++) sim.step(SIM_DT); // the swap: the corridor is busy
    const w = sim.eventWorld;
    const focus = { x: 0, y: 0, z: 0 }; // the ground-floor corridor
    const crowd = new Spectators(focus, [], new Rng(4));
    crowd.intensity = 0.9;
    const heard: number[] = [];
    w.forEachNear(0, 0, 0, 30, (r) => heard.push(r));
    crowd.attract(w, heard);
    for (let k = 0; k < 30 * 30; k++) {
      sim.step(SIM_DT);
      crowd.step(w);
    }
    expect(crowd.watching).toBeGreaterThan(5);
    // Spots: none inside the scene, and spaced apart.
    const spots: Array<[number, number]> = [];
    const p = new Float64Array(3);
    for (const r of crowd.members()) {
      if (!w.arrived(r)) continue;
      w.positionOf(r, p);
      spots.push([p[0]!, p[2]!]);
      expect(Math.hypot(p[0]! - focus.x, p[2]! - focus.z)).toBeGreaterThan(SPECTATOR_PARAMS.near * 0.7);
    }
    let close = 0;
    for (let i = 0; i < spots.length; i++) for (let j = i + 1; j < spots.length; j++) if (Math.hypot(spots[i]![0] - spots[j]![0], spots[i]![1] - spots[j]![1]) < 0.4) close++;
    expect(close).toBeLessThanOrEqual(1);
    // Someone with authority sends them away: within a minute, nobody is still standing there.
    crowd.authorityHere = true;
    crowd.disperse(w, heard[0]!);
    for (let k = 0; k < 60 * 30; k++) {
      sim.step(SIM_DT);
      crowd.step(w);
    }
    expect(crowd.watching).toBe(0);
    expect(crowd.members().filter((r) => w.isHeld(r)).length).toBe(0);
    sim.dispose();
  }, 120_000);
});
