/**
 * Navmesh data in flat JavaScript arrays, extracted once per map from Detour, for the crowd
 * core's per-tick work. Calling into WebAssembly for every NPC every tick costs more than the
 * work itself, so steering reads these arrays instead:
 *
 *  - walls: navmesh boundary edges (polygon edges with no neighbour), with inward normals
 *  - triangles: the detailed floor surface, for ground height and spawn sampling
 *
 * Only polygons reachable from the map's points are kept, so rooftops and other islands
 * never get NPCs.
 */
import type { NavMesh, NavMeshQuery } from 'recast-navigation';
import type { Vec3 } from '../core/math';
import { StaticGrid, type GridBounds } from '../core/spatial';
import type { SpaceMap } from './spaces';

export interface NavData {
  bounds: GridBounds;
  triCount: number;
  /** 9 floats per triangle: ax, ay, az, bx, by, bz, cx, cy, cz. */
  tris: Float64Array;
  /** Cumulative XZ area, for area-weighted sampling. */
  triCum: Float64Array;
  /** Walkable area in m² (XZ projection). */
  area: number;
  triGrid: StaticGrid;
  wallCount: number;
  /** 8 floats per wall: ax, ay, az, bx, by, bz, nx, nz (unit inward normal in XZ). */
  walls: Float64Array;
  wallGrid: StaticGrid;
  polyCount: number;
  /** What each bit of floor is (set by the simulation after loading; null: nothing declared). */
  spaces?: SpaceMap | null;
}

const NULL_LINK = 0xffffffff;
const GRID_CELL = 2;

interface PolyInfo {
  tile: number;
  poly: number;
  links: number[];
  /** Edge indices with at least one link (shared with a neighbour). */
  linkedEdges: Set<number>;
}

export function extractNavData(navMesh: NavMesh, query: NavMeshQuery, seeds: readonly Vec3[]): NavData {
  // Pass 1: every polygon, its neighbours (via Detour links) and which edges are shared.
  const polys = new Map<number, PolyInfo>();
  const maxTiles = navMesh.getMaxTiles();
  for (let t = 0; t < maxTiles; t++) {
    const tile = navMesh.getTile(t);
    const header = tile.header();
    if (!header) continue;
    const base = navMesh.getPolyRefBase(tile);
    const count = header.polyCount();
    for (let p = 0; p < count; p++) {
      const poly = tile.polys(p);
      if (poly.getType() === 1) continue; // off-mesh connection
      const info: PolyInfo = { tile: t, poly: p, links: [], linkedEdges: new Set() };
      for (let k = poly.firstLink(); k !== NULL_LINK && k !== -1; ) {
        const link = tile.links(k);
        info.links.push(link.ref());
        info.linkedEdges.add(link.edge());
        k = link.next();
      }
      polys.set(base + p, info);
    }
  }

  // Flood fill from the map's points.
  const reachable = new Set<number>();
  const queue: number[] = [];
  for (const s of seeds) {
    const r = query.findNearestPoly(s, { halfExtents: { x: 2, y: 2, z: 2 } });
    if (r.success && r.nearestRef && polys.has(r.nearestRef) && !reachable.has(r.nearestRef)) {
      reachable.add(r.nearestRef);
      queue.push(r.nearestRef);
    }
  }
  while (queue.length) {
    const ref = queue.pop()!;
    for (const n of polys.get(ref)!.links) {
      if (!reachable.has(n) && polys.has(n)) {
        reachable.add(n);
        queue.push(n);
      }
    }
  }

  // Pass 2: walls and detail triangles of reachable polygons. Sorted for a stable order.
  const tris: number[] = [];
  const walls: number[] = [];
  for (const ref of [...reachable].sort((a, b) => a - b)) {
    const info = polys.get(ref)!;
    const tile = navMesh.getTile(info.tile);
    const poly = tile.polys(info.poly);
    const nv = poly.vertCount();
    const vx: number[] = [];
    const vy: number[] = [];
    const vz: number[] = [];
    for (let j = 0; j < nv; j++) {
      const vi = poly.verts(j) * 3;
      vx.push(tile.verts(vi));
      vy.push(tile.verts(vi + 1));
      vz.push(tile.verts(vi + 2));
    }
    const cx = vx.reduce((s, v) => s + v, 0) / nv;
    const cz = vz.reduce((s, v) => s + v, 0) / nv;
    for (let j = 0; j < nv; j++) {
      if (info.linkedEdges.has(j)) continue;
      const k = (j + 1) % nv;
      const ex = vx[k]! - vx[j]!;
      const ez = vz[k]! - vz[j]!;
      const len = Math.hypot(ex, ez);
      if (len < 1e-4) continue;
      let nx = -ez / len;
      let nz = ex / len;
      if (nx * (cx - vx[j]!) + nz * (cz - vz[j]!) < 0) {
        nx = -nx;
        nz = -nz;
      }
      walls.push(vx[j]!, vy[j]!, vz[j]!, vx[k]!, vy[k]!, vz[k]!, nx, nz);
    }

    const detail = tile.detailMeshes(info.poly);
    const triBase = detail.triBase();
    const vertBase = detail.vertBase();
    for (let t = 0; t < detail.triCount(); t++) {
      for (let c = 0; c < 3; c++) {
        const idx = tile.detailTris((triBase + t) * 4 + c);
        if (idx < nv) {
          tris.push(vx[idx]!, vy[idx]!, vz[idx]!);
        } else {
          const d = (vertBase + idx - nv) * 3;
          tris.push(tile.detailVerts(d), tile.detailVerts(d + 1), tile.detailVerts(d + 2));
        }
      }
    }
  }

  const triArr = new Float64Array(tris);
  const triCount = triArr.length / 9;
  const triCum = new Float64Array(triCount);
  let area = 0;
  const bounds = { minX: Infinity, minZ: Infinity, maxX: -Infinity, maxZ: -Infinity };
  for (let i = 0; i < triCount; i++) {
    const o = i * 9;
    const ax = triArr[o]!, az = triArr[o + 2]!, bx = triArr[o + 3]!, bz = triArr[o + 5]!, cx = triArr[o + 6]!, cz = triArr[o + 8]!;
    area += Math.abs((bx - ax) * (cz - az) - (cx - ax) * (bz - az)) / 2;
    triCum[i] = area;
    bounds.minX = Math.min(bounds.minX, ax, bx, cx);
    bounds.maxX = Math.max(bounds.maxX, ax, bx, cx);
    bounds.minZ = Math.min(bounds.minZ, az, bz, cz);
    bounds.maxZ = Math.max(bounds.maxZ, az, bz, cz);
  }
  if (triCount === 0) throw new Error('Navmesh has no walkable area reachable from the map points');
  bounds.minX -= 2;
  bounds.minZ -= 2;
  bounds.maxX += 2;
  bounds.maxZ += 2;

  const triGrid = new StaticGrid(bounds, GRID_CELL, triCount, (i, out) => {
    const o = i * 9;
    out[0] = Math.min(triArr[o]!, triArr[o + 3]!, triArr[o + 6]!);
    out[1] = Math.min(triArr[o + 2]!, triArr[o + 5]!, triArr[o + 8]!);
    out[2] = Math.max(triArr[o]!, triArr[o + 3]!, triArr[o + 6]!);
    out[3] = Math.max(triArr[o + 2]!, triArr[o + 5]!, triArr[o + 8]!);
  });

  const wallArr = new Float64Array(walls);
  const wallCount = wallArr.length / 8;
  const WALL_REACH = 0.6; // walls affect agents this far away
  const wallGrid = new StaticGrid(bounds, GRID_CELL, wallCount, (i, out) => {
    const o = i * 8;
    out[0] = Math.min(wallArr[o]!, wallArr[o + 3]!) - WALL_REACH;
    out[1] = Math.min(wallArr[o + 2]!, wallArr[o + 5]!) - WALL_REACH;
    out[2] = Math.max(wallArr[o]!, wallArr[o + 3]!) + WALL_REACH;
    out[3] = Math.max(wallArr[o + 2]!, wallArr[o + 5]!) + WALL_REACH;
  });

  return { bounds, triCount, tris: triArr, triCum, area, triGrid, wallCount, walls: wallArr, wallGrid, polyCount: reachable.size };
}

/**
 * Ground height of triangle `t` at (x, z), or NaN if (x, z) is outside it.
 * A small tolerance avoids gaps between neighbouring triangles.
 */
export function triHeight(nav: NavData, t: number, x: number, z: number): number {
  const p = nav.tris;
  const o = t * 9;
  const ax = p[o]!, ay = p[o + 1]!, az = p[o + 2]!;
  const v0x = p[o + 3]! - ax, v0z = p[o + 5]! - az;
  const v1x = p[o + 6]! - ax, v1z = p[o + 8]! - az;
  const v2x = x - ax, v2z = z - az;
  const den = v0x * v1z - v1x * v0z;
  if (Math.abs(den) < 1e-12) return NaN;
  const u = (v2x * v1z - v1x * v2z) / den;
  const v = (v0x * v2z - v2x * v0z) / den;
  const eps = 1e-3;
  if (u < -eps || v < -eps || u + v > 1 + eps) return NaN;
  return ay + u * (p[o + 4]! - ay) + v * (p[o + 7]! - ay);
}

/**
 * Edges of the walkable area at about height y within `radius` of (x, z), as wall indices
 * written to `out` (at most out.length). `stamp` (one entry per wall) and `mark` deduplicate
 * walls listed in several grid cells: pass a new `mark` each call. Returns the count.
 */
export function edgesNear(nav: NavData, x: number, y: number, z: number, radius: number, out: Int32Array, stamp: Uint32Array, mark: number): number {
  const g = nav.wallGrid;
  const w = nav.walls;
  const c0 = Math.max(0, g.col(x - radius));
  const c1 = Math.min(g.cols - 1, g.col(x + radius));
  const r0 = Math.max(0, g.row(z - radius));
  const r1 = Math.min(g.rows - 1, g.row(z + radius));
  const r2 = radius * radius;
  let n = 0;
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const cell = r * g.cols + c;
      for (let q = g.cellStart[cell]!; q < g.cellStart[cell + 1]!; q++) {
        const e = g.items[q]!;
        if (stamp[e] === mark) continue;
        stamp[e] = mark;
        const o = e * 8;
        const ax = w[o]!, az = w[o + 2]!;
        const ex = w[o + 3]! - ax, ez = w[o + 5]! - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez || 1e-9)));
        const qx = ax + t * ex - x;
        const qz = az + t * ez - z;
        if (qx * qx + qz * qz > r2) continue;
        if (Math.abs(w[o + 1]! + t * (w[o + 4]! - w[o + 1]!) - y) > 1.2) continue;
        // Only edges we are inside of (a squeezed NPC may be slightly past one).
        if ((x - ax) * w[o + 6]! + (z - az) * w[o + 7]! < -0.05) continue;
        out[n++] = e;
        if (n === out.length) return n;
      }
    }
  }
  return n;
}

/**
 * How far a walker at (x, z) can go in direction (ux, uz) (unit) before leaving the walkable
 * area through one of `edges` (from `edgesNear`), up to `max`.
 */
export function rayToEdges(nav: NavData, edges: Int32Array, count: number, x: number, z: number, ux: number, uz: number, max: number): number {
  const w = nav.walls;
  let best = max;
  for (let k = 0; k < count; k++) {
    const o = edges[k]! * 8;
    // Outward only: walking along or away from an edge never crosses it.
    if (ux * w[o + 6]! + uz * w[o + 7]! >= 0) continue;
    const ax = w[o]!, az = w[o + 2]!;
    const ex = w[o + 3]! - ax, ez = w[o + 5]! - az;
    const den = ux * ez - uz * ex;
    if (Math.abs(den) < 1e-9) continue;
    const qx = ax - x, qz = az - z;
    const t = (qx * ez - qz * ex) / den;
    if (t < 0 || t >= best) continue;
    const s = (qx * uz - qz * ux) / den;
    if (s < 0 || s > 1) continue;
    best = t;
  }
  return best;
}

/** Whether the straight line from (x0, z0) to (x1, z1) crosses none of `edges`. */
export function clearOfEdges(nav: NavData, edges: Int32Array, count: number, x0: number, z0: number, x1: number, z1: number): boolean {
  const w = nav.walls;
  const dx = x1 - x0, dz = z1 - z0;
  for (let k = 0; k < count; k++) {
    const o = edges[k]! * 8;
    const ax = w[o]!, az = w[o + 2]!;
    const ex = w[o + 3]! - ax, ez = w[o + 5]! - az;
    const den = dx * ez - dz * ex;
    if (Math.abs(den) < 1e-9) continue;
    const qx = ax - x0, qz = az - z0;
    const t = (qx * ez - qz * ex) / den;
    const s = (qx * dz - qz * dx) / den;
    if (t > 0 && t < 1 && s >= 0 && s <= 1) return false;
  }
  return true;
}

/**
 * The floor under (x, z) closest to height `yHint`, within `maxDy`.
 * Returns the triangle index, or -1. Writes the height to `out[0]`.
 */
export function findFloor(nav: NavData, x: number, z: number, yHint: number, maxDy: number, out: Float64Array): number {
  const g = nav.triGrid;
  const cell = g.cellAt(x, z);
  let best = -1;
  let bestDy = maxDy;
  for (let k = g.cellStart[cell]!; k < g.cellStart[cell + 1]!; k++) {
    const t = g.items[k]!;
    const y = triHeight(nav, t, x, z);
    if (Number.isNaN(y)) continue;
    const dy = Math.abs(y - yHint);
    if (dy <= bestDy) {
      bestDy = dy;
      best = t;
      out[0] = y;
    }
  }
  return best;
}

const snapY = new Float64Array(1);

/**
 * The walkable floor nearest a point: first straight above or below it (within `maxDy`), then
 * in rings outwards up to `radius`. Writes x, y, z to `out` and returns the triangle, or -1.
 * For putting someone down where an estimate put them: a route blended between its corners,
 * on a stair with a landing, can be a metre or two off the steps.
 */
export function snapToFloor(nav: NavData, x: number, y: number, z: number, out: Float64Array, maxDy = 2, radius = 2): number {
  for (let ring = 0; ring <= 8; ring++) {
    const d = (radius * ring) / 8;
    const n = ring ? 12 : 1;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      const cx = x + Math.sin(a) * d;
      const cz = z + Math.cos(a) * d;
      const t = findFloor(nav, cx, cz, y, maxDy, snapY);
      if (t < 0) continue;
      out[0] = cx;
      out[1] = snapY[0]!;
      out[2] = cz;
      return t;
    }
  }
  return -1;
}

/**
 * Distance (XZ) from (x, z) to the nearest edge of the walkable area at about height y (a wall,
 * a railing, a drop), up to `max` (returned if nothing is nearer). Edges are the navmesh
 * boundary, which runs about one body radius off the walls themselves. With `nearest`, the
 * nearest edge point's x and z are written to it (when one is found within `max`).
 */
export function edgeDistance(nav: NavData, x: number, y: number, z: number, max: number, nearest?: Float64Array): number {
  const g = nav.wallGrid;
  const w = nav.walls;
  let best = max;
  const c0 = g.col(x);
  const r0 = g.row(z);
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const c = c0 + dc;
      const r = r0 + dr;
      if (c < 0 || r < 0 || c >= g.cols || r >= g.rows) continue;
      const cell = r * g.cols + c;
      for (let q = g.cellStart[cell]!; q < g.cellStart[cell + 1]!; q++) {
        const o = g.items[q]! * 8;
        const ax = w[o]!, ay = w[o + 1]!, az = w[o + 2]!;
        const ex = w[o + 3]! - ax, ez = w[o + 5]! - az;
        const len2 = ex * ex + ez * ez || 1e-9;
        const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / len2));
        if (Math.abs(ay + t * (w[o + 4]! - ay) - y) > 1.2) continue;
        const d = Math.hypot(x - (ax + t * ex), z - (az + t * ez));
        if (d < best) {
          best = d;
          if (nearest) {
            nearest[0] = ax + t * ex;
            nearest[1] = az + t * ez;
          }
        }
      }
    }
  }
  return best;
}

/** Uniformly random point on the reachable walkable area; `r1..r3` are uniform in [0, 1). */
export function sampleNavPoint(nav: NavData, r1: number, r2: number, r3: number): Vec3 {
  const target = r1 * nav.area;
  let lo = 0;
  let hi = nav.triCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (nav.triCum[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  const o = lo * 9;
  const p = nav.tris;
  const s = Math.sqrt(r2);
  const a = 1 - s;
  const b = s * (1 - r3);
  const c = s * r3;
  return {
    x: a * p[o]! + b * p[o + 3]! + c * p[o + 6]!,
    y: a * p[o + 1]! + b * p[o + 4]! + c * p[o + 7]!,
    z: a * p[o + 2]! + b * p[o + 5]! + c * p[o + 8]!,
  };
}

/**
 * A random point on the walkable floor within about `radius` metres of (x, z), or null if
 * `attempts` tries land only on buildings. Uses the triangle grid, so it's cheap anywhere on
 * a big map (uniform sampling over the whole map rarely lands near the agent).
 */
export function sampleNavPointNear(nav: NavData, x: number, z: number, radius: number, rand: () => number, attempts = 10): Vec3 | null {
  const g = nav.triGrid;
  const p = nav.tris;
  for (let k = 0; k < attempts; k++) {
    const a = rand() * Math.PI * 2;
    const d = radius * Math.sqrt(rand());
    const cell = g.cellAt(x + Math.cos(a) * d, z + Math.sin(a) * d);
    const start = g.cellStart[cell]!;
    const count = g.cellStart[cell + 1]! - start;
    if (count === 0) continue;
    const o = g.items[start + Math.floor(rand() * count)]! * 9;
    const s = Math.sqrt(rand());
    const r = rand();
    const u = 1 - s;
    const v = s * (1 - r);
    const w = s * r;
    return {
      x: u * p[o]! + v * p[o + 3]! + w * p[o + 6]!,
      y: u * p[o + 1]! + v * p[o + 4]! + w * p[o + 7]!,
      z: u * p[o + 2]! + v * p[o + 5]! + w * p[o + 8]!,
    };
  }
  return null;
}
