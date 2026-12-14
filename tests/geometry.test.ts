import { describe, expect, it } from 'vitest';
import { centroid, cross, dot, sub } from '../src/core/math';
import { MapBuilder } from '../src/world/builder';
import { primFaces, primVertices, triangulate } from '../src/world/geometry';
import { MAP_IDS, loadMap } from '../src/world/maps';

describe('map geometry', () => {
  for (const id of MAP_IDS) {
    it(`${id}: every face points outward and every triangle agrees with its face`, () => {
      const map = loadMap(id);
      for (const p of map.prims) {
        const centre = centroid(primVertices(p));
        for (const f of primFaces(p)) {
          expect(dot(f.normal, sub(centroid(f.verts), centre))).toBeGreaterThan(0);
          for (let i = 1; i < f.verts.length - 1; i++) {
            const n = cross(sub(f.verts[i]!, f.verts[0]!), sub(f.verts[i + 1]!, f.verts[0]!));
            expect(dot(n, f.normal)).toBeGreaterThan(0);
          }
        }
      }
    });
  }

  it('ramps have an upward-facing slope that rises the right way', () => {
    for (const rise of ['+x', '-x', '+z', '-z'] as const) {
      const b = new MapBuilder();
      b.ramp([0, 0, 0], [2, 1, 2], rise, 'ramp');
      const [ramp] = b.build({ id: 't', name: 't', description: '', spawn: { position: { x: 0, y: 0, z: 0 }, yaw: 0 } }).prims;
      const slope = primFaces(ramp!).find((f) => f.normal.y > 0.1 && f.normal.y < 0.99)!;
      expect(slope).toBeDefined();
      // The slope normal leans away from the direction of rise.
      const axis = rise[1] === 'x' ? slope.normal.x : slope.normal.z;
      expect(Math.sign(axis)).toBe(rise[0] === '+' ? -1 : 1);
    }
  });

  it('stairs are drawn as steps but navigated and collided as one ramp', () => {
    const b = new MapBuilder();
    const top = b.stairs({ x: 0, y: 0, z: 0, dir: '+x', risers: 10 });
    const map = b.build({ id: 't', name: 't', description: '', spawn: { position: { x: 0, y: 0, z: 0 }, yaw: 0 } });
    expect(top.topY).toBeCloseTo(1.75);
    expect(top.topEdge).toBeCloseTo(9 * 0.28);
    const steps = map.prims.filter((p) => p.visible);
    const proxies = map.prims.filter((p) => p.nav);
    expect(steps).toHaveLength(9);
    expect(steps.every((p) => !p.nav && !p.collide)).toBe(true);
    expect(proxies).toHaveLength(1);
    expect(proxies[0]!.kind).toBe('ramp');
    expect(proxies[0]!.collide).toBe(true);
    expect(triangulate(map.prims, (p) => p.nav).indices.length / 3).toBe(12); // sloped slab: 4 quads + 2 quad ends
  });
});
