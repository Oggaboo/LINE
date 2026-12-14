/**
 * Turns map primitives into faces and triangles.
 *
 * Every primitive is convex, so a face points outward exactly when its normal points away
 * from the primitive's centre. Faces are generated in any order and then wound to match,
 * which removes a whole class of inside-out-geometry bugs (navmesh triangles facing down
 * are silently ignored by Recast).
 */
import { centroid, cross, dot, normalize, sub, type Vec3 } from '../core/math';
import type { MapDef, Prim, RampPrim } from './map';

export interface Face {
  /** Counter-clockwise when seen from outside. */
  verts: Vec3[];
  /** Unit outward normal. */
  normal: Vec3;
}

/** The corner points of a primitive (8 for a box, 6 or 8 for a ramp). */
export function primVertices(p: Prim): Vec3[] {
  return primShape(p).verts;
}

interface Shape {
  verts: Vec3[];
  /** Polygons as vertex index lists; winding is fixed later. */
  polys: number[][];
}

const BOX_POLYS = [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];

function primShape(p: Prim): Shape {
  const { min: a, max: b } = p;
  if (p.kind === 'box') {
    return {
      verts: [
        { x: a.x, y: a.y, z: a.z }, { x: b.x, y: a.y, z: a.z }, { x: b.x, y: a.y, z: b.z }, { x: a.x, y: a.y, z: b.z },
        { x: a.x, y: b.y, z: a.z }, { x: b.x, y: b.y, z: a.z }, { x: b.x, y: b.y, z: b.z }, { x: a.x, y: b.y, z: b.z },
      ],
      polys: BOX_POLYS,
    };
  }
  return rampShape(p);
}

/**
 * A ramp is a prism: a 2D profile in the (along, y) plane extruded across its width.
 * Solid wedge profile: low edge, high-side bottom, high edge. Sloped slab profile: the
 * underside runs parallel to the top, `thickness` below it.
 */
function rampShape(p: RampPrim): Shape {
  const alongX = p.rise[1] === 'x';
  const lo = alongX ? p.min.x : p.min.z;
  const hi = alongX ? p.max.x : p.max.z;
  const [aLow, aHigh] = p.rise[0] === '+' ? [lo, hi] : [hi, lo];
  const y0 = p.min.y;
  const y1 = p.max.y;
  const t = p.thickness;

  let profile: Array<[number, number]>;
  if (t === undefined || t >= y1 - y0) {
    profile = [[aLow, y0], [aHigh, y0], [aHigh, y1]];
  } else {
    const d = (t * (aHigh - aLow)) / (y1 - y0);
    profile = [[aLow, y0], [aLow + d, y0], [aHigh, y1 - t], [aHigh, y1]];
  }

  const c0 = alongX ? p.min.z : p.min.x;
  const c1 = alongX ? p.max.z : p.max.x;
  const at = (a: number, y: number, c: number): Vec3 => (alongX ? { x: a, y, z: c } : { x: c, y, z: a });
  const n = profile.length;
  const verts = [...profile.map(([a, y]) => at(a, y, c0)), ...profile.map(([a, y]) => at(a, y, c1))];
  const polys: number[][] = [
    profile.map((_, i) => i),
    profile.map((_, i) => n + i),
    ...profile.map((_, i) => [i, (i + 1) % n, n + ((i + 1) % n), n + i]),
  ];
  return { verts, polys };
}

export function primFaces(p: Prim): Face[] {
  const { verts, polys } = primShape(p);
  const centre = centroid(verts);
  const faces: Face[] = [];
  for (const idx of polys) {
    let poly = idx.map((i) => verts[i]!);
    let n = polygonNormal(poly);
    if (dot(n, sub(centroid(poly), centre)) < 0) {
      poly = poly.reverse();
      n = { x: -n.x, y: -n.y, z: -n.z };
    }
    faces.push({ verts: poly, normal: n });
  }
  return faces;
}

/** Newell's method: robust normal for a planar polygon. */
function polygonNormal(poly: Vec3[]): Vec3 {
  let n = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    n.x += (a.y - b.y) * (a.z + b.z);
    n.y += (a.z - b.z) * (a.x + b.x);
    n.z += (a.x - b.x) * (a.y + b.y);
  }
  n = normalize(n);
  // Degenerate polygon: fall back to the first triangle.
  if (n.x === 0 && n.y === 0 && n.z === 0 && poly.length >= 3) {
    n = normalize(cross(sub(poly[1]!, poly[0]!), sub(poly[2]!, poly[0]!)));
  }
  return n;
}

export interface TriangleSoup {
  positions: number[];
  indices: number[];
}

/** Fan-triangulates faces of the selected primitives into one indexed soup. */
export function triangulate(prims: readonly Prim[], include: (p: Prim) => boolean): TriangleSoup {
  const positions: number[] = [];
  const indices: number[] = [];
  for (const p of prims) {
    if (!include(p)) continue;
    for (const f of primFaces(p)) {
      const base = positions.length / 3;
      for (const v of f.verts) positions.push(v.x, v.y, v.z);
      for (let i = 1; i < f.verts.length - 1; i++) indices.push(base, base + i, base + i + 1);
    }
  }
  return { positions, indices };
}

/** Navmesh input: everything flagged `nav`. */
export const navGeometry = (map: MapDef): TriangleSoup => triangulate(map.prims, (p) => p.nav);
