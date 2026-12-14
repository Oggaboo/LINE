/**
 * Small helper for writing maps in code.
 */
import type { Vec3 } from '../core/math';
import { BUILDING, type AnchorDef, type BuildingDef, type ChunkDef, type Dir, type DoorDef, type DoorState, type MapDef, type MapPoint, type MaterialId, type OpeningDef, type PlaceDef, type PortalDef, type Prim, type SlotDef, type StairDef, type SwitchDef } from './map';
import type { BayDef, CrossingDef, JunctionDef, NavAreaDef, RoadDef, SignalDef, StopDef } from './streets';

/** An axis-aligned rectangle on the floor plan: [x0, z0, x1, z1]. */
export type Rect = [number, number, number, number];

export interface PrimFlags {
  visible?: boolean;
  collide?: boolean;
  nav?: boolean;
}

export interface StairsSpec {
  /** Where the first riser meets the floor, on the flight's left/low-coordinate edge. */
  x: number;
  y: number;
  z: number;
  /** Direction the flight climbs. */
  dir: Dir;
  risers: number;
  width?: number;
  rise?: number;
  run?: number;
  material?: MaterialId;
}

export interface StairsResult {
  /** Coordinate along `dir`'s axis where the flight's top edge is (where a landing starts). */
  topEdge: number;
  /** Height of the top of the flight. */
  topY: number;
}

/** Vertical thickness of a stair flight's sloped slab. */
const STAIR_SLAB = 0.35;

const flags = (f: PrimFlags = {}) => ({ visible: f.visible ?? true, collide: f.collide ?? true, nav: f.nav ?? true });

export class MapBuilder {
  private prims: Prim[] = [];
  private points: MapPoint[] = [];
  private anchors: AnchorDef[] = [];
  private places: PlaceDef[] = [];
  private chunks: ChunkDef[] = [];
  private portals: PortalDef[] = [];
  private doors: DoorDef[] = [];
  private switches: SwitchDef[] = [];
  private stairDefs: StairDef[] = [];
  private openings: OpeningDef[] = [];
  private roads: RoadDef[] = [];
  private junctions: JunctionDef[] = [];
  private crossings: CrossingDef[] = [];
  private bays: BayDef[] = [];
  private stops: StopDef[] = [];
  private signals: SignalDef[] = [];
  private navAreas: NavAreaDef[] = [];
  private buildingDefs: BuildingDef[] = [];

  /** Declares a building and its use (see BuildingDef); `entrance` builds its ways in. */
  building(d: BuildingDef): this {
    if (this.buildingDefs.some((o) => o.id === d.id)) throw new Error(`Duplicate building id "${d.id}"`);
    this.buildingDefs.push(d);
    return this;
  }

  /** Street data (the helpers in streets.ts call these, and add the geometry). */
  road(d: RoadDef): this {
    if (this.roads.some((o) => o.id === d.id)) throw new Error(`Duplicate road id "${d.id}"`);
    this.roads.push(d);
    return this;
  }
  junction(d: JunctionDef): this {
    this.junctions.push(d);
    return this;
  }
  crossing(d: CrossingDef): this {
    this.crossings.push(d);
    return this;
  }
  bay(d: BayDef): this {
    this.bays.push(d);
    return this;
  }
  stop(d: StopDef): this {
    this.stops.push(d);
    return this;
  }
  signal(d: SignalDef): this {
    this.signals.push(d);
    return this;
  }
  navArea(d: NavAreaDef): this {
    this.navAreas.push(d);
    return this;
  }
  /** The parking bays declared so far (to park things in them). */
  peekBays(): readonly BayDef[] {
    return this.bays;
  }

  /** Declares a door (usually via `wallWithDoors` with an id on the opening). */
  door(d: DoorDef): this {
    if (this.doors.some((o) => o.id === d.id)) throw new Error(`Duplicate door id "${d.id}"`);
    this.doors.push(d);
    return this;
  }

  /** Declares an opening in a wall (`wallWithDoors` does this for every opening it leaves). */
  opening(o: OpeningDef): this {
    this.openings.push(o);
    return this;
  }

  /** Declares a stair core (`stairCore` does this for you). */
  stairway(d: Omit<StairDef, 'id'> & { id?: string }): this {
    const [x0, z0, x1, z1] = d.rect;
    this.stairDefs.push({ ...d, id: d.id ?? `stairs-${this.stairDefs.length}`, rect: [Math.min(x0, x1), Math.min(z0, z1), Math.max(x0, x1), Math.max(z0, z1)] });
    return this;
  }

  /** Declares a light switch for a place. */
  lightSwitch(s: SwitchDef): this {
    this.switches.push(s);
    return this;
  }

  /** Declares a chunk: `rect` in plan, from height `y0` up to (not including) `y1`. */
  chunk(c: { id: string; name: string; rect: Rect; y0: number; y1: number }): this {
    const [x0, z0, x1, z1] = c.rect;
    this.chunks.push({
      id: c.id,
      name: c.name,
      min: { x: Math.min(x0, x1), y: c.y0, z: Math.min(z0, z1) },
      max: { x: Math.max(x0, x1), y: c.y1, z: Math.max(z0, z1) },
    });
    return this;
  }

  /** Joins two chunks at a door, stair or opening. */
  portal(a: string, b: string, position: Vec3, kind: PortalDef['kind']): this {
    this.portals.push({ a, b, position, kind });
    return this;
  }

  box(min: [number, number, number], max: [number, number, number], material: MaterialId, f?: PrimFlags): this {
    const [ax, ay, az] = min;
    const [bx, by, bz] = max;
    this.prims.push({
      kind: 'box',
      min: { x: Math.min(ax, bx), y: Math.min(ay, by), z: Math.min(az, bz) },
      max: { x: Math.max(ax, bx), y: Math.max(ay, by), z: Math.max(az, bz) },
      material,
      ...flags(f),
    });
    return this;
  }

  ramp(
    min: [number, number, number],
    max: [number, number, number],
    rise: Dir,
    material: MaterialId,
    f?: PrimFlags & { thickness?: number },
  ): this {
    this.prims.push({
      kind: 'ramp',
      min: { x: Math.min(min[0], max[0]), y: Math.min(min[1], max[1]), z: Math.min(min[2], max[2]) },
      max: { x: Math.max(min[0], max[0]), y: Math.max(min[1], max[1]), z: Math.max(min[2], max[2]) },
      rise,
      material,
      ...flags(f),
      ...(f?.thickness !== undefined ? { thickness: f.thickness } : {}),
    });
    return this;
  }

  /**
   * A straight flight of stairs. Drawn as steps (no collision, no navmesh); physics and
   * navigation get one sloped slab through the step nosings, starting one tread before the
   * first riser so the bottom has no lip. The underside slopes too, so flights can be stacked
   * in a stairwell with full headroom.
   *
   * A flight with N risers has N-1 treads; the Nth riser lands on whatever the map puts at
   * `topEdge` (a landing or the floor above).
   */
  stairs(s: StairsSpec): StairsResult {
    const width = s.width ?? BUILDING.stairWidth;
    const rise = s.rise ?? BUILDING.stairRise;
    const run = s.run ?? BUILDING.stairRun;
    const material = s.material ?? 'stairs';
    const sign = s.dir[0] === '+' ? 1 : -1;
    const alongX = s.dir[1] === 'x';
    const start = alongX ? s.x : s.z;
    const cross0 = alongX ? s.z : s.x;
    const cross1 = cross0 + width;

    // Converts (along-axis range, cross-axis range, y range) into a box.
    const place = (a0: number, a1: number, y0: number, y1: number): [[number, number, number], [number, number, number]] =>
      alongX ? [[a0, y0, cross0], [a1, y1, cross1]] : [[cross0, y0, a0], [cross1, y1, a1]];

    for (let i = 0; i < s.risers - 1; i++) {
      const a0 = start + sign * i * run;
      const a1 = start + sign * (i + 1) * run;
      const top = s.y + (i + 1) * rise;
      const [mn, mx] = place(a0, a1, Math.max(s.y, top - STAIR_SLAB - rise), top);
      this.box(mn, mx, material, { collide: false, nav: false });
    }
    const topEdge = start + sign * (s.risers - 1) * run;
    const topY = s.y + s.risers * rise;
    const [mn, mx] = place(start - sign * run, topEdge, s.y, topY);
    this.ramp(mn, mx, s.dir, 'ramp', { visible: false, thickness: STAIR_SLAB });
    return { topEdge, topY };
  }

  /**
   * A 200 m baseplate. Only the `navHalfExtent` square around the origin feeds the navmesh:
   * navmesh build time grows with area, and NPCs have no reason to walk 100 m out.
   */
  ground(navHalfExtent: number): this {
    this.box([-100, -1, -100], [100, 0, 100], 'ground', { nav: false });
    const e = navHalfExtent;
    this.box([-e, -1, -e], [e, 0, e], 'ground', { visible: false, collide: false });
    return this;
  }

  point(name: string, x: number, y: number, z: number): this {
    this.points.push({ name, position: { x, y, z } });
    return this;
  }

  /** Where a small moment can happen: a kerb, a bus stop, a café door (see AnchorDef). */
  anchor(kind: string, x: number, y: number, z: number): this {
    this.anchors.push({ kind, position: { x, y, z } });
    return this;
  }

  /**
   * Declares a place: a named area with optional slots. `rect` is the floor plan, `y` the floor
   * height, `height` the clear height. The entry point (default: rect centre) also becomes a
   * map point, so connectivity tests cover every place.
   */
  place(p: { id: string; name: string; kind: string; rect: Rect; y: number; height?: number; entry?: Vec3; slots?: SlotDef[]; passage?: boolean; setting?: string; hidden?: { door?: string } }): PlaceDef {
    const [x0, z0, x1, z1] = p.rect;
    const entry = p.entry ?? { x: (x0 + x1) / 2, y: p.y, z: (z0 + z1) / 2 };
    const def: PlaceDef = {
      id: p.id,
      name: p.name,
      kind: p.kind,
      min: { x: Math.min(x0, x1), y: p.y, z: Math.min(z0, z1) },
      max: { x: Math.max(x0, x1), y: p.y + (p.height ?? BUILDING.wallHeight), z: Math.max(z0, z1) },
      entry,
      slots: p.slots ?? [],
      ...(p.passage ? { passage: true } : {}),
      ...(p.setting ? { setting: p.setting } : {}),
      ...(p.hidden ? { hidden: p.hidden } : {}),
    };
    this.places.push(def);
    this.points.push({ name: `place:${p.id}`, position: entry });
    return def;
  }

  /**
   * A floor slab covering `rect` except for `holes` (stairwells, atriums). The slab is split into
   * boxes column by column, so holes can be anywhere inside the rectangle.
   */
  slab(rect: Rect, holes: Rect[], top: number, thickness: number = BUILDING.slab, material: MaterialId = 'floor'): this {
    const [x0, z0, x1, z1] = rect;
    const norm = holes.map(([a, b, c, d]) => [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)] as Rect);
    const xs = [...new Set([x0, x1, ...norm.flatMap((h) => [h[0], h[2]])])].filter((x) => x >= x0 && x <= x1).sort((a, b) => a - b);
    for (let k = 0; k < xs.length - 1; k++) {
      const a = xs[k]!;
      const c = xs[k + 1]!;
      if (c - a < 1e-6) continue;
      const mid = (a + c) / 2;
      // Z ranges of holes covering this column, merged, subtracted from [z0, z1].
      const cuts = norm.filter((h) => h[0] <= mid && mid <= h[2]).map((h) => [h[1], h[3]] as [number, number]).sort((p, q) => p[0] - q[0]);
      let cursor = z0;
      for (const [h0, h1] of cuts) {
        if (h0 > cursor) this.box([a, top - thickness, cursor], [c, top, h0], material);
        cursor = Math.max(cursor, h1);
      }
      if (cursor < z1) this.box([a, top - thickness, cursor], [c, top, z1], material);
    }
    return this;
  }

  build(meta: Pick<MapDef, 'id' | 'name' | 'description' | 'spawn' | 'overview' | 'tour' | 'navCellSize' | 'scenario' | 'setting' | 'sun'>): MapDef {
    const streets = this.roads.length || this.navAreas.length ? { roads: this.roads, junctions: this.junctions, crossings: this.crossings, bays: this.bays, signals: this.signals, ...(this.stops.length ? { stops: this.stops } : {}), navAreas: this.navAreas } : {};
    const buildings = this.buildingDefs.length ? { buildings: this.buildingDefs } : {};
    return { ...meta, prims: this.prims, points: this.points, places: this.places, chunks: this.chunks, portals: this.portals, doors: this.doors, openings: this.openings, switches: this.switches, stairs: this.stairDefs, ...(this.anchors.length ? { anchors: this.anchors } : {}), ...streets, ...buildings };
  }
}

export interface StairCoreSpec {
  /** Optional id for the core (default `stairs-<n>`). */
  id?: string;
  /** Where both flights meet each floor (along x), and the low-z edge of the two lanes. */
  x: number;
  z: number;
  /** Direction the first flight climbs ('+x' or '-x'); the second flight climbs back. */
  dir: '+x' | '-x';
  floors: number;
  floorHeight?: number;
  laneWidth?: number;
  landingDepth?: number;
}

/**
 * A switchback stair core between `floors` storeys: on each storey a flight climbs half a floor
 * to a landing, and a second flight climbs back to the next storey above the first. Lane A is
 * z..z+w, lane B is z+w..z+2w. Returns the slab hole to leave on each upper floor.
 */
export function stairCore(b: MapBuilder, s: StairCoreSpec): { hole: Rect } {
  const H = s.floorHeight ?? BUILDING.floorHeight;
  const w = s.laneWidth ?? BUILDING.stairWidth;
  const landing = s.landingDepth ?? 2;
  const sign = s.dir === '+x' ? 1 : -1;
  const risers = Math.round(H / 2 / BUILDING.stairRise);
  const T = BUILDING.slab;
  let landingEnd = s.x;
  for (let f = 0; f < s.floors; f++) {
    const y = f * H;
    if (f < s.floors - 1) {
      const a = b.stairs({ x: s.x, y, z: s.z, dir: s.dir, risers, width: w });
      landingEnd = a.topEdge + sign * landing;
      b.box([a.topEdge, a.topY - T, s.z], [landingEnd, a.topY, s.z + 2 * w], 'floor');
      b.stairs({ x: a.topEdge, y: a.topY, z: s.z + w, dir: sign > 0 ? '-x' : '+x', risers, width: w });
      // Wall between the lanes, up to the underside of the next floor.
      b.box([s.x, y, s.z + w - 0.05], [a.topEdge, y + H - T, s.z + w + 0.05], 'wall');
    }
    if (f > 0) {
      // Guard rails around the opening: the outer side of lane B, the landing end, and on the
      // top floor the head of lane A (there's no flight going further up).
      b.box([s.x, y, s.z + 2 * w - 0.05], [landingEnd, y + 1, s.z + 2 * w + 0.05], 'rail');
      b.box([landingEnd - 0.05, y, s.z], [landingEnd + 0.05, y + 1, s.z + 2 * w], 'rail');
      b.box([s.x, y, s.z - 0.05], [landingEnd, y + 1, s.z + 0.05], 'rail');
      if (f === s.floors - 1) b.box([s.x - 0.05, y, s.z], [s.x + 0.05, y + 1, s.z + w], 'rail');
    }
  }
  b.stairway({ id: s.id, rect: [s.x, s.z, landingEnd, s.z + 2 * w], y0: 0, y1: (s.floors - 1) * H });
  return { hole: [s.x, s.z, landingEnd, s.z + 2 * w] };
}

export interface SeatingSpec {
  /** Seat (chair) positions run along `rows` (z) and `cols` (x); NPCs face `facing`. */
  x: number;
  z: number;
  y: number;
  cols: number;
  rows: number;
  colPitch: number;
  rowPitch: number;
  facing: '+x' | '-x';
  /** Desk in front of each seat (default true). */
  desks?: boolean;
}

/**
 * Rows of seats with a desk in front of each: classrooms, offices, lecture halls. Desks block
 * walking; chairs don't (seated NPCs sit on them), so the aisles stay walkable. Returns the
 * seat slots, numbered row by row.
 */
export function seating(b: MapBuilder, s: SeatingSpec): SlotDef[] {
  const slots: SlotDef[] = [];
  const dirX = s.facing === '+x' ? 1 : -1;
  const yaw = s.facing === '+x' ? -Math.PI / 2 : Math.PI / 2;
  for (let r = 0; r < s.rows; r++) {
    for (let c = 0; c < s.cols; c++) {
      const sx = s.x + c * s.colPitch * dirX;
      const sz = s.z + r * s.rowPitch;
      if (s.desks ?? true) {
        const d0 = sx + 0.35 * dirX;
        const d1 = sx + 0.95 * dirX;
        b.box([d0, s.y, sz - 0.32], [d1, s.y + 0.74, sz + 0.32], 'prop');
      }
      b.box([sx - 0.22, s.y, sz - 0.22], [sx + 0.22, s.y + 0.45, sz + 0.22], 'trim', { nav: false, collide: false });
      slots.push({ position: { x: sx, y: s.y, z: sz }, yaw, kind: 'seat' });
    }
  }
  return slots;
}

/**
 * A wall along the x or z axis with door openings. Doors are [centre, width] pairs measured
 * along the wall. Openings run from the floor to `doorHeight`, with a lintel above.
 */
export function wallWithDoors(
  b: MapBuilder,
  axis: 'x' | 'z',
  from: number,
  to: number,
  at: number,
  y0: number,
  height: number,
  /**
   * Openings as [centre, width], or [centre, width, door id, initial state?, swing?, 'slide'?]:
   * with an id, it's a door (see DoorDef).
   */
  doors: Array<[number, number] | [number, number, string] | [number, number, string, DoorState] | [number, number, string, DoorState, 1 | -1] | [number, number, string, DoorState, 1 | -1, 'slide']> = [],
  material: MaterialId = 'wall',
  thickness: number = BUILDING.wallThickness,
  doorHeight: number = BUILDING.doorHeight,
): void {
  const t = thickness / 2;
  const seg = (s0: number, s1: number, h0: number, h1: number) => {
    if (s1 - s0 < 1e-6 || h1 - h0 < 1e-6) return;
    if (axis === 'x') b.box([s0, h0, at - t], [s1, h1, at + t], material);
    else b.box([at - t, h0, s0], [at + t, h1, s1], material);
  };
  const sorted = [...doors].sort((p, q) => p[0] - q[0]);
  let cursor = from;
  for (const [centre, width, id, state, swing, slide] of sorted) {
    const d0 = centre - width / 2;
    const d1 = centre + width / 2;
    seg(cursor, d0, y0, y0 + height);
    seg(d0, d1, y0 + doorHeight, y0 + height); // lintel
    cursor = d1;
    b.opening({ position: axis === 'x' ? { x: centre, y: y0, z: at } : { x: at, y: y0, z: centre }, width, axis, depth: thickness, ...(id ? { door: id } : {}) });
    if (id) {
      b.door({
        id,
        position: axis === 'x' ? { x: centre, y: y0, z: at } : { x: at, y: y0, z: centre },
        width,
        axis,
        depth: thickness,
        height: doorHeight,
        state,
        swing,
        ...(slide ? { slide: true } : {}),
      });
    }
  }
  seg(cursor, to, y0, y0 + height);
}

export interface EntranceSpec {
  /** The hidden place's id; the door's is `${id}-door`. */
  id: string;
  name: string;
  /** The facade the entrance is in: an 'x' facade runs along x at z = `at`, a 'z' one along z at x = `at`. */
  axis: 'x' | 'z';
  at: number;
  /** Which way is in, across the facade: 1 towards +z for an 'x' facade (+x for a 'z' one). */
  inward: 1 | -1;
  /** Centre of the door along the facade. */
  centre: number;
  /** Floor height. */
  y: number;
  /** 'stairs': a door to the foot of the stairs, hinged; 'lift': a lift car behind sliding doors. */
  kind: 'stairs' | 'lift';
  /** Door width (default 1.2 for stairs, 1.1 for a lift). */
  width?: number;
  /** How far in it goes (default 2.6 for stairs, 1.8 for a lift). */
  depth?: number;
  /** Height of the building above, to fill over it (default: just its own ceiling). */
  top?: number;
  /** The setting of the place (see src/social/settings.ts). */
  setting?: string;
}

/**
 * A way into a building whose inside isn't built: a door in its facade (shut until someone goes
 * through), a small room behind it (the foot of the stairs, or a lift car), and the hidden place
 * people vanish into and appear from (PlaceDef.hidden). Returns the room's footprint, to leave
 * out of the building's mass, and the place.
 */
export function entrance(b: MapBuilder, s: EntranceSpec): { hole: Rect; place: PlaceDef } {
  const lift = s.kind === 'lift';
  const w = s.width ?? (lift ? 1.1 : 1.2);
  const depth = s.depth ?? (lift ? 1.8 : 2.6);
  const half = w / 2 + (lift ? 0.45 : 0.6);
  const t = BUILDING.wallThickness;
  const h = BUILDING.floorHeight;
  const y = s.y;
  const a0 = s.centre - half;
  const a1 = s.centre + half;
  const c0 = Math.min(s.at, s.at + s.inward * depth);
  const c1 = Math.max(s.at, s.at + s.inward * depth);
  const back = s.at + s.inward * depth;
  const door = `${s.id}-door`;
  // The facade with the door (opening inwards), the sides, the back, and a ceiling.
  wallWithDoors(b, s.axis, a0 - t / 2, a1 + t / 2, s.at, y, h, [[s.centre, w, door, 'closed', s.inward, ...(lift ? (['slide'] as const) : [])] as [number, number, string, DoorState, 1 | -1] | [number, number, string, DoorState, 1 | -1, 'slide']]);
  const other = s.axis === 'x' ? 'z' : 'x';
  wallWithDoors(b, other, c0, c1, a0, y, h);
  wallWithDoors(b, other, c0, c1, a1, y, h);
  wallWithDoors(b, s.axis, a0 - t / 2, a1 + t / 2, back, y, h);
  const top = Math.max(s.top ?? 0, y + h);
  const hole: Rect = s.axis === 'x' ? [a0 - t / 2, c0, a1 + t / 2, c1] : [c0, a0 - t / 2, c1, a1 + t / 2];
  b.box([hole[0], y + h - BUILDING.slab, hole[1]], [hole[2], top, hole[3]], 'wall');
  // The spot: the back of the room, clear of the door's swing (people leave from here, and
  // vanish here once the door has shut).
  const in0 = s.at + s.inward * (depth * 0.55);
  const in1 = back - s.inward * 0.35;
  const r0 = s.centre - (half - 0.35);
  const r1 = s.centre + (half - 0.35);
  const rect: Rect = s.axis === 'x' ? [r0, Math.min(in0, in1), r1, Math.max(in0, in1)] : [Math.min(in0, in1), r0, Math.max(in0, in1), r1];
  const place = b.place({ id: s.id, name: s.name, kind: lift ? 'lift' : 'stairs', rect, y, hidden: { door }, ...(s.setting ? { setting: s.setting } : {}) });
  return { hole, place };
}
