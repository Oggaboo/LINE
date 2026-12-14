/**
 * Crossings (src/traffic/street.ts, pedestrians.ts, traffic.ts, CrowdLine): people at a crossing
 * with lights of its own on a two-way street, with traffic. Who goes on red, after how long, with
 * what gap, who follows; drivers giving way at a zebra and to people crossing; and, whatever
 * anyone does, no vehicle ever drives into a person.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { CrowdLine, type PathSource } from '../src/crowd/crowdline';
import { extractNavData } from '../src/nav/navdata';
import { buildNavWorld, initNav } from '../src/nav/navmesh';
import { SIM_DT } from '../src/sim/protocol';
import { LaneGraph } from '../src/traffic/lanes';
import type { CrossingVisit } from '../src/traffic/pedestrians';
import { StreetLights } from '../src/traffic/street';
import { figureAt, lightAt, resolvePlan, SignalBank } from '../src/traffic/signals';
import { MOVER_STRIDE, TrafficSystem, type Walkers } from '../src/traffic/traffic';
import { MapBuilder } from '../src/world/builder';
import type { MapDef } from '../src/world/map';
import { crossing, crossingPlan, pavedBlock, road, STREET, type CrossingKind, type RoadDef, type SignalPlanDef } from '../src/world/streets';

/** The far kerb of the street (z) with `each` lanes each way. */
const farKerb = (each: number) => -5 + STREET.parkingWidth + 3.75 * 2 * each;

/**
 * An east-west street (a parking lane and `each` lanes each way) with a crossing at x = 0, 180 m
 * long (400 m with more than one lane each way: wide enough to need a long gap, long enough to see it).
 */
function street(kind: CrossingKind, plan?: SignalPlanDef, each = 1): MapDef {
  const b = new MapBuilder();
  const zN = farKerb(each);
  const h = each > 1 ? 200 : 90;
  b.box([-h - 10, -1, -30], [h + 10, 0, zN + 26], 'road');
  pavedBlock(b, [-h, -25, h, -5], 4);
  pavedBlock(b, [-h, zN, h, zN + 20], 4);
  const drive = (dir: 1 | -1) => Array.from({ length: each }, () => ({ width: 3.75, dir, use: 'drive' as const }));
  const r: RoadDef = {
    id: 'st',
    name: 'Street',
    axis: 'x',
    rect: [-h, -5, h, zN],
    lanes: [{ width: STREET.parkingWidth, dir: 1, use: 'park' }, ...drive(1), ...drive(-1)],
    limit: 13.4,
  };
  road(b, r, { bayGaps: [[-3, 3]] });
  crossing(b, r, { id: 'x', at: 0, kind, ...(plan ? { plan } : {}) });
  b.point('south', -10, STREET.kerb, -15);
  b.point('north', -10, STREET.kerb, zN + 10);
  return b.build({ id: 'street', name: 'Street', description: 'test', spawn: { position: { x: 0, y: 0.2, z: -15 }, yaw: 0 }, navCellSize: 0.2 });
}

interface Run {
  lights: StreetLights;
  traffic: TrafficSystem;
  /** Moving vehicles that had someone inside their footprint (counted per check). */
  hits: number;
  /** People who got across. */
  across: number;
  arrived: number;
  /** Times a moving vehicle's front was on the crossing with someone there within 0.3 m of its side (checked every third tick). */
  conflicts: number;
  /** The hardest any vehicle braked (m/s²), and how many times one braked harder than 4 m/s² from over 5 m/s. */
  hardest: number;
  hardBrakes: number;
}

/**
 * Runs `seconds` of the street: traffic both ways at `perHour` each, people arriving at the
 * crossing on both pavements (`perMinute` in all) and crossing.
 */
async function run(kind: CrossingKind, opts: { plan?: SignalPlanDef; perHour: number; perMinute: number; seconds: number; seed: number; compliance?: number; waits?: number[]; each?: number; speeds?: [number, number] }): Promise<Run> {
  await initNav();
  const each = opts.each ?? 1;
  const zN = farKerb(each);
  const m = street(kind, opts.plan, each);
  const nav = buildNavWorld(m);
  const ext = { x: 1, y: 1.5, z: 1 };
  const paths: PathSource = (from, to, out, max) => {
    const r = nav.query.computePath(from, to, { filter: nav.filter, halfExtents: ext, maxStraightPathPoints: max });
    if (!r.success) return 0;
    const n = Math.min(r.path.length, max);
    for (let k = 0; k < n; k++) {
      out[k * 3] = r.path[k]!.x;
      out[k * 3 + 1] = r.path[k]!.y;
      out[k * 3 + 2] = r.path[k]!.z;
    }
    return n;
  };
  const crowd = new CrowdLine(extractNavData(nav.navMesh, nav.query, m.points.map((p) => p.position)), paths, 400);
  const r = m.roads![0]!;
  crowd.setRoads(Float32Array.from([...r.rect, r.y ?? 0]));
  const lights = new StreetLights(m, (i) => i, opts.seed);
  if (opts.compliance) lights.people.params.compliance = opts.compliance;
  crowd.setCrossings(lights.rects());
  const zebras = (m.crossings ?? []).filter((c) => c.kind === 'zebra');
  crowd.setZebras(Float32Array.from(zebras.flatMap((c) => [...c.rect])));
  const g = new LaneGraph(m);
  const rng = new Rng(opts.seed);
  const traffic = new TrafficSystem(g, rng.fork('traffic'));
  // Lanes 1..each go east, each+1..2 each west; the flow each way split between its lanes.
  const lane = (k: number) => g.linkById(`lane:st:${k}`)!.index;
  traffic.setFlows(Array.from({ length: 2 * each }, (_, k) => ({ source: lane(k + 1), perHour: opts.perHour / each, to: [{ sink: lane(k + 1), weight: 1 }] })), 0);
  const pos = new Float64Array(3);
  const vel = new Float64Array(3);
  const walkers: Walkers = {
    forEachNear: (x, y, z, rr, fn) => crowd.forEachNear(x, y, z, rr, (i) => {
      crowd.position(i, pos);
      crowd.velocity(i, vel);
      fn(pos[0]!, pos[1]!, pos[2]!, vel[0]!, vel[2]!, crowd.walkerFlags(i));
    }),
  };
  const movers = new Float32Array(MOVER_STRIDE * 64);
  const people = rng.fork('people');
  const goals: number[] = [];
  let nextAt = 0;
  const out: Run = { lights, traffic, hits: 0, across: 0, arrived: 0, conflicts: 0, hardest: 0, hardBrakes: 0 };
  const braking = new Set<number>();
  const lastV = new Map<number, number>();
  const done = new Set<number>();
  // Seconds each person has been held at the kerb (waiting to step off), until they're in the road.
  const held: number[] = [];
  const stepped = new Set<number>();
  let tick = 0;
  for (let t = 0; t < opts.seconds; t += SIM_DT) {
    // Arrivals: a Poisson stream, half on each side, each heading straight over.
    while (nextAt <= t && crowd.count < 400) {
      const south = people.next() < 0.5;
      const x = people.range(-1.3, 1.3);
      crowd.add({ x, y: STREET.kerb, z: south ? -8 : zN + 3 }, people.range(...(opts.speeds ?? [1.2, 1.6])));
      const k = crowd.count - 1;
      const gz = south ? zN + 7.3 : -12;
      crowd.setGoal(k, { x: people.range(-2, 2), y: STREET.kerb, z: gz });
      goals[k] = gz;
      out.arrived++;
      nextAt += -Math.log(1 - people.next()) / (opts.perMinute / 60);
    }
    lights.step(SIM_DT, t, crowd);
    crowd.setWalk(lights.walk);
    traffic.step(SIM_DT, t, walkers);
    const n = traffic.writeMovers(movers);
    crowd.setMovers(movers, n);
    crowd.step(SIM_DT, tick++, null);
    for (const i of traffic.indices) {
      const st = traffic.state(i);
      const v0 = lastV.get(st.id);
      if (v0 !== undefined) {
        const dec = (v0 - st.v) / SIM_DT;
        out.hardest = Math.max(out.hardest, dec);
        // One event per stop: from the first tick over 4 m/s² until it's braking gently again.
        if (dec > 4 && v0 > 5 && !braking.has(st.id)) {
          braking.add(st.id);
          out.hardBrakes++;
        } else if (dec < 2) braking.delete(st.id);
      }
      lastV.set(st.id, st.v);
    }
    // Anyone inside a moving vehicle's footprint?
    if (tick % 3 === 0) {
      for (let v = 0; v < n; v++) {
        const o = v * MOVER_STRIDE;
        if (Math.hypot(movers[o + 7]!, movers[o + 8]!) < 0.3) continue;
        crowd.forEachNear(movers[o]!, movers[o + 1]!, movers[o + 2]!, 4, (i) => {
          crowd.position(i, pos);
          const dx = pos[0]! - movers[o]!;
          const dz = pos[2]! - movers[o + 2]!;
          const a = dx * movers[o + 3]! + dz * movers[o + 4]!;
          const l = -dx * movers[o + 4]! + dz * movers[o + 3]!;
          if (Math.abs(a) < movers[o + 5]! + 0.1 && Math.abs(l) < movers[o + 6]! + 0.1) out.hits++;
          // On the crossing (x within 1.5 m of 0) in this vehicle's path, while its front is on it too.
          const fx = movers[o]! + movers[o + 3]! * movers[o + 5]!;
          if (Math.abs(pos[0]!) < 1.6 && Math.abs(fx) < 1.6 && Math.abs(pos[2]! - movers[o + 2]!) < movers[o + 6]! + 0.3) {
            out.conflicts++;
          }
        });
      }
      for (let i = 0; i < crowd.count; i++) {
        if (done.has(i)) continue;
        crowd.position(i, pos);
        if (!stepped.has(i)) {
          if (crowd.kerbHold(i) !== -1) held[i] = (held[i] ?? 0) + 3 * SIM_DT;
          if (pos[2]! > -4 && pos[2]! < zN - 1.2) {
            stepped.add(i);
            opts.waits?.push(held[i] ?? 0);
          }
        }
        if ((goals[i]! > 0 && pos[2]! > zN + 1.3) || (goals[i]! < 0 && pos[2]! < -6.5)) {
          done.add(i);
          out.across++;
        }
      }
    }
  }
  return out;
}

/**
 * The rate of going on red (per second waited) in each bin of waiting time: those who went in
 * it over the seconds everyone spent waiting in it (those served by the green figure count up to
 * their wait).
 */
function hazardByWait(went: number[], served: number[], bins: number[]): number[] {
  return bins.slice(0, -1).map((lo, k) => {
    const hi = bins[k + 1]!;
    const atRisk = [...went, ...served].reduce((sum, w) => sum + Math.max(0, Math.min(w, hi) - lo), 0);
    const gone = went.filter((w) => w >= lo && w < hi).length;
    return atRisk ? gone / atRisk : 0;
  });
}

/**
 * From visits at a red figure, two rates per second waited in each bin of waiting time, the
 * risk set the same for both: everyone who arrived on red, until they stepped off, the green
 * figure came, they walked off or the run ended. `deciding`: deciding to go on red (the eager,
 * who go at the first gap whatever the wait, left out; each visit at risk until its decision);
 * `stepping`: stepping off on red (everyone; at risk until the visit ended), which is what a
 * study timing people at the kerb sees.
 */
function visitHazards(visits: CrossingVisit[], bins: number[]): { deciding: number[]; stepping: number[] } {
  const inBin = (lo: number, hi: number) => (w: number) => Math.max(0, Math.min(w, hi) - lo);
  const deciding = bins.slice(0, -1).map((lo, k) => {
    const hi = bins[k + 1]!;
    const atRisk = visits.reduce((sum, v) => sum + inBin(lo, hi)(v.decided ?? v.ended), 0);
    const gone = visits.filter((v) => v.decided !== undefined && !v.eager && v.decided >= lo && v.decided < hi).length;
    return atRisk ? gone / atRisk : 0;
  });
  const stepping = bins.slice(0, -1).map((lo, k) => {
    const hi = bins[k + 1]!;
    const atRisk = visits.reduce((sum, v) => sum + inBin(lo, hi)(v.ended), 0);
    const gone = visits.filter((v) => v.end === 'red' && v.ended >= lo && v.ended < hi).length;
    return atRisk ? gone / atRisk : 0;
  });
  return { deciding, stepping };
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)]! : NaN;
};

// Traffic rests on green 60 s, then 10 s of walk: up to about 70 s at a red figure.
const PLAN: SignalPlanDef = { phases: [{ go: ['+x', '-x'], green: 60 }, { go: [], green: 10, walk: true }] };

describe('crossings', () => {
  it('at a red figure, going on red grows likelier with the wait, gaps taken are about 4 s, some follow, and nobody is hit (four seeds)', async () => {
    const went: number[] = [];
    const served: number[] = [];
    const visits: CrossingVisit[] = [];
    let overtaken = 0;
    const gaps: number[] = [];
    let waited = 0;
    let followed = 0;
    let hits = 0;
    let emergencies = 0;
    let horns = 0;
    let across = 0;
    let arrived = 0;
    for (const seed of [1, 2, 3, 4]) {
      const r = await run('signal', { plan: PLAN, perHour: 400, perMinute: 4, seconds: 900, seed });
      const st = r.lights.people.stats;
      went.push(...st.waits);
      served.push(...st.served);
      r.lights.people.finish();
      visits.push(...st.visits);
      overtaken += st.overtaken.length;
      gaps.push(...st.gaps.filter((g) => g < Infinity));
      waited += st.waited;
      followed += st.followed;
      hits += r.hits;
      emergencies += r.traffic.stats().emergencies;
      horns += r.traffic.stats().horns.person;
      across += r.across;
      arrived += r.arrived;
    }
    const bins = [0, 20, 40, 70];
    const h = hazardByWait(went, served, bins);
    const share = went.length / Math.max(1, waited);
    const vh = visitHazards(visits, bins);
    const decided = visits.filter((v) => v.decided !== undefined);
    const ends = (e: CrossingVisit['end']) => visits.filter((v) => v.end === e).length;
    const pct = (a: number[]) => a.map((x) => (100 * x).toFixed(2) + '%').join(', ');
    console.log(
      `visits at red ${visits.length}: ended on red ${ends('red')}, by the green ${ends('green')}, walked off ${ends('left')}, still waiting ${ends('open')}; ` +
        `decided to go ${decided.length} (eager ${decided.filter((v) => v.eager).length}), overtaken by the green ${overtaken}; ` +
        `per second at risk, 0-20, 20-40, 40-70 s: deciding ${pct(vh.deciding)}, stepping off ${pct(vh.stepping)}`,
    );
    console.log(
      `waited at red ${waited}, went on red ${went.length} (${(100 * share).toFixed(0)}%), followed ${followed}; ` +
        `going on red per second waited, 0-20, 20-40, 40-70 s: ${h.map((x) => (100 * x).toFixed(2) + '%').join(', ')} (time at risk counted); ` +
        `gaps taken: median ${median(gaps).toFixed(1)} s (n ${gaps.length}, none coming ${went.length - gaps.length}); ` +
        `honks at them ${horns}; across ${across} of ${arrived}; hits ${hits}; emergency stops ${emergencies}`,
    );
    expect(hits).toBe(0);
    expect(emergencies).toBe(0);
    // Rising with the wait (the eager go at once, so compare the later bins).
    expect(h[2]!).toBeGreaterThan(h[1]!);
    // Deciding and stepping off told apart: every visit accounted for once; deciding rises
    // steadily with the wait (the model's hazard); some decisions are overtaken by the green.
    expect(ends('red') + ends('green') + ends('left') + ends('open')).toBe(visits.length);
    expect(ends('red')).toBe(went.length);
    expect(overtaken).toBeGreaterThan(0);
    expect(decided.length).toBe(ends('red') + overtaken + decided.filter((v) => v.end === 'left' || v.end === 'open').length);
    expect(vh.deciding[1]!).toBeGreaterThan(vh.deciding[0]!);
    expect(vh.deciding[2]!).toBeGreaterThan(vh.deciding[1]!);
    expect(median(gaps)).toBeGreaterThan(3);
    expect(median(gaps)).toBeLessThan(6.5);
    expect(followed).toBeGreaterThan(0);
    expect(across).toBeGreaterThan(arrived * 0.8);
  }, 600_000);

  it('at a zebra drivers give way: people wait far less than at a plain crossing, and nobody is hit (four seeds)', async () => {
    const res: Record<string, { waits: number[]; hits: number; em: number; across: number; arrived: number }> = {};
    for (const kind of ['zebra', 'plain'] as const) {
      const r = { waits: [] as number[], hits: 0, em: 0, across: 0, arrived: 0 };
      for (const seed of [1, 2, 3, 4]) {
        const out = await run(kind, { perHour: 500, perMinute: 4, seconds: 600, seed, waits: r.waits });
        r.hits += out.hits;
        r.em += out.traffic.stats().emergencies;
        r.across += out.across;
        r.arrived += out.arrived;
      }
      res[kind] = r;
    }
    const z = res.zebra!;
    const p = res.plain!;
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
    console.log(`kerb waits: zebra mean ${mean(z.waits).toFixed(1)} s (n ${z.waits.length}), plain ${mean(p.waits).toFixed(1)} s (n ${p.waits.length}); across ${z.across}/${z.arrived} and ${p.across}/${p.arrived}; hits ${z.hits} and ${p.hits}; emergency stops ${z.em} and ${p.em}`);
    expect(z.hits + p.hits).toBe(0);
    expect(z.em + p.em).toBe(0);
    expect(mean(z.waits)).toBeLessThan(mean(p.waits) * 0.6);
    expect(z.across).toBeGreaterThan(z.arrived * 0.9);
  }, 600_000);

  it('a crossing on a stage on demand: traffic rests on green until someone presses, then people walk', () => {
    const plan = resolvePlan(crossingPlan('x', { minGreen: 20, walk: 8 }));
    const bank = new SignalBank([plan]);
    const walkAtT = (t: number) => figureAt(plan, 'x', t, 3).figure === 'walk';
    let t = 0;
    const dt = 1 / 30;
    // Nobody presses for two minutes: traffic green throughout.
    let walked = false;
    for (; t < 120; t += dt) {
      bank.step(t, dt);
      walked ||= walkAtT(t);
      expect(lightAt(plan, '+x', t).light).toBe('green');
    }
    expect(walked).toBe(false);
    // A press: amber, all-red, then the walk, within 6 s; then the traffic again.
    bank.call(plan);
    const pressed = t;
    let walkAt = -1;
    for (; t < pressed + 60; t += dt) {
      bank.step(t, dt);
      if (walkAt < 0 && walkAtT(t)) walkAt = t - pressed;
    }
    expect(walkAt).toBeGreaterThan(4.9);
    expect(walkAt).toBeLessThan(6);
    expect(lightAt(plan, '+x', t - dt).light).toBe('green'); // as stepped last
    // A junction's stage on demand is skipped when nobody has pressed: the cycle is shorter.
    const j = resolvePlan({ phases: [{ go: ['+x', '-x'], green: 30 }, { go: ['+z', '-z'], green: 20 }, { go: [], green: 12, walk: true, demand: true }] });
    const jb = new SignalBank([j]);
    let stage = false;
    for (let u = 0; u < 300; u += dt) {
      jb.step(u, dt);
      stage ||= figureAt(j, 'x', u, 0).figure === 'walk';
    }
    expect(stage).toBe(false);
    jb.call(j);
    for (let u = 300; u < 400; u += dt) {
      jb.step(u, dt);
      stage ||= figureAt(j, 'x', u, 0).figure === 'walk';
    }
    expect(stage).toBe(true);
  });

  it('someone who has decided to go on red, at the kerb waiting for a gap, stays decided: one wait, not two', () => {
    // A crowd of one: held by the red figure until they decide, then waiting for a gap that never comes.
    let going = 0;
    const calls: number[] = [];
    const crowd = {
      count: 1,
      position: (_i: number, out: Float64Array) => out.fill(0),
      kerbHold: () => (going > 0 ? -2 : 0),
      crossingOnRed: () => -1,
      setCrossOnRed: (_i: number, gap: number) => {
        going = gap;
        calls.push(gap);
      },
      takeRedSteps: () => [],
      crossingAt: () => 0,
    };
    const people = new StreetLights({ roads: [], junctions: [], signals: [], crossings: [] }, (i) => i, 1).people;
    people.params.eager = 1; // goes as soon as there's a gap
    for (let t = 0; t < 12; t += SIM_DT) people.step(SIM_DT, t, crowd, [0], () => false, () => {});
    expect(calls.length).toBe(1);
    expect(calls[0]!).toBeGreaterThan(0);
    expect(people.stats.waited).toBe(1);
  });

  it('a press during the countdown is answered next time round; while the "wait" lamp is lit the plan stays called', () => {
    const plan = resolvePlan(crossingPlan('x', { minGreen: 20, walk: 12 }));
    const bank = new SignalBank([plan]);
    const dt = 1 / 30;
    const fig = (t: number) => figureAt(plan, 'x', t, 4).figure;
    let t = 0;
    for (; t < 30; t += dt) bank.step(t, dt);
    bank.call(plan);
    // On to the countdown of that walk, and press again then.
    for (; fig(t) !== 'clear'; t += dt) bank.step(t, dt);
    bank.call(plan);
    for (; fig(t) === 'clear'; t += dt) bank.step(t, dt);
    expect(plan.called).toBe(true);
    // The stage comes round again: after the traffic's minimum green, amber and all-red.
    const end = t;
    let again = -1;
    for (; t < end + 90; t += dt) {
      bank.step(t, dt);
      if (again < 0 && fig(t) === 'walk') again = t - end;
    }
    expect(again).toBeGreaterThan(19);
    expect(again).toBeLessThan(35);
    expect(plan.called).toBe(false);
  });

  it('going on red over two lanes each way: gaps counted lane by lane, nobody hit, no emergency stops (two seeds)', async () => {
    let hits = 0;
    let em = 0;
    let hardest = 0;
    let hard = 0;
    let went = 0;
    let conflicts = 0;
    for (const seed of [1, 2]) {
      const r = await run('signal', { plan: PLAN, perHour: 600, perMinute: 4, seconds: 600, seed, each: 2 });
      hits += r.hits;
      em += r.traffic.stats().emergencies;
      hardest = Math.max(hardest, r.hardest);
      hard += r.hardBrakes;
      went += r.lights.people.stats.wentOnRed;
      conflicts += r.conflicts;
    }
    console.log(`two lanes each way: went on red ${went}; hits ${hits}; emergency stops ${em}; braking harder than 4 m/s² from over 5 m/s ${hard} times (hardest ${hardest.toFixed(1)} m/s²); on the crossing in a moving vehicle's path ${conflicts}`);
    expect(went).toBeGreaterThan(0);
    expect(hits).toBe(0);
    expect(em).toBe(0);
    // Not yet right (a known limit, docs/engine/traffic.md): people on red don't look again at
    // each lane, so a driver who couldn't have seen them coming sometimes stops hard (about one in
    // four crossings over four lanes). Kept from getting worse.
    expect(conflicts).toBeLessThanOrEqual(2);
    expect(hard).toBeLessThanOrEqual(10);
  }, 600_000);

  it('slow walkers (0.7 to 1.6 m/s) still on the crossing when the walk ends: drivers wait for them (two seeds)', async () => {
    let hits = 0;
    let em = 0;
    let conflicts = 0;
    let across = 0;
    let arrived = 0;
    for (const seed of [5, 6]) {
      const r = await run('signal', { plan: { phases: [{ go: ['+x', '-x'], green: 20 }, { go: [], green: 10, walk: true }] }, perHour: 500, perMinute: 8, seconds: 600, seed, speeds: [0.7, 1.6] });
      hits += r.hits;
      em += r.traffic.stats().emergencies;
      conflicts += r.conflicts;
      across += r.across;
      arrived += r.arrived;
    }
    console.log(`slow walkers: across ${across} of ${arrived}; hits ${hits}; emergency stops ${em}; on the crossing in a moving vehicle's path ${conflicts}`);
    expect(hits).toBe(0);
    expect(em).toBe(0);
    expect(conflicts).toBe(0);
    expect(across).toBeGreaterThan(arrived * 0.8);
  }, 600_000);
});
