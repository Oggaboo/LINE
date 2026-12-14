/**
 * The space map: what each bit of walkable floor *is*. The navmesh only says where people can
 * walk; people also know that this is a corridor, that is someone else's classroom, this is a
 * doorway, that is a staircase. Crowd steering keeps people to the spaces their route uses, and the
 * population layer chooses where people stand by it (see docs/engine/navigation.md, "Spaces").
 *
 * Spaces come from what a map already declares, with no extra authoring:
 *
 *  - every stair core (`MapDef.stairs`): its flights and half-landings;
 *  - every opening in a wall (`MapDef.openings`, recorded by `wallWithDoors`): the doorway;
 *  - every place (`MapDef.places`): its floor, plus floor connected to it within `NEAR_PLACE`
 *    (the strip between a corridor's declared area and its walls, say), never through a wall or
 *    a doorway;
 *  - everything else is open floor, where anyone may walk and stand.
 *
 * Lookups are O(1): the floor is rasterised at load into `CELL` squares, one raster per `BAND` of
 * height (so storeys and stairs above each other don't mix).
 */
import type { MapDef, OpeningDef } from '../world/map';
import { findFloor, type NavData } from './navdata';

export type SpaceKind = 'place' | 'opening' | 'stairs';

export interface Space {
  kind: SpaceKind;
  /** The place id, the stair core id, or the door id of an opening ('' for a plain opening). */
  ref: string;
  /** People stop here (wait, stand about): places do; openings and stairs are for passing through. */
  standable: boolean;
  /**
   * Only people whose route uses it go in: rooms, doorways, staircases. Passages (corridors,
   * lobbies, halls: places marked `passage`) are anyone's to step into.
   */
  exclusive: boolean;
}

/** spaceAt: open floor (no space declared there). */
export const OPEN = -1;
/** spaceAt: no floor known there. */
export const NO_FLOOR = -2;

export interface SpaceMap {
  spaces: Space[];
  /** Every opening in a wall (doors and plain openings), in space order from `openingBase`. */
  openings: OpeningDef[];
  openingBase: number;
  /**
   * Per opening: 1 if it joins two passages (a corridor and a stair lobby, a hall and a
   * corridor), where everyone going that way passes; 0 for a doorway into a room.
   */
  throughway: Uint8Array;
  /** Space index of each place, by place id. */
  placeSpace: Map<string, number>;
  cell: number;
  band: number;
  minX: number;
  minZ: number;
  cols: number;
  rows: number;
  /** Raster per height band: 0 nothing, 1 open floor, k + 2 space k. */
  bands: Map<number, Int16Array>;
  /** Per cell of the navmesh triangle grid: 1 where different spaces (or a space and open floor) meet. */
  boundaryCell: Uint8Array;
  /**
   * Which spaces touch which (sound and sight pass between them). Node k is space k; node
   * `spaces.length` is open floor.
   */
  adjacent: number[][];
}

const CELL = 0.25;
const BAND = 1;
/** Floor this close to a place, on its level, belongs to it (m). */
const NEAR_PLACE = 1.5;
/** An opening's space reaches this far either side of the wall (m). */
const OPENING_REACH = 0.15;

/**
 * Builds the space map, or returns null when the map declares nothing (no places, openings or
 * stair cores): then all floor is open and nobody needs to look.
 */
export function buildSpaces(nav: NavData, map: MapDef): SpaceMap | null {
  const places = map.places ?? [];
  const stairs = map.stairs ?? [];
  const openings = [...(map.openings ?? [])];
  // Doors declared directly (not through wallWithDoors) are openings too.
  for (const d of map.doors ?? []) {
    if (!openings.some((o) => o.door === d.id)) openings.push({ position: d.position, width: d.width, axis: d.axis, depth: d.depth, door: d.id });
  }
  if (!places.length && !stairs.length && !openings.length) return null;

  const spaces: Space[] = [];
  const placeSpace = new Map<string, number>();
  const stairBase = spaces.length;
  for (const s of stairs) spaces.push({ kind: 'stairs', ref: s.id, standable: false, exclusive: true });
  const openingBase = spaces.length;
  for (const o of openings) spaces.push({ kind: 'opening', ref: o.door ?? '', standable: false, exclusive: true });
  const placeBase = spaces.length;
  for (const p of places) {
    placeSpace.set(p.id, spaces.length);
    spaces.push({ kind: 'place', ref: p.id, standable: true, exclusive: !p.passage });
  }

  /** The space of a point on the floor (y = floor height), given whether the floor slopes there. */
  const classify = (x: number, y: number, z: number, sloped: boolean): number => {
    for (let k = 0; k < stairs.length; k++) {
      const s = stairs[k]!;
      const [x0, z0, x1, z1] = s.rect;
      if (x < x0 || x > x1 || z < z0 || z > z1 || y < s.y0 - 0.2 || y > s.y1 + 0.3) continue;
      if (sloped || (y > s.y0 + 0.4 && y < s.y1 - 0.2)) return stairBase + k;
    }
    for (let k = 0; k < openings.length; k++) {
      const o = openings[k]!;
      if (Math.abs(y - o.position.y) > 0.7) continue;
      const along = o.axis === 'x' ? x - o.position.x : z - o.position.z;
      const across = o.axis === 'x' ? z - o.position.z : x - o.position.x;
      if (Math.abs(along) <= o.width / 2 && Math.abs(across) <= o.depth / 2 + OPENING_REACH) return openingBase + k;
    }
    let best = -1;
    let bestArea = Infinity;
    for (let k = 0; k < places.length; k++) {
      const p = places[k]!;
      if (y < p.min.y - 0.3 || y > p.min.y + 1) continue;
      if (x < p.min.x || x > p.max.x || z < p.min.z || z > p.max.z) continue;
      const area = (p.max.x - p.min.x) * (p.max.z - p.min.z);
      if (area < bestArea) {
        bestArea = area;
        best = k;
      }
    }
    return best >= 0 ? placeBase + best : OPEN;
  };

  const { minX, minZ, maxX, maxZ } = nav.bounds;
  const cols = Math.ceil((maxX - minX) / CELL) + 1;
  const rows = Math.ceil((maxZ - minZ) / CELL) + 1;
  const bands = new Map<number, Int16Array>();
  const spaceAtRaw = (x: number, y: number, z: number) => {
    const c = Math.floor((x - minX) / CELL);
    const r = Math.floor((z - minZ) / CELL);
    if (c < 0 || r < 0 || c >= cols || r >= rows) return NO_FLOOR;
    const v = bands.get(Math.floor(y / BAND))?.[r * cols + c] ?? 0;
    return v ? v - 2 : NO_FLOOR;
  };
  const raster = (b: number) => {
    let r = bands.get(b);
    if (!r) bands.set(b, (r = new Int16Array(cols * rows)));
    return r;
  };
  const write = (x: number, y: number, z: number, sloped: boolean) => {
    const c = Math.floor((x - minX) / CELL);
    const r = Math.floor((z - minZ) / CELL);
    if (c < 0 || r < 0 || c >= cols || r >= rows) return;
    raster(Math.floor(y / BAND))[r * cols + c] = classify(x, y, z, sloped) + 2;
  };
  const t9 = nav.tris;
  for (let t = 0; t < nav.triCount; t++) {
    const o = t * 9;
    const ax = t9[o]!, ay = t9[o + 1]!, az = t9[o + 2]!;
    const bx = t9[o + 3]!, by = t9[o + 4]!, bz = t9[o + 5]!;
    const cx = t9[o + 6]!, cy = t9[o + 7]!, cz = t9[o + 8]!;
    // Sloped: the triangle's normal leans more than about 6 degrees.
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz);
    const sloped = nl > 1e-9 && Math.abs(ny) / nl < 0.995;
    const den = ux * vz - vx * uz;
    if (Math.abs(den) < 1e-12) continue;
    // Every cell centre inside the triangle, and the centroid (for slivers that hold none).
    write((ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3, sloped);
    const c0 = Math.floor((Math.min(ax, bx, cx) - minX) / CELL);
    const c1 = Math.floor((Math.max(ax, bx, cx) - minX) / CELL);
    const r0 = Math.floor((Math.min(az, bz, cz) - minZ) / CELL);
    const r1 = Math.floor((Math.max(az, bz, cz) - minZ) / CELL);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const px = minX + (c + 0.5) * CELL;
        const pz = minZ + (r + 0.5) * CELL;
        const wx = px - ax, wz = pz - az;
        const u = (wx * vz - vx * wz) / den;
        const v = (ux * wz - wx * uz) / den;
        if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
        write(px, ay + u * uy + v * vy, pz, sloped);
      }
    }
  }

  // Places grow over the open floor connected to them, up to NEAR_PLACE: a flood fill, so they
  // never reach through a wall (no floor there) or a doorway (the opening's own space).
  const steps = Math.round(NEAR_PLACE / CELL);
  const isPlace = (v: number) => v - 2 >= placeBase;
  for (const r of bands.values()) {
    let front: number[] = [];
    for (let k = 0; k < r.length; k++) if (isPlace(r[k]!)) front.push(k);
    for (let s = 0; s < steps && front.length; s++) {
      const next: number[] = [];
      for (const k of front) {
        const c = k % cols;
        for (const n of [k - 1, k + 1, k - cols, k + cols]) {
          if (n < 0 || n >= r.length || (Math.abs((n % cols) - c) > 1)) continue;
          if (r[n] !== 1) continue;
          r[n] = r[k]!;
          next.push(n);
        }
      }
      front = next;
    }
  }

  // A doorway is private only if it leads into a room: an opening between two passages (a
  // corridor and a stair lobby, say) is passage too.
  const f = new Float64Array(1);
  openings.forEach((o, k) => {
    const sides = [-1, 1].map((sgn) => {
      const reach = o.depth / 2 + OPENING_REACH + 0.3;
      const x = o.axis === 'x' ? o.position.x : o.position.x + sgn * reach;
      const z = o.axis === 'x' ? o.position.z + sgn * reach : o.position.z;
      if (findFloor(nav, x, z, o.position.y + 0.1, 0.8, f) < 0) return OPEN;
      return spaceAtRaw(x, f[0]!, z);
    });
    if (sides.every((sp) => sp < 0 || !spaces[sp]!.exclusive)) spaces[openingBase + k]!.exclusive = false;
  });

  // Cells of the triangle grid where spaces meet: only there can a space edge be near.
  const g = nav.triGrid;
  const boundaryCell = new Uint8Array(g.cols * g.rows);
  const per = g.cellSize / CELL;
  for (const r of bands.values()) {
    for (let gr = 0; gr < g.rows; gr++) {
      for (let gc = 0; gc < g.cols; gc++) {
        if (boundaryCell[gr * g.cols + gc]) continue;
        let first = 0;
        const sx = Math.floor((g.bounds.minX + gc * g.cellSize - minX) / CELL);
        const sz = Math.floor((g.bounds.minZ + gr * g.cellSize - minZ) / CELL);
        scan: for (let rr = sz; rr < sz + per; rr++) {
          if (rr < 0 || rr >= rows) continue;
          for (let cc = sx; cc < sx + per; cc++) {
            if (cc < 0 || cc >= cols) continue;
            const v = r[rr * cols + cc]!;
            if (!v) continue;
            if (!first) first = v;
            else if (v !== first) {
              boundaryCell[gr * g.cols + gc] = 1;
              break scan;
            }
          }
        }
      }
    }
  }
  // Which spaces touch: neighbouring cells of different spaces, on the same band.
  const open = spaces.length;
  const adj = Array.from({ length: spaces.length + 1 }, () => new Set<number>());
  const node = (v: number) => (v === 1 ? open : v - 2);
  for (const r of bands.values()) {
    for (let k = 0; k < r.length; k++) {
      const v = r[k]!;
      if (!v) continue;
      for (const n of [k + 1, k + cols]) {
        if ((n === k + 1 && (k + 1) % cols === 0) || n >= r.length) continue;
        const w = r[n]!;
        if (!w || w === v) continue;
        adj[node(v)]!.add(node(w));
        adj[node(w)]!.add(node(v));
      }
    }
  }
  const adjacent = adj.map((s) => [...s]);
  // Throughways: openings with a passage (or open floor) on both sides.
  const throughway = new Uint8Array(openings.length);
  openings.forEach((o, k) => {
    const reach = o.depth / 2 + OPENING_REACH + 0.4;
    const side = (sgn: number) => {
      const x = o.axis === 'x' ? o.position.x : o.position.x + sgn * reach;
      const z = o.axis === 'x' ? o.position.z + sgn * reach : o.position.z;
      const s = spaceAtRaw(x, o.position.y + 0.05, z);
      return s === OPEN || (s >= 0 && spaces[s]!.kind === 'place' && !spaces[s]!.exclusive);
    };
    throughway[k] = side(1) && side(-1) ? 1 : 0;
  });
  return { spaces, openings, openingBase, throughway, placeSpace, cell: CELL, band: BAND, minX, minZ, cols, rows, bands, boundaryCell, adjacent };
}

/**
 * How many spaces apart two spaces are (0 the same, 2 a room and the corridor outside its door:
 * the doorway is a space between), up to `max`; Infinity beyond. Open floor (OPEN) is one node.
 */
export function spaceHops(m: SpaceMap, a: number, b: number, max: number): number {
  const node = (s: number) => (s < 0 ? m.spaces.length : s);
  const from = node(a);
  const to = node(b);
  if (from === to) return 0;
  let front = [from];
  const seen = new Set(front);
  for (let h = 1; h <= max; h++) {
    const next: number[] = [];
    for (const f of front) {
      for (const n of m.adjacent[f]!) {
        if (n === to) return h;
        if (!seen.has(n)) {
          seen.add(n);
          next.push(n);
        }
      }
    }
    front = next;
  }
  return Infinity;
}

/**
 * Distance (XZ) from a point to the nearest opening's doorway on about the same level, or
 * Infinity. With `throughwayExtra`, throughways (see SpaceMap.throughway) count as that much
 * nearer: a spot must keep further from them.
 */
export function openingDistance(m: SpaceMap, x: number, y: number, z: number, throughwayExtra = 0): number {
  let best = Infinity;
  for (let k = 0; k < m.openings.length; k++) {
    const o = m.openings[k]!;
    if (Math.abs(y - o.position.y) > 1) continue;
    const along = o.axis === 'x' ? x - o.position.x : z - o.position.z;
    const across = o.axis === 'x' ? z - o.position.z : x - o.position.x;
    const da = Math.max(0, Math.abs(along) - o.width / 2);
    const dc = Math.max(0, Math.abs(across) - o.depth / 2);
    best = Math.min(best, Math.hypot(da, dc) - (m.throughway[k] ? throughwayExtra : 0));
  }
  return best;
}

/**
 * The space at a point on the floor (y = the floor's height there, as navmesh queries give it):
 * a space index, OPEN, or NO_FLOOR.
 */
export function spaceAt(m: SpaceMap, x: number, y: number, z: number): number {
  const c = Math.floor((x - m.minX) / m.cell);
  const r = Math.floor((z - m.minZ) / m.cell);
  if (c < 0 || r < 0 || c >= m.cols || r >= m.rows) return NO_FLOOR;
  const k = r * m.cols + c;
  let v = m.bands.get(Math.floor(y / m.band))?.[k] ?? 0;
  // On a slope the cell centre's height can fall in the next band.
  if (!v) v = m.bands.get(Math.floor((y + 0.2) / m.band))?.[k] ?? 0;
  if (!v) v = m.bands.get(Math.floor((y - 0.2) / m.band))?.[k] ?? 0;
  return v ? v - 2 : NO_FLOOR;
}
