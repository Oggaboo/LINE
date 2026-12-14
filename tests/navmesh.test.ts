import { beforeAll, describe, expect, it } from 'vitest';
import { buildNavWorld, connectivityFailures, initNav, reachable } from '../src/nav/navmesh';
import { MAP_IDS, loadMap } from '../src/world/maps';

beforeAll(async () => {
  await initNav();
});

describe('navmesh connectivity', () => {
  for (const id of MAP_IDS) {
    it(`${id}: every test point can reach every other test point`, () => {
      const map = loadMap(id);
      const nav = buildNavWorld(map);
      expect(map.points.length).toBeGreaterThan(2);
      expect(connectivityFailures(nav.query, map)).toEqual([]);
      nav.query.destroy();
      nav.navMesh.destroy();
    });
  }

  it('stairwell: the top floor is reachable from outside (the bug spike 01 found)', () => {
    const map = loadMap('stairwell');
    const nav = buildNavWorld(map);
    const outside = map.points.find((p) => p.name === 'outside')!.position;
    const top = map.points.find((p) => p.name === 'classroom-2')!.position;
    const r = reachable(nav.query, outside, top);
    expect(r.reachable).toBe(true);
    expect(r.end!.y).toBeGreaterThan(6.9);
  });

  it('baseplate: limits hold (55° ramp and 1.6 m tunnel are not walkable)', () => {
    const map = loadMap('baseplate');
    const nav = buildNavWorld(map);
    const spawn = { x: 0, y: 0, z: 8 };
    // Top of the 55° ramp's platform (4th ramp, x0 = 20).
    const runLen = 1.5 / Math.tan((55 * Math.PI) / 180);
    expect(reachable(nav.query, spawn, { x: 21.25, y: 1.5, z: -5 - runLen }).reachable).toBe(false);
    // Inside the 1.6 m tunnel.
    expect(reachable(nav.query, spawn, { x: 17.3, y: 0, z: 7 }).reachable).toBe(false);
    // Inside the 2.1 m tunnel works.
    expect(reachable(nav.query, spawn, { x: 11.3, y: 0, z: 7 }).reachable).toBe(true);
  });
});
