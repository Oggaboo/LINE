/**
 * Traffic (src/traffic/): the ring road of Tadaki et al. 2013 (free at 25 cars, jammed at 32 and
 * 34, waves travelling back at 15 to 25 km/h); a queue moving off at a green light (headways and
 * start-up lost time as the Highway Capacity Manual has them); giving way at a junction without
 * signals; turning left across a stream of oncoming traffic as the lights change; someone on a
 * side road getting into a queue on the main road; an hour on a grid of junctions
 * without a deadlock or two cars in the same place; overtaking on a two-lane road, but not by a
 * lane that goes the long way round; stopping for someone in the road; pedestrian stages.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { LaneGraph } from '../src/traffic/lanes';
import { lightAt, resolvePlan, walkAt, walkClearance } from '../src/traffic/signals';
import { TrafficSystem, VEHICLE_STRIDE, type Walkers } from '../src/traffic/traffic';
import type { JunctionDef, LaneDef, RoadDef } from '../src/world/streets';

const DT = 1 / 30;

/** A single-lane ring of 314 m with a 30 km/h limit, n cars evenly spaced and standing. */
function ring(n: number, seed: number): { ts: TrafficSystem; length: number } {
  const R = 314 / (2 * Math.PI);
  const pts: Array<[number, number]> = [];
  for (let k = 0; k <= 180; k++) pts.push([R * Math.cos((k / 180) * 2 * Math.PI), R * Math.sin((k / 180) * 2 * Math.PI)]);
  const g = LaneGraph.paths([{ id: 'ring', points: pts, limit: 30 / 3.6, next: ['ring'] }]);
  const L = g.links[0]!;
  const ts = new TrafficSystem(g, new Rng(seed));
  const route = new Array<number>(4000).fill(0);
  for (let k = 0; k < n; k++) ts.add(route, ((n - k) * L.length) / n, 0);
  return { ts, length: L.length };
}

/** Eight minutes on the ring: the slowest speed after two, the share of time stopped, and how fast the slowest point moves (km/h, negative: backwards). */
function runRing(n: number, seed: number): { minV: number; stopped: number; wave: number } {
  const { ts, length } = ring(n, seed);
  let t = 0;
  let stops = 0;
  let samples = 0;
  let minV = Infinity;
  const slowAt: Array<[number, number]> = [];
  for (let step = 0; step < 8 * 60 * 30; step++) {
    ts.step(DT, t, null);
    t += DT;
    if (t < 120 || step % 30) continue;
    let slowS = 0;
    let slowV = Infinity;
    for (const i of ts.indices) {
      const st = ts.state(i);
      minV = Math.min(minV, st.v);
      if (st.v < 0.5) stops++;
      samples++;
      if (st.v < slowV) {
        slowV = st.v;
        slowS = st.s;
      }
    }
    slowAt.push([t, slowS]);
  }
  let disp = 0;
  for (let k = 1; k < slowAt.length; k++) {
    let d = slowAt[k]![1] - slowAt[k - 1]![1];
    if (d > length / 2) d -= length;
    if (d < -length / 2) d += length;
    disp += d;
  }
  return { minV, stopped: stops / samples, wave: (disp / (slowAt[slowAt.length - 1]![0] - slowAt[0]![0])) * 3.6 };
}

/** Two lanes, one each way. Along x: the +x lane on the high-z side (right-hand traffic). */
const LANES_X: LaneDef[] = [{ width: 3.5, dir: -1, use: 'drive' }, { width: 3.5, dir: 1, use: 'drive' }];
const LANES_Z: LaneDef[] = [{ width: 3.5, dir: 1, use: 'drive' }, { width: 3.5, dir: -1, use: 'drive' }];

/** A crossroads at the origin, 300 m arms, with or without signals. */
function crossroads(signals: boolean): { roads: RoadDef[]; junctions: JunctionDef[] } {
  return {
    roads: [
      { id: 'w', name: 'W', axis: 'x', rect: [-300, -3.5, -3.5, 3.5], lanes: LANES_X, limit: 13.4 },
      { id: 'e', name: 'E', axis: 'x', rect: [3.5, -3.5, 300, 3.5], lanes: LANES_X, limit: 13.4 },
      { id: 's', name: 'S', axis: 'z', rect: [-3.5, -300, 3.5, -3.5], lanes: LANES_Z, limit: 8.9 },
      { id: 'n', name: 'N', axis: 'z', rect: [-3.5, 3.5, 3.5, 300], lanes: LANES_Z, limit: 8.9 },
    ],
    junctions: [{ id: 'j', rect: [-3.5, -3.5, 3.5, 3.5], roads: [], ...(signals ? { plan: { phases: [{ go: ['+x', '-x'], green: 40 }, { go: ['+z', '-z'], green: 30 }] } } : {}) }],
  };
}

/** A grid of nx by nz junctions 80 m apart, every outer road end a way in and out. */
function grid(nx: number, nz: number): { roads: RoadDef[]; junctions: JunctionDef[] } {
  const roads: RoadDef[] = [];
  const junctions: JunctionDef[] = [];
  const P = 80;
  const h = 3.5;
  const X = (i: number) => i * P;
  for (let i = 0; i < nx; i++) for (let k = 0; k < nz; k++) junctions.push({ id: `j${i}${k}`, rect: [X(i) - h, X(k) - h, X(i) + h, X(k) + h], roads: [] });
  for (let k = 0; k < nz; k++) {
    for (let i = -1; i < nx; i++) {
      const x0 = i < 0 ? X(0) - 150 : X(i) + h;
      const x1 = i === nx - 1 ? X(i) + 150 : X(i + 1) - h;
      roads.push({ id: `x${k}-${i + 1}`, name: '', axis: 'x', rect: [x0, X(k) - h, x1, X(k) + h], lanes: LANES_X, limit: 13.4 });
    }
  }
  for (let i = 0; i < nx; i++) {
    for (let k = -1; k < nz; k++) {
      const z0 = k < 0 ? X(0) - 150 : X(k) + h;
      const z1 = k === nz - 1 ? X(k) + 150 : X(k + 1) - h;
      roads.push({ id: `z${i}-${k + 1}`, name: '', axis: 'z', rect: [X(i) - h, z0, X(i) + h, z1], lanes: LANES_Z, limit: 8.9 });
    }
  }
  // Signals at one junction, the rest give way to the x roads.
  junctions[0]!.plan = { phases: [{ go: ['+x', '-x'], green: 30 }, { go: ['+z', '-z'], green: 20 }] };
  return { roads, junctions };
}

/** Pairs of vehicles whose footprints overlap (from their drawn positions). */
function overlaps(ts: TrafficSystem): number {
  const b = ts.write();
  const n = b.length / VEHICLE_STRIDE;
  let count = 0;
  for (let p = 0; p < n; p++) {
    for (let q = p + 1; q < n; q++) {
      const o = p * VEHICLE_STRIDE;
      const r = q * VEHICLE_STRIDE;
      if (Math.hypot(b[o]! - b[r]!, b[o + 2]! - b[r + 2]!) > 6) continue;
      if (obbOverlap(b, o, r)) count++;
    }
  }
  return count;
}

/** Separating-axis test of two vehicles' footprints (shrunk 5% to forgive the drawn curve). */
function obbOverlap(b: Float32Array, o: number, r: number): boolean {
  const box = (k: number) => {
    const yaw = b[k + 3]!;
    const fx = -Math.sin(yaw);
    const fz = -Math.cos(yaw);
    return { x: b[k]!, z: b[k + 2]!, ax: [fx, fz], ay: [-fz, fx], hl: (b[k + 4]! / 2) * 0.95, hw: (b[k + 5]! / 2) * 0.95 };
  };
  const A = box(o);
  const B = box(r);
  const dx = B.x - A.x;
  const dz = B.z - A.z;
  for (const axis of [A.ax, A.ay, B.ax, B.ay]) {
    const proj = (X: typeof A) => X.hl * Math.abs(X.ax[0]! * axis[0]! + X.ax[1]! * axis[1]!) + X.hw * Math.abs(X.ay[0]! * axis[0]! + X.ay[1]! * axis[1]!);
    if (Math.abs(dx * axis[0]! + dz * axis[1]!) > proj(A) + proj(B)) return false;
  }
  return true;
}

describe('traffic', () => {
  it('signals: phases, amber, all-red, and when people may cross', () => {
    const plan = resolvePlan({ phases: [{ go: ['+x', '-x'], green: 30 }, { go: ['+z', '-z'], green: 20 }] });
    expect(plan.cycle).toBe(30 + 5 + 20 + 5);
    expect(lightAt(plan, '+x', 10).light).toBe('green');
    expect(lightAt(plan, '+x', 31).light).toBe('amber');
    expect(lightAt(plan, '+x', 34).light).toBe('red');
    expect(lightAt(plan, '+z', 34).light).toBe('red'); // all-red
    expect(lightAt(plan, '+z', 36).light).toBe('green');
    expect(lightAt(plan, '+x', 50).left).toBeCloseTo(10);
    // Crossing a road along x means walking alongside the z traffic.
    expect(walkAt(plan, 'x', 40)).toBe(true);
    expect(walkAt(plan, 'x', 10)).toBe(false);
  });

  it('a pedestrian stage: people cross every arm at once, in their own stage, with time to finish', () => {
    const plan = resolvePlan({ phases: [{ go: ['+x', '-x'], green: 30 }, { go: ['+z', '-z'], green: 20 }, { go: [], green: 12, walk: true }] });
    expect(plan.stages).toBe(true);
    expect(plan.cycle).toBe(35 + 25 + 17);
    // Nobody crosses in a traffic stage, not even alongside traffic that has green.
    expect(walkAt(plan, 'x', 40)).toBe(false);
    expect(walkAt(plan, 'z', 10)).toBe(false);
    // Every crossing at once in the walk stage, until the clearance before its end.
    expect(walkAt(plan, 'x', 61)).toBe(true);
    expect(walkAt(plan, 'z', 61)).toBe(true);
    expect(walkAt(plan, 'x', 70, 5)).toBe(false);
    // Clearance: the last of the walk, with the amber and all-red after it, gets someone at 1.2 m/s across.
    expect(walkClearance(plan, 14)).toBeCloseTo(14 / 1.2 - 5);
    expect(walkClearance(plan, 4)).toBe(3);
    // Without a walk stage, people cross while the traffic alongside them has green.
    expect(resolvePlan({ phases: [{ go: ['+x'], green: 30 }] }).stages).toBe(false);
  });

  it('the lane graph: turns across a crossroads, conflicts, who gives way, sources and sinks', () => {
    const g = new LaneGraph(crossroads(false));
    const conns = g.links.filter((l) => l.kind === 'connector');
    expect(conns.length).toBe(12); // four approaches, three ways each
    expect(conns.filter((c) => c.turn === 'left').length).toBe(4);
    expect(g.sources.length).toBe(4);
    expect(g.sinks.length).toBe(4);
    // The x road has the higher limit: its approaches have priority.
    const fromS = conns.find((c) => c.approach === '+z' && c.turn === 'straight')!;
    const fromW = conns.find((c) => c.approach === '+x' && c.turn === 'straight')!;
    const c = fromS.conflicts.find((k) => k.other === fromW.index)!;
    expect(c.yields).toBe(true);
    expect(fromW.conflicts.find((k) => k.other === fromS.index)!.yields).toBe(false);
    // A left turn off the priority road gives way to oncoming traffic going straight.
    const leftW = conns.find((c) => c.approach === '+x' && c.turn === 'left')!;
    const straightE = conns.find((c) => c.approach === '-x' && c.turn === 'straight')!;
    expect(leftW.conflicts.find((k) => k.other === straightE.index)?.yields).toBe(true);
  });

  it('the ring road: free at 25 cars, stop-and-go at 32 and 34 with waves going back at 15 to 25 km/h', () => {
    const rows: string[] = [];
    for (const seed of [1, 2, 3]) {
      const free = runRing(25, seed);
      rows.push(`25 cars: slowest ${free.minV.toFixed(1)} m/s`);
      expect(free.minV).toBeGreaterThan(2);
      for (const n of [32, 34]) {
        const jam = runRing(n, seed);
        rows.push(`${n} cars: stopped ${(jam.stopped * 100).toFixed(0)}% of the time, waves ${jam.wave.toFixed(0)} km/h`);
        expect(jam.minV).toBeLessThan(0.5);
        expect(jam.stopped).toBeGreaterThan(0.05);
        expect(jam.wave).toBeLessThan(-15);
        expect(jam.wave).toBeGreaterThan(-25);
      }
    }
    console.log(rows.join('\n'));
  }, 120_000);

  it('a queue of ten at a green light: headways settle at 1.8 to 2.2 s; the first four lose 2 to 4 s', () => {
    const sats: number[] = [];
    const losts: number[] = [];
    for (let seed = 1; seed <= 8; seed++) {
      const g = new LaneGraph(crossroads(true));
      const ts = new TrafficSystem(g, new Rng(seed));
      const west = g.linkById('lane:w:1')!;
      const route = g.route(west.index, g.linkById('lane:e:1')!.index);
      // Red for +x from 45 s to 80 s in an 80 s cycle: ten cars queued at 50 s.
      for (let k = 0; k < 10; k++) ts.add(route, west.stopAt - 1 - k * 6.6, 0);
      let t = 50;
      const crossed: number[] = [];
      const seen = new Set<number>();
      while (t < 120) {
        ts.step(DT, t, null);
        t += DT;
        for (const i of ts.indices) {
          const st = ts.state(i);
          if (seen.has(st.id) || (st.link === west.index && st.s < west.stopAt)) continue;
          seen.add(st.id);
          crossed[st.id] = t - 80;
        }
      }
      const h = crossed.map((c, k) => (k === 0 ? c : c - crossed[k - 1]!));
      const sat = h.slice(4).reduce((a, b) => a + b, 0) / 6;
      sats.push(sat);
      losts.push(h.slice(0, 4).reduce((a, b) => a + b - sat, 0));
      // The first car goes within 3 s of the green.
      expect(h[0]).toBeLessThan(3);
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    console.log(`saturation headway ${mean(sats).toFixed(2)} s (${(3600 / mean(sats)).toFixed(0)} an hour), start-up lost time ${mean(losts).toFixed(1)} s`);
    expect(mean(sats)).toBeGreaterThan(1.8);
    expect(mean(sats)).toBeLessThan(2.2);
    expect(mean(losts)).toBeGreaterThan(2);
    expect(mean(losts)).toBeLessThan(4);
  }, 60_000);

  it('giving way: traffic from the minor road waits for a gap and nobody collides', () => {
    const g = new LaneGraph(crossroads(false));
    const ts = new TrafficSystem(g, new Rng(7));
    const src = (id: string) => g.linkById(id)!.index;
    const sinks = g.sinks.map((s) => ({ sink: s, weight: 1 }));
    ts.setFlows(
      [
        { source: src('lane:w:1'), perHour: 500, to: sinks },
        { source: src('lane:e:0'), perHour: 500, to: sinks },
        { source: src('lane:s:0'), perHour: 150, to: sinks },
        { source: src('lane:n:1'), perHour: 150, to: sinks },
      ],
      0,
    );
    let t = 0;
    let bad = 0;
    for (let step = 0; step < 20 * 60 * 30; step++) {
      ts.step(DT, t, null);
      t += DT;
      if (step % 15 === 0) bad += overlaps(ts);
    }
    const st = ts.stats();
    console.log(`20 minutes: ${st.entered} in, ${st.left} out, ${st.backlog} waiting to come in, longest stop ${st.longestStill.toFixed(0)} s`);
    expect(bad).toBe(0);
    expect(st.left).toBeGreaterThan(st.entered * 0.9);
    expect(st.longestStill).toBeLessThan(60);
  }, 120_000);

  it('turning left across oncoming traffic that never leaves a gap: waits at the line, goes as the lights change', () => {
    const g = new LaneGraph(crossroads(true));
    const ts = new TrafficSystem(g, new Rng(5));
    const id = (s: string) => g.linkById(s)!.index;
    // More oncoming traffic than its green can carry: a queue moving off all through the green.
    ts.setFlows([{ source: id('lane:e:0'), perHour: 1500, to: [{ sink: id('lane:w:0'), weight: 1 }] }], 0);
    const plan = g.junctions[0]!.plan!;
    let t = 0;
    let bad = 0;
    let n = 0;
    const step = () => {
      ts.step(DT, t, null);
      t += DT;
      if (++n % 15 === 0) bad += overlaps(ts);
    };
    // Two cycles in, at the start of the east-west green: someone from the west turning left.
    while (t < 2 * plan.cycle) step();
    const route = g.route(id('lane:w:1'), id('lane:s:1'));
    const turn = route.find((k) => g.links[k]!.turn === 'left');
    expect(turn).toBeDefined();
    const rec = ts.state(ts.add(route, 250, 10)).id;
    let went = -1;
    while (ts.indexOf(rec) >= 0 && t < 4 * plan.cycle) {
      step();
      const i = ts.indexOf(rec);
      if (went < 0 && i >= 0 && ts.state(i).link === turn) went = t;
    }
    console.log(`turned ${(went - 2 * plan.cycle).toFixed(1)} s into the cycle (green ${plan.phases[0]!.green} s), on ${lightAt(plan, '+x', went).light}`);
    // In the change from green to red, the first time round, and nobody hit.
    expect(went).toBeGreaterThan(0);
    expect(lightAt(plan, '+x', went).light).not.toBe('green');
    expect(went - 2 * plan.cycle).toBeLessThan(plan.cycle);
    expect(ts.indexOf(rec)).toBe(-1);
    expect(bad).toBe(0);
  }, 60_000);

  it('a queue at a junction without lights: someone waiting on the side road gets in (the longer wait goes first), on eight seeds', () => {
    const joins: number[] = [];
    let bad = 0;
    for (let seed = 1; seed <= 8; seed++) {
      const g = new LaneGraph(crossroads(false));
      const ts = new TrafficSystem(g, new Rng(seed));
      const id = (s: string) => g.linkById(s)!.index;
      const e1 = id('lane:e:1');
      let t = 0;
      // Someone crossing 60 m east of the junction, on and off (stepping out only where no car is
      // right there): the eastbound queue reaches back through the junction.
      let there = false;
      const walkers: Walkers = {
        forEachNear: (x, _y, z, r, fn) => {
          if (there && Math.hypot(x - 60, z - 1.75) < r) fn(60, -0.15, 1.75, 0, 0);
        },
      };
      ts.setFlows([{ source: id('lane:w:1'), perHour: 900, to: [{ sink: e1, weight: 1 }] }], 0);
      let n = 0;
      const step = () => {
        if (t % 40 >= 25) there = false;
        else if (!there) there = !ts.indices.some((j) => {
          const q = ts.state(j);
          return q.link === e1 && q.s > 56.5 - 4 && q.s - q.length < 57.5;
        });
        ts.step(DT, t, walkers);
        t += DT;
        if (++n % 15 === 0) bad += overlaps(ts);
      };
      while (t < 180) step();
      // From the north, turning right into the queue: the main road has priority and is never
      // clear, but each time there's room, whoever at the line has waited longer goes, and a
      // driver crawling up to the junction lets in someone who has waited long (TRAFFIC.letIn).
      const route = g.route(id('lane:n:1'), e1);
      const rec = ts.state(ts.add(route, 270, 6)).id;
      const start = t;
      let joined = Infinity;
      while (t < start + 150) {
        step();
        const i = ts.indexOf(rec);
        if (i < 0 || ts.state(i).link === e1) {
          joined = t - start;
          break;
        }
      }
      joins.push(joined);
    }
    console.log(`joined the queue after ${joins.map((j) => j.toFixed(0)).join(', ')} s`);
    for (const j of joins) expect(j).toBeLessThan(100);
    expect(bad).toBe(0);
  }, 120_000);

  it('a lane change to get past a slow van is not worth going the long way round for', () => {
    const run = (longWay: boolean) => {
      // Lane b is to the right of a; only a goes on to the end directly, b goes round by b2.
      const g = LaneGraph.paths([
        { id: 'a', points: [[0, 0], [510, 0]], limit: 13.4, next: ['end'] },
        { id: 'b', points: [[0, 3.5], [500, 3.5]], limit: 13.4, next: ['b2'] },
        { id: 'b2', points: longWay ? [[500, 3.5], [500, 200], [510, 200], [510, 0]] : [[500, 3.5], [510, 0]], limit: 13.4, next: ['end'] },
        { id: 'end', points: [[510, 0], [800, 0]], limit: 13.4 },
      ]);
      const [a, b, end] = ['a', 'b', 'end'].map((s) => g.linkById(s)!.index) as [number, number, number];
      g.links[a]!.right = b;
      g.links[b]!.left = a;
      const ts = new TrafficSystem(g, new Rng(2));
      const slow = { v0f: 0.45, T: 1.2, s0: 2, a: 1, b: 1.5, startDelay: 0.5, gap: 5, politeness: 0.3, horn: 0, courtesy: 0 };
      ts.add([a, end], 120, 6, { kind: 'van', driver: slow });
      const car = ts.state(ts.add(g.route(a, end), 60, 10)).id;
      let t = 0;
      let changed = false;
      for (let step = 0; step < 40 * 30; step++) {
        ts.step(DT, t, null);
        t += DT;
        const i = ts.indexOf(car);
        if (i >= 0 && ts.state(i).link === b) changed = true;
      }
      return changed;
    };
    // The same time either way: round the van.
    expect(run(false)).toBe(true);
    // 30 s longer by the other lane: stays behind it.
    expect(run(true)).toBe(false);
  });

  it('an hour on a grid of nine junctions with 1,000 cars, on three seeds: no deadlock, nobody in the same place', () => {
    // The number in is a Poisson draw (SD about 32 at 1,000 an hour): judged on the mean of three.
    const ins: number[] = [];
    for (const seed of [3, 4, 5]) {
      const g = new LaneGraph(grid(3, 3));
      const ts = new TrafficSystem(g, new Rng(seed));
      const sinks = g.sinks.map((s) => ({ sink: s, weight: 1 }));
      ts.setFlows(g.sources.map((s) => ({ source: s, perHour: 1000 / g.sources.length, to: sinks })), 0);
      let t = 0;
      let bad = 0;
      let longest = 0;
      for (let step = 0; step < 60 * 60 * 30; step++) {
        ts.step(DT, t, null);
        t += DT;
        if (step % 30 === 0) {
          bad += overlaps(ts);
          longest = Math.max(longest, ts.stats().longestStill);
        }
      }
      const st = ts.stats();
      console.log(`an hour (seed ${seed}): ${st.entered} in, ${st.left} out, ${st.vehicles} in the grid, ${st.backlog} waiting to come in, longest stop ${longest.toFixed(0)} s`);
      ins.push(st.entered);
      expect(bad).toBe(0);
      expect(longest).toBeLessThan(120);
      expect(st.backlog).toBeLessThan(10);
    }
    expect(ins.reduce((a, b) => a + b, 0) / ins.length).toBeGreaterThan(930);
  }, 300_000);

  it('overtaking: on a two-lane road, cars stuck behind a slow van change lane and get by', () => {
    const g = LaneGraph.paths([
      { id: 'a', points: [[0, 0], [600, 0]], limit: 13.4 },
      { id: 'b', points: [[0, 3.5], [600, 3.5]], limit: 13.4 },
    ]);
    // Heading +x, right is +z: b is the lane to the right of a.
    g.links[0]!.right = 1;
    g.links[1]!.left = 0;
    const ts = new TrafficSystem(g, new Rng(2));
    const slow = { v0f: 0.45, T: 1.2, s0: 2, a: 1, b: 1.5, startDelay: 0.5, gap: 5, politeness: 0.3, horn: 0, courtesy: 0 };
    ts.add([0], 60, 6, { kind: 'van', driver: slow });
    for (let k = 0; k < 4; k++) ts.add([0], 30 - k * 9, 6);
    let t = 0;
    let bad = 0;
    for (let step = 0; step < 50 * 30; step++) {
      ts.step(DT, t, null);
      t += DT;
      if (step % 10 === 0) bad += overlaps(ts);
    }
    // The van is record 0; the others should be ahead of it now.
    const van = ts.indexOf(0);
    const vanS = van >= 0 ? ts.state(van).s : 600;
    const ahead = ts.indices.filter((i) => ts.state(i).id !== 0 && ts.state(i).s > vanS).length + (4 - (ts.indices.length - (van >= 0 ? 1 : 0)));
    expect(ahead).toBeGreaterThanOrEqual(3);
    expect(bad).toBe(0);
  });

  it('stops for someone standing in the road, and goes on once they have gone', () => {
    const g = new LaneGraph(crossroads(false));
    const ts = new TrafficSystem(g, new Rng(1));
    const west = g.linkById('lane:w:1')!;
    const route = g.route(west.index, g.linkById('lane:e:1')!.index);
    // Someone in the +x lane at x = -100 (lane centre z = 1.75), on the carriageway (y below the kerb).
    let there = true;
    const walkers: Walkers = {
      forEachNear: (x, _y, z, r, fn) => {
        if (there && Math.hypot(x + 100, z - 1.75) < r) fn(-100, -0.15, 1.75, 0, 0);
      },
    };
    const i = ts.add(route, 100, 12);
    let t = 0;
    let closest = Infinity;
    for (let step = 0; step < 20 * 30; step++) {
      ts.step(DT, t, walkers);
      t += DT;
      const st = ts.state(i);
      if (st.link === west.index) closest = Math.min(closest, -100 - (-300 + st.s));
    }
    expect(ts.state(i).v).toBeLessThan(0.1);
    expect(closest).toBeGreaterThan(1);
    there = false;
    for (let step = 0; step < 10 * 30; step++) {
      ts.step(DT, t, walkers);
      t += DT;
    }
    expect(ts.state(i).v).toBeGreaterThan(3);
  });
});
