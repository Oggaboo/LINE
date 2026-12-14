/**
 * Navmesh building and queries (Recast/Detour via recast-navigation, WebAssembly).
 */
import { FloatArray, getNavMeshPositionsAndIndices, init as initRecast, markConvexPolyArea, NavMeshQuery, QueryFilter, type NavMesh } from 'recast-navigation';
import { generateTiledNavMesh } from './vendor/tiled-navmesh';
import type { Vec3 } from '../core/math';
import { navGeometry } from '../world/geometry';
import type { DoorDef, MapDef } from '../world/map';

/** Navmesh area id for door openings (each door's opening becomes its own polygons). */
export const DOOR_AREA = 1;
/** Navmesh area of stair core k (MapDef.stairs) is STAIR_AREA + k. */
export const STAIR_AREA = 2;
/** At most this many stair cores get their own area (the rest are plain floor). */
export const MAX_STAIR_AREAS = 40;
/** Route cost multiplier for the stair cores a route is told to avoid. */
const AVOID_STAIRS_COST = 25;
/** Polygon flag for a locked door: the route filter excludes it. */
export const LOCKED_FLAG = 0x80;
/** Navmesh areas of carriageways and crossings (MapDef.navAreas). */
export const ROAD_AREA = 50;
export const CROSSING_AREA = 51;
/**
 * Route cost per metre over each kind of area, against 1 for a pavement or floor. Walking along a
 * carriageway costs as much as six times the distance on a pavement, so people keep to pavements
 * and cross at crossings, unless the nearest one is far out of their way (then they cross where
 * they are, as people do).
 */
export const NAV_AREA_COST = { road: 6, crossing: 1 };

/** NPC body used for navmesh generation. Units: metres. */
export const AGENT = {
  radius: 0.25,
  height: 1.8,
  /** Must clear one stair riser (0.175 m) with margin for voxel rounding (spike 01, finding 3). */
  maxClimb: 0.4,
  maxSlopeDeg: 45,
} as const;

const CELL = 0.15;
const CELL_HEIGHT = 0.1;

export const NAV_CONFIG = {
  cs: CELL,
  ch: CELL_HEIGHT,
  tileSize: 64,
  walkableSlopeAngle: AGENT.maxSlopeDeg,
  walkableHeight: Math.ceil(AGENT.height / CELL_HEIGHT),
  walkableClimb: Math.floor(AGENT.maxClimb / CELL_HEIGHT),
  walkableRadius: Math.ceil(AGENT.radius / CELL),
  maxEdgeLen: 80,
  maxSimplificationError: 1.3,
  minRegionArea: 8,
  mergeRegionArea: 20,
  maxVertsPerPoly: 6,
  detailSampleDist: 6,
  detailSampleMaxError: 1,
};

let ready: Promise<void> | null = null;
/** Loads the WebAssembly module once. */
export function initNav(): Promise<void> {
  ready ??= initRecast();
  return ready;
}

export interface NavWorld {
  navMesh: NavMesh;
  query: NavMeshQuery;
  /** Route filter: excludes locked doors. Pass it to every route query. */
  filter: QueryFilter;
  /**
   * One filter per stair core (MapDef.stairs order): like `filter`, but every other stair core
   * costs AVOID_STAIRS_COST times as much, so routes between storeys take that core.
   */
  stairFilters: QueryFilter[];
  /** The navmesh polygons of each door's opening. */
  doorPolys: Map<string, number[]>;
  buildMs: number;
  triangleCount: number;
}

/** Locks or unlocks a door for route planning (routes already planned are not changed). */
export function setDoorLocked(nav: NavWorld, id: string, locked: boolean): void {
  for (const ref of nav.doorPolys.get(id) ?? []) {
    const { flags } = nav.navMesh.getPolyFlags(ref);
    nav.navMesh.setPolyFlags(ref, locked ? flags | LOCKED_FLAG : flags & ~LOCKED_FLAG);
  }
}

/**
 * The opening of a door as a convex polygon (x, y, z per corner), slightly deeper than the wall;
 * half a metre deeper each side for a door on a tile's edge, so it still gets a polygon on each
 * side wide enough to survive (a thinner strip was dropped there, cutting the door off).
 */
function doorFootprint(d: DoorDef, onTileEdge: boolean): number[] {
  const hw = d.width / 2;
  const hd = d.depth / 2 + (onTileEdge ? 0.5 : 0.25);
  const { x, y, z } = d.position;
  return d.axis === 'x'
    ? [x - hw, y, z - hd, x + hw, y, z - hd, x + hw, y, z + hd, x - hw, y, z + hd]
    : [x - hd, y, z - hw, x + hd, y, z - hw, x + hd, y, z + hw, x - hd, y, z + hw];
}

/** Route search working memory: long routes across big maps need more than Detour's default 2,048. */
const QUERY_NODES = 16384;

export function buildNavWorld(map: MapDef): NavWorld {
  const { positions, indices } = navGeometry(map);
  const cs = map.navCellSize ?? CELL;
  const config = { ...NAV_CONFIG, cs, walkableRadius: Math.ceil(AGENT.radius / cs) };
  const doors = map.doors ?? [];
  // Where tiles meet: the generator's grid starts at the geometry's lowest corner.
  let minX = Infinity;
  let minZ = Infinity;
  for (let i = 0; i < indices.length; i++) {
    minX = Math.min(minX, positions[indices[i]! * 3]!);
    minZ = Math.min(minZ, positions[indices[i]! * 3 + 2]!);
  }
  const tile = config.tileSize * cs;
  const toEdge = (v: number, origin: number) => {
    const m = (((v - origin) % tile) + tile) % tile;
    return Math.min(m, tile - m);
  };
  const onTileEdge = (d: DoorDef) => {
    const [across, along] = d.axis === 'x' ? [toEdge(d.position.z, minZ), toEdge(d.position.x, minX)] : [toEdge(d.position.x, minX), toEdge(d.position.z, minZ)];
    return across < 0.6 || along < d.width / 2 + 0.3;
  };
  // Door openings: marked as their own area on every tile, so they become separate polygons.
  const footprints = doors.map((d) => {
    const arr = new FloatArray();
    arr.copy(doorFootprint(d, onTileEdge(d)));
    return { arr, hmin: d.position.y - 0.4, hmax: d.position.y + 1.2 };
  });
  // Stair cores: each its own area, so a route can be steered through a particular one.
  const stairs = (map.stairs ?? []).slice(0, MAX_STAIR_AREAS).map((st, k) => {
    const [x0, z0, x1, z1] = st.rect;
    const arr = new FloatArray();
    arr.copy([x0, st.y0, z0, x1, st.y0, z0, x1, st.y0, z1, x0, st.y0, z1]);
    return { arr, hmin: st.y0 - 0.3, hmax: st.y1 + 0.3, area: STAIR_AREA + k };
  });
  // Carriageways, then crossings over them (later marks win), then doors and stairs.
  const areaOf = { road: ROAD_AREA, crossing: CROSSING_AREA } as const;
  const streetAreas = [...(map.navAreas ?? [])]
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'road' ? -1 : 1))
    .map((a) => {
      const [x0, z0, x1, z1] = a.rect;
      const arr = new FloatArray();
      arr.copy([x0, a.y, z0, x1, a.y, z0, x1, a.y, z1, x0, a.y, z1]);
      // Generous in height (spans' tops round up to whole voxels); the rectangle keeps it off the pavements.
      return { arr, hmin: a.y - 0.5, hmax: a.y + 0.5, area: areaOf[a.kind] };
    });
  const marks = [...streetAreas, ...footprints.map((f) => ({ ...f, area: DOOR_AREA })), ...stairs];
  const markAreas = marks.length
    ? (ctx: unknown, chf: unknown) => {
        for (const f of marks) markConvexPolyArea(ctx as never, f.arr, 4, f.hmin, f.hmax, f.area, chf as never);
      }
    : undefined;
  const t0 = performance.now();
  const result = generateTiledNavMesh(positions, indices, { ...config, markAreas });
  const buildMs = performance.now() - t0;
  for (const f of marks) f.arr.destroy();
  if (!result.success || !result.navMesh) {
    throw new Error(`Navmesh build failed for map "${map.id}": ${'error' in result ? String(result.error) : 'unknown error'}`);
  }
  const navMesh: NavMesh = result.navMesh;
  const query = new NavMeshQuery(navMesh, { maxNodes: QUERY_NODES });
  const filter = new QueryFilter();
  filter.includeFlags = 0xffff;
  filter.excludeFlags = LOCKED_FLAG;
  const streetCosts = (f: QueryFilter) => {
    f.setAreaCost(ROAD_AREA, NAV_AREA_COST.road);
    f.setAreaCost(CROSSING_AREA, NAV_AREA_COST.crossing);
  };
  streetCosts(filter);
  // Each door's polygons: door-area polygons overlapping its opening.
  const doorPolys = new Map<string, number[]>();
  for (const d of doors) {
    const half = d.axis === 'x' ? { x: d.width / 2, y: 1, z: d.depth / 2 + 0.2 } : { x: d.depth / 2 + 0.2, y: 1, z: d.width / 2 };
    const r = query.queryPolygons({ x: d.position.x, y: d.position.y + 0.2, z: d.position.z }, half, { maxPolys: 32 });
    doorPolys.set(d.id, r.polyRefs.filter((ref) => navMesh.getPolyArea(ref).area === DOOR_AREA));
  }
  const stairFilters = stairs.map((_, k) => {
    const f = new QueryFilter();
    f.includeFlags = 0xffff;
    f.excludeFlags = LOCKED_FLAG;
    for (let j = 0; j < stairs.length; j++) f.setAreaCost(STAIR_AREA + j, j === k ? 1 : AVOID_STAIRS_COST);
    streetCosts(f);
    return f;
  });
  const nav: NavWorld = { navMesh, query, filter, stairFilters, doorPolys, buildMs, triangleCount: indices.length / 3 };
  for (const d of doors) if (d.state === 'locked') setDoorLocked(nav, d.id, true);
  return nav;
}

/** Navmesh polygons as triangles, for the debug overlay. */
export function navMeshDebugGeometry(navMesh: NavMesh): { positions: Float32Array; indices: Uint32Array } {
  const [positions, indices] = getNavMeshPositionsAndIndices(navMesh);
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

const SNAP_EXTENTS = { x: 1, y: 1.5, z: 1 };

/** Nearest point on the navmesh, or null if nothing is within reach. */
export function snapToNav(query: NavMeshQuery, p: Vec3): Vec3 | null {
  const r = query.findClosestPoint(p, { halfExtents: SNAP_EXTENTS });
  return r.success && r.polyRef !== 0 ? { x: r.point.x, y: r.point.y, z: r.point.z } : null;
}

export interface Reachability {
  reachable: boolean;
  /** Where the path actually ended. Detour returns partial paths as "success". */
  end: Vec3 | null;
  gap: number;
}

/** True only if a path really arrives at `to` (within `tolerance` metres, in 3D). */
export function reachable(query: NavMeshQuery, from: Vec3, to: Vec3, tolerance = 0.6): Reachability {
  const a = snapToNav(query, from);
  const b = snapToNav(query, to);
  if (!a || !b) return { reachable: false, end: null, gap: Infinity };
  const r = query.computePath(a, b, { halfExtents: SNAP_EXTENTS, maxPathPolys: 4096, maxStraightPathPoints: 1024 });
  const last = r.path[r.path.length - 1];
  if (!r.success || !last) return { reachable: false, end: null, gap: Infinity };
  const gap = Math.hypot(last.x - b.x, last.y - b.y, last.z - b.z);
  return { reachable: gap <= tolerance, end: { x: last.x, y: last.y, z: last.z }, gap };
}

/**
 * Map points that aren't connected to the rest. Empty means fully connected.
 *
 * The navmesh has no one-way links, so reachability is symmetric and transitive: if every point
 * reaches the first point and back, every pair is connected. That is 2(n-1) route queries
 * instead of n(n-1), which matters on the City map (over 120 points).
 */
export function connectivityFailures(query: NavMeshQuery, map: MapDef): Array<{ from: string; to: string; gap: number }> {
  const failures: Array<{ from: string; to: string; gap: number }> = [];
  const [hub, ...rest] = map.points;
  if (!hub) return failures;
  for (const p of rest) {
    const there = reachable(query, hub.position, p.position);
    if (!there.reachable) failures.push({ from: hub.name, to: p.name, gap: there.gap });
    const back = reachable(query, p.position, hub.position);
    if (!back.reachable) failures.push({ from: p.name, to: hub.name, gap: back.gap });
  }
  return failures;
}
