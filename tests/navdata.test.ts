import { beforeAll, describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { extractNavData, findFloor, sampleNavPoint } from '../src/nav/navdata';
import { buildNavWorld, initNav, snapToNav } from '../src/nav/navmesh';
import { loadMap } from '../src/world/maps';

beforeAll(async () => {
  await initNav();
});

function load(id: string) {
  const map = loadMap(id);
  const world = buildNavWorld(map);
  const t0 = performance.now();
  const nav = extractNavData(world.navMesh, world.query, map.points.map((p) => p.position));
  return { map, world, nav, ms: performance.now() - t0 };
}

describe('navmesh data for the crowd core', () => {
  it('plaza: keeps only reachable floor (no rooftops) and has room for 5,000 people', () => {
    const { nav, ms } = load('plaza');
    let maxY = -Infinity;
    for (let i = 1; i < nav.tris.length; i += 3) maxY = Math.max(maxY, nav.tris[i]!);
    expect(maxY).toBeLessThan(2.5); // terrace is 1.75 m; roofs are 12 m
    expect(nav.area).toBeGreaterThan(8000); // 5,000 people at < 0.7 people/m²
    expect(nav.wallCount).toBeGreaterThan(50);
    expect(ms).toBeLessThan(3000);
  });

  it('sampled points lie on the navmesh', () => {
    const { nav, world } = load('plaza');
    const rng = new Rng(1);
    for (let i = 0; i < 300; i++) {
      const p = sampleNavPoint(nav, rng.next(), rng.next(), rng.next());
      const snapped = snapToNav(world.query, p)!;
      expect(Math.hypot(snapped.x - p.x, snapped.z - p.z)).toBeLessThan(0.05);
      expect(Math.abs(snapped.y - p.y)).toBeLessThan(0.3);
    }
  });

  it('stairwell: floor lookup picks the right storey under the same x, z', () => {
    const { nav } = load('stairwell');
    const out = new Float64Array(1);
    for (const floorY of [0, 3.5, 7]) {
      expect(findFloor(nav, -5, -3, floorY + 0.1, 1, out)).toBeGreaterThanOrEqual(0);
      expect(out[0]).toBeCloseTo(floorY, 0);
    }
  });

  it('walls have unit inward normals', () => {
    const { nav } = load('corridor');
    for (let i = 0; i < nav.wallCount; i++) {
      const o = i * 8;
      expect(Math.hypot(nav.walls[o + 6]!, nav.walls[o + 7]!)).toBeCloseTo(1, 5);
    }
  });
});
