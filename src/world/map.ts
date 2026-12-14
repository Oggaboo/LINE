/**
 * Map format.
 *
 * Maps are written in code as a list of convex primitives. Each primitive says whether it is
 * drawn, whether it collides with the player, and whether it feeds the navmesh. Stairs are
 * the main reason those flags are separate: they are drawn as steps, but physics and
 * navigation see one smooth ramp.
 *
 * Maps also declare places (named areas such as rooms) with slots (seats and standing spots),
 * which the population layer uses to send NPCs somewhere and have them use it.
 */
import type { Vec3 } from '../core/math';
import type { BayDef, CrossingDef, JunctionDef, NavAreaDef, RoadDef, SignalDef, StopDef } from './streets';
import type { SunSettings } from '../time/sun';

export type MaterialId = 'ground' | 'floor' | 'wall' | 'trim' | 'stairs' | 'prop' | 'ramp' | 'rail' | 'road' | 'pavement' | 'marking' | 'foliage';

/** Which way a ramp's surface rises. */
export type Dir = '+x' | '-x' | '+z' | '-z';

interface PrimBase {
  material: MaterialId;
  /** Drawn by the renderer. */
  visible: boolean;
  /** Blocks the player (Rapier collider). */
  collide: boolean;
  /** Included in navmesh input geometry. */
  nav: boolean;
}

/** Axis-aligned box. */
export interface BoxPrim extends PrimBase {
  kind: 'box';
  min: Vec3;
  max: Vec3;
}

/**
 * Wedge filling the lower part of an axis-aligned bounding box: the top surface rises from
 * `min.y` on one side to `max.y` on the side `rise` points to.
 */
export interface RampPrim extends PrimBase {
  kind: 'ramp';
  min: Vec3;
  max: Vec3;
  rise: Dir;
  /**
   * If set, the ramp is a sloped slab this thick (measured vertically) instead of a solid
   * wedge, leaving headroom underneath. Stairwells need this: a flight stacked above another
   * would otherwise leave too little clearance.
   */
  thickness?: number;
}

export type Prim = BoxPrim | RampPrim;

/** A named location used by tests (connectivity) and by ambient NPCs as destinations. */
export interface MapPoint {
  name: string;
  position: Vec3;
}

/**
 * Where a small moment can happen (src/events/small-moments.ts): a kerb, a bus stop, a café
 * door. `kind` is the map's own word; moments name the kinds they need. Every map also has
 * 'door' anchors at its doors and 'kerb' anchors at both ends of its crossings, without listing them.
 */
export interface AnchorDef {
  kind: string;
  position: Vec3;
}

/** A spot in a place that one NPC at a time can use: a seat, or a place to stand. */
export interface SlotDef {
  /** Floor position the NPC stands on, or (for seats) the point under the seat. */
  position: Vec3;
  /** Direction the NPC faces while using the slot (same convention as body yaw). */
  yaw: number;
  kind: 'seat' | 'stand';
  /** Optional label, so schedules can ask for e.g. the "lectern" slot of a room. */
  tag?: string;
  /**
   * Makes the slot something people stop and use for a while: a water fountain, a noticeboard,
   * a vending machine. People wandering in the place sometimes go and use a free one, for a
   * time in this range (seconds). Such slots are never handed out as someone's seat or spot
   * (unless asked for by index or tag).
   */
  use?: [number, number];
}

/** A named area of the map: a room, a corridor, a yard. */
export interface PlaceDef {
  id: string;
  name: string;
  /** Free-form category, e.g. "room", "corridor", "outdoor". */
  kind: string;
  /** Axis-aligned bounds; `min.y` is the floor height. */
  min: Vec3;
  max: Vec3;
  /** A walkable point inside, used as a fallback destination and for connectivity tests. */
  entry: Vec3;
  slots: SlotDef[];
  /**
   * A place people pass through (a corridor, a lobby, a hall, a yard): anyone may step into it.
   * Other places are rooms: people keep out of them unless their route goes there (see the
   * space map in docs/engine/navigation.md).
   */
  passage?: boolean;
  /** The kind of place it is, for behaviour (see src/social/settings.ts); default the map's. */
  setting?: string;
  /**
   * Out of sight: the inside of a building that isn't built (its flats or offices upstairs), a
   * platform people leave on. Nobody there has a body. People arriving go to its spot (this
   * place's floor plan, just inside `door`: the foot of the stairs, a lift) and vanish once
   * nobody can see them go, or `door` has shut behind them; people leaving appear there and walk
   * out, never through an open door in view. Without a door, it's a way off the map (a pavement
   * going on round a corner): people come and go there only while the spot is out of view. See
   * "Out of sight" in docs/engine/population.md.
   */
  hidden?: { door?: string };
}

/**
 * A building and what it's used for, so a scenario can work out who lives or works in it (see
 * src/population/buildings.ts). Its inside needn't be built: `entrances` name the hidden places
 * (PlaceDef.hidden) people come and go by.
 */
export interface BuildingDef {
  id: string;
  name: string;
  /** What it's for: 'flats', 'offices', 'shops', or anything a scenario understands. */
  use: string;
  /** The ground floor's use, if different (shops under flats). */
  ground?: string;
  /** Footprint. */
  rect: [number, number, number, number];
  /** Storeys above ground, the ground floor included. */
  floors: number;
  /** Hidden places that are its ways in and out (the stairs, a lift). */
  entrances: string[];
  /** True if it has a lift (people leaving come down in twos and threes, not one by one). */
  lift?: boolean;
}

export type DoorState = 'open' | 'closed' | 'locked';

/**
 * A door: an opening in a wall that can be open, closed (people open it as they pass) or
 * locked (nobody routes through it). The navmesh marks every door's opening as its own area, so
 * a locked door is cut out of route planning without touching the floor around it.
 */
export interface DoorDef {
  id: string;
  /** Centre of the opening at floor level. */
  position: Vec3;
  /** Opening width, along the wall. */
  width: number;
  /** Axis the wall runs along: an 'x' wall has the opening spanning x. */
  axis: 'x' | 'z';
  /** Wall thickness at the opening. */
  depth: number;
  /** Opening height. */
  height: number;
  /** State when the map loads (default 'open'). */
  state?: DoorState;
  /**
   * Which way the leaf swings open, along the wall's normal: 1 towards +z for an 'x' wall (+x
   * for a 'z' wall), -1 the other way (default 1). Visual only: open doors don't obstruct anyone.
   */
  swing?: 1 | -1;
  /** A sliding door (a lift's): the leaf slides aside into the wall instead of swinging. */
  slide?: boolean;
  /**
   * A glass door: people see through it, shut or not. Otherwise its leaf hides what's behind it,
   * as far as the leaf covers the doorway (WorldObjects.blocksSight).
   */
  glass?: boolean;
}

/**
 * An opening in a wall: a doorway, with or without a door. Recorded by `wallWithDoors` for every
 * opening it leaves, so the engine knows where one space ends and the next begins (see the space
 * map in docs/engine/navigation.md).
 */
export interface OpeningDef {
  /** Centre of the opening at floor level. */
  position: Vec3;
  width: number;
  axis: 'x' | 'z';
  /** Wall thickness at the opening. */
  depth: number;
  /** The door in it, if any (DoorDef id). */
  door?: string;
}

/**
 * A stair core: flights and landings joining storeys, inside `rect` (plan) between heights `y0`
 * and `y1`. With more than one, people choose which to take by walking time and the queue (see
 * the route choice in docs/engine/navigation.md).
 */
export interface StairDef {
  id: string;
  rect: [number, number, number, number];
  y0: number;
  y1: number;
  /** People per second the core passes when it's busy (default ROUTE_PARAMS.stairFlow). */
  flow?: number;
}

/**
 * A light switch for a place: the place's lights are on or off. People with one of
 * `restoreRoles` in the place turn the lights back on when they find them off.
 */
export interface SwitchDef {
  id: string;
  /** The place whose lights it controls. */
  place: string;
  /** Where the switch is (on the wall), and the floor spot to stand on to use it. */
  position: Vec3;
  use: Vec3;
  /** Lights on when the map loads (default true). */
  on?: boolean;
  /** Roles that turn the lights back on if someone switches them off (default none). */
  restoreRoles?: string[];
}

/**
 * A chunk: a unit of streaming and relevance, such as a storey or an outdoor area. Chunks are
 * boxes, tested in order (so a building's storeys can sit inside a larger outdoor chunk listed
 * after them). NPCs in chunks near the player's (in portal hops) get physical bodies.
 */
export interface ChunkDef {
  id: string;
  name: string;
  min: Vec3;
  max: Vec3;
}

/** A connection between two chunks: a door, a stair, an opening. */
export interface PortalDef {
  a: string;
  b: string;
  position: Vec3;
  kind: 'door' | 'stairs' | 'opening';
}

export interface MapDef {
  id: string;
  name: string;
  description: string;
  spawn: { position: Vec3; yaw: number };
  /**
   * Navmesh voxel size in metres (default 0.15). Larger maps can use a coarser grid: build time
   * grows with the number of cells, and outdoor streets don't need 15 cm precision.
   */
  navCellSize?: number;
  /** Fixed camera for benchmarks, so results from different runs are comparable. */
  overview?: { position: Vec3; yaw: number; pitch: number };
  /**
   * A route for the tour benchmark (devtools/tour-bench.ts): points at ground level, walked,
   * driven and flown in turn, after a jump to `at` (s since midnight) on maps with a clock.
   */
  tour?: { at?: number; route: Vec3[] };
  prims: Prim[];
  points: MapPoint[];
  places: PlaceDef[];
  /** Where small moments can happen (see AnchorDef). */
  anchors?: AnchorDef[];
  /** Doors and light switches (world objects). */
  doors?: DoorDef[];
  /** Openings in walls, with or without doors (see OpeningDef). */
  openings?: OpeningDef[];
  switches?: SwitchDef[];
  /** Stair cores: where people choose between staircases (see StairDef). */
  stairs?: StairDef[];
  /** Chunks and the portals joining them (optional: without them the map is one chunk). */
  chunks?: ChunkDef[];
  portals?: PortalDef[];
  /** Streets (see src/world/streets.ts and docs/engine/streets.md). */
  roads?: RoadDef[];
  junctions?: JunctionDef[];
  crossings?: CrossingDef[];
  bays?: BayDef[];
  signals?: SignalDef[];
  /** Stops where vehicles stop on a road (bus stops). */
  stops?: StopDef[];
  /** Navigation areas with their own route cost (carriageways, crossings). */
  navAreas?: NavAreaDef[];
  /** Buildings and their uses (see BuildingDef). */
  buildings?: BuildingDef[];
  /** Scenario that populates this map (records, schedules), if any. See src/population. */
  scenario?: string;
  /** The setting of open ground and of places that name none (default 'street'; see src/social/settings.ts). */
  setting?: string;
  /** Where on Earth the map is, so the sun follows the clock (see src/time/sun.ts); without it, fixed daylight. */
  sun?: SunSettings;
}

/** Standard building dimensions used by the sample maps (metres). */
export const BUILDING = {
  floorHeight: 3.5,
  slab: 0.2,
  wallHeight: 3.3,
  wallThickness: 0.2,
  doorWidth: 1.2,
  doorHeight: 2.1,
  corridorWidth: 3,
  stairRise: 0.175,
  stairRun: 0.28,
  stairWidth: 2,
} as const;
