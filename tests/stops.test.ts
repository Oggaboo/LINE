/**
 * Vehicles that stop on their way (src/traffic/traffic.ts): buses at stops, in a bus lane that
 * ends at a junction (bus lanes join general lanes, for buses only), and vans double-parked to
 * deliver, with the traffic behind getting round them.
 */
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { LaneGraph } from '../src/traffic/lanes';
import { LIGHT_HAZARD, TrafficSystem, VEHICLE_STRIDE } from '../src/traffic/traffic';
import type { JunctionDef, RoadDef, StopDef } from '../src/world/streets';

const DT = 1 / 30;

/** Eastbound: a general lane and a bus lane (kerbside) to a junction at x = 200, then two general lanes. Westbound: one lane. */
function avenue(): { roads: RoadDef[]; junctions: JunctionDef[]; stops: StopDef[] } {
  return {
    roads: [
      { id: 'a', name: 'A', axis: 'x', rect: [0, -3.5, 200, 7], lanes: [{ width: 3.5, dir: -1, use: 'drive' }, { width: 3.5, dir: 1, use: 'drive' }, { width: 3.5, dir: 1, use: 'bus' }], limit: 13.4 },
      { id: 'b', name: 'B', axis: 'x', rect: [207, -3.5, 500, 7], lanes: [{ width: 3.5, dir: -1, use: 'drive' }, { width: 3.5, dir: 1, use: 'drive' }, { width: 3.5, dir: 1, use: 'drive' }], limit: 13.4 },
    ],
    junctions: [{ id: 'j', rect: [200, -3.5, 207, 7], roads: [] }],
    stops: [{ id: 'stop-a', road: 'a', at: 150, dir: 1 }],
  };
}

describe('stops', () => {
  it('a bus keeps to the bus lane, stops at its stop for its dwell, and goes on into a general lane; cars never use the bus lane', () => {
    const g = new LaneGraph(avenue());
    const ts = new TrafficSystem(g, new Rng(1));
    const id = (s: string) => g.linkById(s)!.index;
    const bus = id('lane:a:2');
    expect(g.stops[0]).toMatchObject({ id: 'stop-a', link: bus });
    ts.setFlows([
      { source: id('lane:a:1'), perHour: 700, to: [{ sink: id('lane:b:1'), weight: 1 }, { sink: id('lane:b:2'), weight: 1 }] },
      { source: bus, perHour: 30, to: [{ sink: id('lane:b:2'), weight: 1 }], kind: 'bus', stops: ['stop-a'], dwell: () => 25 },
    ], 0);
    let t = 0;
    const standing = new Map<number, number>();
    let carsInBusLane = 0;
    let busesOut = 0;
    let hazard = 0;
    const seen = new Set<number>();
    for (; t < 1800; t += DT) {
      ts.step(DT, t, null);
      for (const i of ts.indices) {
        const st = ts.state(i);
        const kind = ts.records.get(st.id)!.kind;
        if (kind !== 'bus' && g.links[st.link]!.use === 'bus') carsInBusLane++;
        if (kind === 'bus') {
          seen.add(st.id);
          if (st.link === bus && Math.abs(st.s - 150) < 1.5 && st.v < 0.1) standing.set(st.id, (standing.get(st.id) ?? 0) + DT);
        }
      }
      const w = ts.write();
      for (let o = 0; o < w.length; o += VEHICLE_STRIDE) if ((w[o + 8]! & LIGHT_HAZARD) !== 0) hazard++;
    }
    for (const b of seen) if (!ts.records.has(b)) busesOut++;
    const dwells = [...standing.values()];
    console.log(`buses ${seen.size}, through ${busesOut}; standing at the stop ${dwells.map((d) => d.toFixed(0)).join(', ')} s; cars in the bus lane ${carsInBusLane}`);
    expect(seen.size).toBeGreaterThan(5);
    expect(busesOut).toBeGreaterThanOrEqual(seen.size - 2);
    for (const d of dwells.slice(0, -1)) {
      expect(d).toBeGreaterThan(24);
      expect(d).toBeLessThan(31);
    }
    expect(carsInBusLane).toBe(0);
    expect(hazard).toBe(0); // buses at a stop indicate, they don't put their hazards on
  });

  it('a van double-parks to deliver with its hazards on; the traffic behind gets round it, and some honk', () => {
    // Three blocks; deliveries happen on the middle one (not on the lanes vehicles come in and leave by).
    const lanes = [{ width: 3.5, dir: -1 as const, use: 'drive' as const }, { width: 3.5, dir: 1 as const, use: 'drive' as const }, { width: 3.5, dir: 1 as const, use: 'drive' as const }];
    const g = new LaneGraph({
      roads: [
        { id: 'r', name: 'R', axis: 'x', rect: [0, -3.5, 100, 7], lanes, limit: 13.4 },
        { id: 'm', name: 'M', axis: 'x', rect: [107, -3.5, 300, 7], lanes, limit: 13.4 },
        { id: 'q', name: 'Q', axis: 'x', rect: [307, -3.5, 400, 7], lanes, limit: 13.4 },
      ],
      junctions: [
        { id: 'j1', rect: [100, -3.5, 107, 7], roads: [] },
        { id: 'j2', rect: [300, -3.5, 307, 7], roads: [] },
      ],
    });
    // A single lane both ways has nowhere to pass: deliveries only where another lane goes the same way.
    const ts = new TrafficSystem(g, new Rng(2));
    const id = (s: string) => g.linkById(s)!.index;
    ts.setFlows([
      { source: id('lane:q:0'), perHour: 300, to: [{ sink: id('lane:r:0'), weight: 1 }] },
      { source: id('lane:r:2'), perHour: 500, to: [{ sink: id('lane:q:2'), weight: 1 }, { sink: id('lane:q:1'), weight: 1 }], vans: 0.15, deliveries: { share: 1, dwell: () => 90 } },
    ], 0);
    let hazardTicks = 0;
    let longestMoving = 0;
    for (let t = 0; t < 1200; t += DT) {
      ts.step(DT, t, null);
      const w = ts.write();
      for (let o = 0; o < w.length; o += VEHICLE_STRIDE) if ((w[o + 8]! & LIGHT_HAZARD) !== 0) hazardTicks++;
      if (Math.round(t / DT) % 30 === 0) {
        longestMoving = Math.max(longestMoving, ts.stats().longestStill);
      }
    }
    const st = ts.stats();
    console.log(`in ${st.entered}, out ${st.left}, backlog ${st.backlog}; van-seconds delivering ${(hazardTicks * DT).toFixed(0)}; honks ${st.horns.stalled}; longest stop ${longestMoving.toFixed(0)} s`);
    expect(hazardTicks * DT).toBeGreaterThan(300);
    expect(st.backlog).toBeLessThan(5);
    expect(st.left).toBeGreaterThan(st.entered * 0.85);
    expect(st.horns.stalled).toBeGreaterThan(0);
    // Nobody held up behind a delivery (90 s) waits anywhere near that long (stops on purpose don't count).
    expect(longestMoving).toBeLessThan(100);
  });
});
