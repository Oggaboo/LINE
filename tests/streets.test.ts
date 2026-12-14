/**
 * Streets (src/world/streets.ts): lanes that must add up, bays along parking lanes, and routes
 * that keep to the pavements and use a crossing, unless it's far out of the way.
 */
import { describe, expect, it } from 'vitest';
import { CrowdLine, type PathSource } from '../src/crowd/crowdline';
import { extractNavData } from '../src/nav/navdata';
import { buildNavWorld, initNav } from '../src/nav/navmesh';
import { SIM_DT } from '../src/sim/protocol';
import { MapBuilder } from '../src/world/builder';
import type { MapDef } from '../src/world/map';
import { crossing, pavedBlock, road, STREET, type CrossingKind, type RoadDef } from '../src/world/streets';

/**
 * Two paved blocks either side of an east-west road (a 9.7 m carriageway: a parking lane and a
 * lane each way), with a crossing (a zebra unless given) at x = 0.
 */
function street(kind: CrossingKind = 'zebra'): MapDef {
  const b = new MapBuilder();
  b.box([-100, -1, -30], [100, 0, 30], 'road');
  pavedBlock(b, [-90, -25, 90, -5], 4);
  pavedBlock(b, [-90, 4.7, 90, 25], 4);
  const r: RoadDef = {
    id: 'high-street',
    name: 'High Street',
    axis: 'x',
    rect: [-90, -5, 90, 4.7],
    lanes: [
      { width: STREET.parkingWidth, dir: 1, use: 'park' },
      { width: 3.75, dir: 1, use: 'drive' },
      { width: 3.75, dir: -1, use: 'drive' },
    ],
    limit: 13.4,
  };
  road(b, r, { bayGaps: [[-3, 3]] });
  crossing(b, r, { id: 'zebra', at: 0, kind });
  b.point('south', -10, STREET.kerb, -15);
  b.point('north', -10, STREET.kerb, 15);
  return b.build({ id: 'street', name: 'Street', description: 'test', spawn: { position: { x: 0, y: 0.2, z: -15 }, yaw: 0 }, navCellSize: 0.2 });
}

describe('streets', () => {
  it('lanes must fill the carriageway; parking lanes get bays, clear of the crossing', () => {
    const b = new MapBuilder();
    expect(() => road(b, { id: 'r', name: 'R', axis: 'x', rect: [0, 0, 50, 7], lanes: [{ width: 3, dir: 1, use: 'drive' }], limit: 10 })).toThrow(/add up to 3.00 m but the carriageway is 7.00 m/);
    const m = street();
    expect(m.roads).toHaveLength(1);
    expect(m.crossings?.[0]).toMatchObject({ id: 'zebra', road: 'high-street', kind: 'zebra' });
    const bays = m.bays ?? [];
    expect(bays.length).toBeGreaterThan(20);
    for (const bay of bays) expect(Math.abs(bay.position.x)).toBeGreaterThan(5); // none on the crossing
    expect(m.navAreas?.map((a) => a.kind).sort()).toEqual(['crossing', 'road']);
  });

  it('people keep to the pavement and cross at the crossing, unless it is far out of their way', async () => {
    await initNav();
    const m = street();
    const nav = buildNavWorld(m);
    const ext = { x: 1, y: 1, z: 1 };
    const route = (x0: number, x1: number) => nav.query.computePath({ x: x0, y: STREET.kerb, z: -12 }, { x: x1, y: STREET.kerb, z: 12 }, { filter: nav.filter, halfExtents: ext });
    const onRoad = (path: { x: number; y: number; z: number }[]) => {
      // Where the route is over the carriageway (between the kerbs), how far from the crossing.
      let worst = 0;
      for (let k = 1; k < path.length; k++) {
        const a = path[k - 1]!;
        const c = path[k]!;
        for (let t = 0; t <= 1; t += 0.05) {
          const x = a.x + (c.x - a.x) * t;
          const z = a.z + (c.z - a.z) * t;
          if (z > -4.9 && z < 4.6) worst = Math.max(worst, Math.abs(x));
        }
      }
      return worst;
    };
    // 10 m from the crossing: over the road only on the crossing.
    const near = route(-10, -10);
    expect(near.success).toBe(true);
    expect(onRoad(near.path)).toBeLessThan(1.6);
    // 70 m away: straight across (the detour would be 140 m).
    const far = route(-70, -70);
    expect(far.success).toBe(true);
    expect(onRoad(far.path)).toBeGreaterThan(50);
  });

  it('at a crossing with lights, people wait at the kerb while it says wait, even pressed from behind, and walk round a car standing on it', async () => {
    await initNav();
    const m = street('signal');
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
    const crowd = new CrowdLine(extractNavData(nav.navMesh, nav.query, m.points.map((p) => p.position)), paths, 32);
    const r = m.roads![0]!;
    crowd.setRoads(Float32Array.from([...r.rect, r.y ?? 0]));
    crowd.setCrossings(Float32Array.from(m.crossings![0]!.rect));
    // Twenty people on the south pavement in rows behind the crossing, all going straight over.
    const N = 20;
    for (let k = 0; k < N; k++) {
      const x = -2 + (k % 5);
      crowd.add({ x, y: STREET.kerb, z: -6 - Math.floor(k / 5) * 0.8 }, 1.4);
      crowd.setGoal(k, { x, y: STREET.kerb, z: 12 });
    }
    const p = new Float64Array(3);
    const count = (inside: (x: number, z: number) => boolean) => {
      let n = 0;
      for (let k = 0; k < N; k++) {
        crowd.position(k, p);
        if (inside(p[0]!, p[2]!)) n++;
      }
      return n;
    };
    // The kerbs are at z = -5 and 4.7; in the road is more than a step past them.
    const inRoad = (_x: number, z: number) => z > -4.5 && z < 4.2;
    let tick = 0;
    let worst = 0;
    for (let s = 0; s < 20 / SIM_DT; s++) {
      crowd.setWalk([0]);
      crowd.step(SIM_DT, tick++, null);
      worst = Math.max(worst, count(inRoad));
    }
    expect(worst).toBe(0);
    // Now they may cross, but a car has stopped on the crossing in the far lane (heading -x).
    const car = Float32Array.from([0, 0, 2.8, -1, 0, 2.2, 0.9, 0, 0]);
    const inCar = (x: number, z: number) => Math.abs(x) < 2.2 && Math.abs(z - 2.8) < 0.9;
    let hit = 0;
    for (let s = 0; s < 40 / SIM_DT; s++) {
      crowd.setWalk([1]);
      crowd.setMovers(car, 1);
      crowd.step(SIM_DT, tick++, null);
      hit = Math.max(hit, count(inCar));
    }
    const over = count((_x, z) => z > 5);
    console.log(`across ${over} of ${N}; most inside the car at once ${hit}`);
    expect(hit).toBe(0);
    expect(over).toBeGreaterThanOrEqual(N - 2);
  }, 60_000);
});
