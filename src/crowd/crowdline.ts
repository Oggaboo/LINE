/**
 * CROWDLINE crowd core: data-oriented steering for thousands of NPCs.
 *
 * Detour still plans routes (rarely: once per destination). Everything that runs per NPC per
 * tick happens here, on flat typed arrays:
 *
 *  1. Path corners: follow Detour's string-pulled corners, with a time-budgeted request queue.
 *  2. Anticipatory avoidance: the time-to-collision power law of Karamouzas, Skinner & Guy
 *     (2014, Physical Review Letters 113, 238701), fitted to real pedestrian data. NPCs react to
 *     when they *will* collide, not just to how close others are, which produces lanes, smooth
 *     passing and realistic personal space.
 *  3. Walls: navmesh boundary edges push NPCs away and act as a hard limit.
 *  4. Contact: overlapping NPCs are separated directly, so dense crowds never interpenetrate.
 *  5. Simulation LOD: NPCs 40-100 m from the player recompute steering every 2nd tick; beyond
 *     100 m (a few pixels tall) they update entirely every 4th tick, with a 4x time step.
 *  6. Bumps: when two NPCs collide with real closing speed, both flinch, look at each other
 *     and hesitate. About 10% walk distracted (weaker anticipation), so bumps happen naturally.
 *  7. Glances: NPCs near the player and facing them look at them.
 *
 * Deterministic: the same inputs give the same output (fixed iteration order, no Math.random).
 */
import type { Vec3 } from '../core/math';
import { DynamicGrid } from '../core/spatial';
import { clearOfEdges, edgesNear, findFloor, rayToEdges, triHeight, type NavData } from '../nav/navdata';
import { spaceAt } from '../nav/spaces';
import type { CrowdBackend, CrowdStats } from './types';

/**
 * Writes up to `max` path corners (x, y, z each) into `out`; returns how many, 0 if there is no
 * route, or minus the count when the destination can't be reached and the corners lead as close
 * to it as possible.
 */
/**
 * Route planner: corners from `from` to `to` into `out` (x, y, z each), returning their count,
 * negated when the route stops short of `to` (unreachable). `agent` is the crowd agent the
 * route is for, when there is one (route choice can depend on who is asking).
 */
export type PathSource = (from: Vec3, to: Vec3, out: Float64Array, max: number, agent?: number) => number;

export const MAX_CORNERS = 24;
/** Spaces remembered per route (more: the route is treated as allowed everywhere). */
const MAX_ROUTE_SPACES = 12;

/** Tunables. Distances in metres, times in seconds. */
export const CROWD_PARAMS = {
  radius: 0.25,
  /** Velocity relaxation time towards the desired velocity (Karamouzas et al. use 0.5 s). */
  relaxTime: 0.45,
  /** Power-law avoidance: strength k, interaction horizon t0, exponent m = 2. */
  ttcK: 1.5,
  ttcT0: 3,
  /** Ignore predicted collisions further than this into the future. */
  ttcMax: 5,
  senseRadius: 4,
  maxNeighbours: 16,
  /**
   * Step space: someone walking at speed v needs `headwayMin` + `headwayPerSpeed` * v metres,
   * centre to centre, to the person ahead in their path. So with a gap d ahead they walk at most
   * (d - headwayMin) / headwayPerSpeed: crowds slow down smoothly with density and keep
   * shuffling forward in a jam, instead of walking at full speed until they touch and then
   * stopping dead. "Ahead in the path" means within `headwayLane` of the line of the desired
   * direction. The form is Seyfried et al.'s single-file relation (0.36 + 1.06 v); the constants
   * are calibrated so open crowds follow Weidmann's fundamental diagram
   * (bench/fundamental.bench.ts), since in two dimensions people stagger instead of queueing
   * nose to tail.
   */
  headwayMin: 0.36,
  headwayPerSpeed: 0.9,
  headwayLane: 0.25,
  /** The player's body radius, as NPCs avoid it (m). */
  playerRadius: 0.3,
  /** People in a jam keep pressing forward at least this slowly (m/s): they edge into gaps. */
  creep: 0.2,
  /** Counter-flow within this distance ahead (and to either side) switches to close following. */
  oncomingRange: 3,
  /** In counter-flow, close right up behind the person in front (1) or match their speed (0). */
  oncomingClose: 1,
  /**
   * Gap seeking: held up by someone ahead, people drift sideways to pass, towards the side
   * away from them (lateral acceleration per m/s of speed lost, m/s2 per m/s). Neighbours and
   * walls on that side push back as usual, so in a packed crowd nobody gets anywhere by it.
   */
  overtake: 3,
  /** ...but not with this many people within 1.2 m (a dense crowd: no weaving). */
  overtakeCrowd: 4,
  /**
   * Walking together (friend groups, see `setGroup`): people keep pace with the group mates
   * walking within `senseRadius` of them. Someone more than `groupGap` m ahead of the group's
   * middle slows down, someone behind catches up (to at most `groupCatchUp` times their pace),
   * `groupPace` per metre. With room (fewer than `overtakeCrowd` people within 1.2 m) they walk
   * abreast, drawn back alongside if more than `groupSpread` m to one side; in a crowd they follow
   * one another in file (Moussaïd et al. 2010, "The walking behaviour of pedestrian social groups").
   */
  groupGap: 0.3,
  groupPace: 1,
  groupCatchUp: 1.2,
  groupSpread: 1.2,
  /**
   * Passing side for head-on encounters: +1 keep right, -1 keep left, 0 none. People facing
   * someone coming the other way pick a side early and consistently, which forms lanes in
   * corridors, doorways and stairs. Without it, symmetric head-on pairs stall each other.
   */
  passSide: 1,
  /** Lateral push for the passing side, as a share of the avoidance force. */
  passBias: 2,
  /**
   * Lane keeping: walk this far to the passing side of each route leg (metres; 0 to turn off),
   * steering back towards that line with `laneGain` (per metre of error, as a share of speed).
   * Only as far as the floor beside the route stays level with it (see `edgeKeep`).
   */
  laneOffset: 0.6,
  laneGain: 1.2,
  /**
   * The edge of the floor they're walking on. Where a different surface starts beside the route
   * (the top or foot of a flight of stairs they aren't taking, a ramp), people keep off it as
   * they keep off a wall: they don't keep to their side, sidestep, find a way through or get
   * pushed by the crowd onto a staircase going somewhere else. Each NPC looks at the floor
   * beside its route leg, out to `edgeReach` metres either side, and keeps its centre at least
   * `edgeKeep` short of where the floor stops being level with the route, easing off within
   * `edgeZone` of that (a stair edge needs no shoulder room, unlike a wall). `edgeReach` 0
   * turns this off.
   */
  edgeKeep: 0.2,
  edgeZone: 0.15,
  /** Spaces the route doesn't use are hard limits too (1), or kept off softly (0). */
  spaceHard: 1,
  /** Spaces the route doesn't use count as edges in steering (1), or only the self-check walks people out of them (0). */
  spaceEdges: 1,
  /** ...but not as hard limits for someone held up this long (s): they may use the mouth of one to get unstuck. */
  spaceStuck: 2,
  edgeReach: 1.5,
  /**
   * Finding a way through (Moussaïd, Helbing and Theraulaz 2011): someone who is stuck (held
   * below half their pace for `wayAfter` seconds) looks across their field of view and heads
   * where they can get furthest towards where they are going. For each direction they work out how far they could walk before
   * running into someone (everyone keeps moving as they are) or a wall, and pick the direction
   * that leaves them nearest their next waypoint after that walk, provided they can still see
   * it from there. Free ahead, that's straight on; behind someone slow, it's round them; in a
   * jam, it's whichever gap leads on. `wayHorizon`: how far ahead they look (m). `wayFov`: the
   * half-angle they choose from (rad; 0 turns this off); `wayFovCrowd`: the same in a packed
   * crowd (`overtakeCrowd` people within 1.2 m), where nobody can turn far.
   *
   * Off by default: on the stair landings of a busy building it made jams worse, not better
   * (see the engine manual). Turn it on with `wayFov: 1.3`.
   */
  wayHorizon: 4,
  wayFov: 0,
  /**
   * ...but on, with this half-angle, for someone held up behind the player standing still. The
   * player can stand anywhere, and routes don't know where: beside a pillar, the route's corner
   * can be inside the player's body, and steering straight at it from behind them is a trap.
   * (Not for NPCs standing about: they stand where standing is allowed, the reaction system gets
   * people past them, and turning this on behind them too left someone stuck for good in a
   * blocked stairwell.) 0 turns this off.
   */
  wayFovStill: 1.3,
  wayFovCrowd: 0.4,
  wayAfter: 1,
  /** How often each person looks again (s), and how long they take to turn to a new heading (s). */
  wayEvery: 0.1,
  wayTurn: 0.3,
  /**
   * Brace: the most an NPC can be carried backwards against where it wants to go (m/s; 0 off).
   * Real people hold their ground in a counter-flow and give way sideways.
   */
  brace: 0.1,
  /** Sideways slide when touching someone coming the other way, as a share of closing speed. */
  contactSidestep: 0.5,
  maxAccel: 8,
  /** Speed may exceed the preferred speed by this factor when pushed. */
  overspeed: 1.6,
  wallZone: 0.35,
  wallK: 6,
  /** Corner reached when within this distance (intermediate / final). */
  cornerRadius: 0.9,
  /** A corner counts as reached once within cornerRadius and at most this far short of it along its leg. */
  cornerShort: 0.25,
  /**
   * Lost corner, sooner: someone pressing into a wall they want to go through (swung wide past a
   * doorway's far jamb on a sharp turn, say) looks for the way after this long held up (s),
   * instead of the 1.5 s it takes when only held up by people.
   */
  wallLost: 0.4,
  /**
   * Route corners lie on the navmesh edge (already one body radius from the wall). Each turning
   * corner is moved this far away from the obstacle it turns around, so NPCs round door jambs
   * and furniture with the same clearance they keep from walls instead of stalling against them.
   */
  cornerOffset: 0.3,
  /**
   * Corner gates: a turning corner is a gate across the free floor at the turn, from the corner
   * outward (away from what it turns around) up to this far (m) or the wall. People aim at the
   * gate where they are across the way and may cross it anywhere, so a crowd takes a turn
   * several abreast instead of every one of them heading for the same point. 0: off. (Wider
   * gates spread a turn further but cost two-way flow: lanes cross at the turn. 1 m: 0.95
   * p/(m s) two-way in bench/flow.bench.ts, 2.5 m: 0.86; see docs/engine/crowd.md.)
   */
  gateMax: 1,
  /** Gates stop this far (m) short of the wall they reach (beyond the navmesh's own margin). */
  gateMargin: 0.2,
  arriveRadius: 0.4,
  /**
   * Someone whose destination can't be reached (the route stops short, say at a locked door)
   * stops this close to the end of it, or wherever they stall on the way: a crowd waiting at a
   * locked door gathers loosely instead of all pushing for the same spot.
   */
  blockedRadius: 2.5,
  slowdownRadius: 1.2,
  floorStep: 0.7,
  /**
   * Route planning budget per tick, in cost units (one route costs 1 + straight-line metres/50,
   * a stand-in for search effort). Deterministic on purpose: a wall-clock budget would make the
   * number of routes planned per tick depend on CPU speed, and runs with the same seed would
   * diverge. About 100 units is ~2.5 ms on a desktop core. The budget grows with the backlog.
   */
  pathUnits: 100,
  pathUnitsMax: 240,
  /** Closing speed (m/s) above which a contact counts as a bump. */
  bumpSpeed: 0.3,
  bumpHesitate: 0.8,
  bumpLook: 1.6,
  /** Share of NPCs walking distracted, and how much of the normal anticipation they keep. */
  distractedShare: 0.1,
  distractedAttention: 0.3,
  glanceRadius: 5,
  maxPathsPerTick: 256,
  stuckCheckSeconds: 1.5,
  /**
   * After a replan that didn't help (still no progress), squeeze: for this long the soft wall
   * comfort push drops to `squeezeWall` of normal, so the NPC can slip along a wall or jamb past
   * a blockage. The hard wall limit still applies.
   */
  squeezeSeconds: 3,
  squeezeWall: 0.15,
  /**
   * Squeezing past someone on purpose (see squeezePast): shoulders turned, so the body is this
   * much narrower to others (m, radius), and the soft wall push is `squeezeWall` of normal.
   */
  narrowRadius: 0.17,
  /**
   * Pushing through a jam (see "Pushing through" in docs/engine/crowd.md). Held up this long
   * (s, at middling assertiveness: the bold and impatient sooner, the patient later; see
   * setAssertive) in a packed spot with nobody going their way just ahead, people turn their
   * shoulders and push in: narrow (narrowRadius), and giving way less to people crossing or
   * coming towards them. Whoever is right behind someone pushing through, and moving, follows in
   * their wake. 0: off.
   */
  pushAfter: 4,
  /** How long one push lasts (s); another starts if they're still held up. */
  pushSeconds: 3,
  /** While pushing, how much they give way to people crossing or coming towards them (of normal). */
  pushYield: 0.35,
  /** Packed: at least this many people within arm's reach (1.2 m). */
  pushCrowd: 3,
  /** Nobody going their way within this far ahead (m): they're at the head of the jam. */
  pushFront: 1,
  /**
   * Cars (see setMovers): someone about to step off the kerb into a carriageway waits for a gap
   * of at least this long before the next car reaches their line (s; accepted gaps at crossings
   * are about 4 s). Cars crawling slower than `kerbCrawl` (m/s) don't count unless right there.
   */
  kerbGap: 4,
  kerbCrawl: 2,
  /**
   * The gap is counted lane by lane: a vehicle further across the road must be that much further
   * off, by the time it takes to walk to its path at `gapWalk` m/s (most people judge a gap in the
   * far lane by when they'll get there, not by when they step off).
   */
  gapWalk: 1.3,
  /**
   * Where people have priority (a zebra, or a crossing whose lights say walk), they step out
   * unless a vehicle couldn't stop for them braking at this rate (m/s²) after `yieldReact`
   * seconds, plus a metre: drivers give way, but nobody steps in front of one that can't.
   */
  yieldBrake: 3,
  yieldReact: 0.7,
  cellSize: 2,
};

/** Floats per vehicle in setMovers: x, y, z, heading x, heading z, half length, half width, vx, vz. */
export const MOVER_FLOATS = 9;
/** Cell size of the carriageway map (m). */
const ROAD_CELL = 0.5;
/** Cell size of the vehicle lookup (m). */
const MOVER_CELL = 8;
/** Road cells from the kerb at which someone is out in the road, not at the kerb (2: 0.5 m past its line). */
const KERB_EDGE = 2;
const moverKey = (c: number, r: number) => (c + 4096) * 8192 + (r + 4096);

const enum State {
  Idle = 0,
  WaitingForPath = 1,
  Moving = 2,
}

// Neighbour cells in rings (centre, 8 around it, 16 around those), so the closest cells are
// scanned first and the neighbour cap keeps the nearest NPCs.
/** Numbers a person in the packed neighbour data (`nb`): x, y, z, vx, vz, wantX, wantZ, flags. */
const NB = 8;
/** Floats per NPC in the corner gate (see `gate`). */
const GATE = 8;
const RING_OFFSETS: Array<[number, number]> = (() => {
  const cells: Array<[number, number]> = [];
  for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) cells.push([dx, dz]);
  return cells.sort((a, b) => Math.max(Math.abs(a[0]), Math.abs(a[1])) - Math.max(Math.abs(b[0]), Math.abs(b[1])));
})();

/**
 * Moves each intermediate corner of a route (xyz triples) away from the inside of its turn by
 * up to `amount`, limited to a third of the shorter adjacent leg so short legs (stair landings)
 * keep their shape (the first leg, from the NPC itself, doesn't limit it). Start and end points
 * are left alone.
 */
export function offsetCorners(c: Float64Array | Float32Array, n: number, amount: number, tmp: Float64Array): void {
  if (n < 3 || amount <= 0) return;
  for (let k = 1; k < n - 1; k++) {
    const o = k * 3;
    let ax = c[o]! - c[o - 3]!;
    let az = c[o + 2]! - c[o - 1]!;
    let bx = c[o + 3]! - c[o]!;
    let bz = c[o + 5]! - c[o + 2]!;
    const la = Math.hypot(ax, az);
    const lb = Math.hypot(bx, bz);
    tmp[k * 2] = tmp[k * 2 + 1] = 0;
    if (la < 1e-4 || lb < 1e-4) continue;
    ax /= la;
    az /= la;
    bx /= lb;
    bz /= lb;
    let ox = ax - bx;
    let oz = az - bz;
    const lo = Math.hypot(ox, oz);
    if (lo < 0.1) continue; // nearly straight: nothing to round
    // The first leg starts at the NPC itself, so its length says nothing about the room to turn.
    const m = Math.min(amount, k === 1 ? amount : la / 3, lb / 3) / lo;
    ox *= m;
    oz *= m;
    tmp[k * 2] = ox;
    tmp[k * 2 + 1] = oz;
  }
  for (let k = 1; k < n - 1; k++) {
    c[k * 3] = c[k * 3]! + tmp[k * 2]!;
    c[k * 3 + 2] = c[k * 3 + 2]! + tmp[k * 2 + 1]!;
  }
}

export class CrowdLine implements CrowdBackend {
  readonly kind = 'crowdline' as const;
  readonly maxCount = 100000;
  count = 0;
  private cap: number;
  // Agent state, structure-of-arrays.
  px!: Float64Array;
  py!: Float64Array;
  pz!: Float64Array;
  vx!: Float64Array;
  vz!: Float64Array;
  private ax!: Float64Array;
  private az!: Float64Array;
  private cx!: Float64Array;
  private cz!: Float64Array;
  /** Contact correction from people going the other way (kept apart from cx/cz for bracing). */
  private ox!: Float64Array;
  private oz!: Float64Array;
  /** Desired direction (unit) from the last steering pass. */
  private wantX!: Float64Array;
  private wantZ!: Float64Array;
  /** Contact velocity corrections. */
  private ux!: Float64Array;
  private uz!: Float64Array;
  private speed!: Float64Array;
  private tri!: Int32Array;
  private gx!: Float64Array;
  private gy!: Float64Array;
  private gz!: Float64Array;
  private state!: Uint8Array;
  /** Route corners, MAX_CORNERS x (x, y, z) per agent. Float32: plenty for metres, half the memory. */
  private path!: Float32Array;
  private pathLen!: Uint8Array;
  private pathIdx!: Uint8Array;
  private truncated!: Uint8Array;
  private stride!: Uint8Array;
  private best!: Float64Array;
  private stuckT!: Float64Array;
  private stuckN!: Uint8Array;
  /** The last route request couldn't reach its destination. */
  private unreachable!: Uint8Array;
  /** Temporary walls (locked doors), 8 floats each. */
  private blockers: Float64Array = new Float64Array(0);
  /** Vehicles (MOVER_FLOATS each) and how many. */
  private movers: Float32Array = new Float32Array(0);
  private moverCount = 0;
  /** Vehicles by MOVER_CELL cell (key: see moverKey), rebuilt by setMovers. */
  private readonly moverCells = new Map<number, number[]>();
  private readonly moverLists: number[][] = [];
  /** Carriageways on a grid of ROAD_CELL cells: the surface height, NaN where there's none. */
  private roadY = new Float32Array(0);
  /** For each road cell, how many cells it is from the nearest that isn't road (0 off the road). */
  private roadDepth = new Uint8Array(0);
  private roadX0 = 0;
  private roadZ0 = 0;
  private roadCols = 0;
  private roadRows = 0;
  /** Crossings with lights on the same grid: which one (index into walk), -1 none. */
  private roadLight = new Int16Array(0);
  private lightRects: Float32Array = new Float32Array(0);
  /** Per crossing with lights: whether people may walk now. */
  private walk: ArrayLike<number> = [];
  /** Crossings where people have priority (zebras) on the same grid: 1 on one. */
  private roadZebra = new Uint8Array(0);
  private zebraRects: Float32Array = new Float32Array(0);
  /** Per person: going on red (see setCrossOnRed): the gap they accept (s), 0 if they wait for the lights. */
  private redGap!: Float32Array;
  /** Per person: what holds them at the kerb this tick: a crossing with lights (its index), -2 a vehicle, -1 nothing. */
  private heldBy!: Int16Array;
  /** Per person: stepped off on red onto this crossing already (its index), -1 not. */
  private redOn!: Int16Array;
  /** People who stepped off on red since the last takeRedSteps: agent, crossing, the gap they took (s). */
  private redSteps: Array<{ agent: number; crossing: number; gap: number }> = [];
  /** Scratch: the shortest time (s) before a vehicle reaches the line someone is stepping over (kerbWait). */
  private gapSeen = Infinity;
  /** Consecutive stall-replans without progress, and the squeeze timer they trigger. */
  private stalls!: Uint8Array;
  /** Waiting at the kerb this tick (see kerbWait): the kerb holds them like a wall. */
  private kerbHeld!: Uint8Array;
  /** Scratch: walls crossed this tick (offsets) and how far behind each (see the hard wall limit). */
  private readonly hitO = new Int32Array(16);
  private readonly hitD = new Float64Array(16);
  /** The furthest corner of the route aimed at since it was planned (progress is measured to it). */
  private farK!: Uint8Array;
  /** The way along a standing car's side someone chose to go round it (unit x, z; 0, 0 if not). */
  private roundX!: Float32Array;
  private roundZ!: Float32Array;
  private squeeze!: Float32Array;
  private queued!: Uint8Array;
  /** Bump intensity 0..1 (decays), for the flinch animation. */
  private bump!: Float64Array;
  /** World yaw the head should turn towards, or NaN. */
  private lookYaw!: Float64Array;
  private lookT!: Float64Array;
  private hesitate!: Float64Array;
  /** Anticipation strength: 1 normally, lower for distracted walkers. */
  private attn!: Float64Array;
  /** Pinned to a slot (seat or standing spot): not steered, ignored by others' steering. */
  private pinned!: Uint8Array;
  /** Pinned standing (not seated): still an obstacle others steer round and can't push. */
  private solid!: Uint8Array;
  /** People within 1.2 m of each NPC last tick: in a packed crowd, contact is expected. */
  private crowded!: Uint8Array;
  /** Friend group of each NPC (see setGroup), or -1. */
  private group!: Int32Array;
  /** Finding a way through: heading offset from the route (rad), and time to the next look. */
  private wayOff!: Float32Array;
  private wayT!: Float32Array;
  /** How long this NPC has been held below half its pace (s). */
  private heldT!: Float32Array;
  /** Squeezing past on purpose: seconds left, and which way the shoulders turn (+1 / -1). */
  private narrowT!: Float32Array;
  private narrowSide!: Int8Array;
  /** Pushing through a jam: seconds left (see pushAfter). */
  private pushT!: Float32Array;
  /** How readily each NPC pushes through a jam, 0..1 (see setAssertive). */
  private assertive!: Float32Array;
  /** NPCs who started pushing through since the last takePushStarts. */
  private pushStarts: number[] = [];
  /** Hurrying (see hurry): seconds left, and the factor on their pace. */
  private hurryT!: Float32Array;
  private hurryK!: Float32Array;
  /** The person nearest ahead in this NPC's way (-1: nobody, -2: the player), and how far. */
  private frontOf!: Int32Array;
  private frontD!: Float32Array;
  /**
   * The edge of the floor: how far right and left of the route leg (in the leg's frame) the
   * floor stays level with the route (m; Infinity: no edge in reach), and time to the next look.
   */
  private edgeR!: Float32Array;
  private edgeL!: Float32Array;
  /**
   * Which of those edges are a change of level (bit 1 right, bit 2 left): only those are hard
   * limits. A space the route doesn't use is kept off softly: a crowd can press someone into a
   * doorway for a moment, and they step back out (see the self-check).
   */
  private edgeHard!: Uint8Array;
  /**
   * The gate of each NPC's current corner (see gateMax), GATE floats: outward unit (x, z),
   * width, the gate's normal towards the next leg (x, z), the incoming leg's outward normal
   * (x, z) and how much of the outward direction is across the incoming leg. `gateK`: the corner
   * it was worked out for (255: none yet).
   */
  private gate!: Float32Array;
  private gateK!: Uint8Array;
  /** A corner stepped back to (lost corner, see the corner loop; 255: none): passed only once reached. */
  private backK!: Uint8Array;
  /** The corner last lost (255: none): lost again, plan again instead of stepping back. */
  private lostK!: Uint8Array;
  /** Pressing into a wall they want to go through (1: look for the way; 2: looked; 0: not). */
  private intoWall!: Uint8Array;
  /** Seconds until the current gate is looked at again (people standing across it come and go). */
  private gateT!: Float32Array;
  private edgeT!: Float32Array;
  /** findWay's view of the edges for the NPC being steered: frame and limits. */
  private legE = 0;
  private legRX = 0;
  private legRZ = 0;
  private limR = Infinity;
  private limL = Infinity;
  /**
   * surfaceEdge: heights of the flights the route comes off (1) and takes next (2), which aren't
   * edges; empty ranges when the legs either side are level.
   */
  /** surfaceEdge: whether a change of level counts as an edge on this leg. */
  private edgeLevel = true;
  /** surfaceEdge: whether the edge it last found was a change of level (not a space). */
  private edgeWasLevel = false;
  private edgeLo1 = Infinity;
  private edgeHi1 = -Infinity;
  private edgeLo2 = Infinity;
  private edgeHi2 = -Infinity;
  private readonly nbr = new Int32Array(32);
  /**
   * Neighbour data packed in grid order, NB (8) numbers a person: the neighbour loop
   * reads the people in a cell from one stretch of memory instead of a dozen arrays indexed
   * all over the place, which at tens of thousands of people is most of its cost (cache misses).
   * `nbAt[i]` is where person i is in it, so what pass 1 updates (wanted direction) stays current.
   */
  private nb = new Float64Array(0);
  private nbAt = new Int32Array(0);
  private readonly edgeBuf = new Int32Array(96);
  private edgeStamp: Uint32Array;
  private edgeMark = 0;
  /** Floor-grid cells with sloped floor or a boundary between spaces: only there can an edge be near. */
  private featureCells: Uint8Array;
  /** Per space: 1 if only people whose route uses it go in (rooms, doorways, staircases). */
  private exclusive: Uint8Array;
  /** The spaces each NPC's route passes through (see `routeSpaces`), and how many (255: any). */
  private routeSp!: Int16Array;
  private routeN!: Uint8Array;
  /** How long each NPC has been in a space its route doesn't use (s). */
  private offT!: Float32Array;
  /** findWay's three best headings: scores [0..2], angles [3..5], end points [6..11]. */
  private readonly wayTop = new Float64Array(12);
  /** The player, as others see them: velocity from the last step. */
  private playerPrevX = NaN;
  private playerPrevZ = NaN;
  private playerVX = 0;
  private playerVZ = 0;
  /** In the world (1) or out of it, without a body (0). */
  private active!: Uint8Array;
  private pinX!: Float64Array;
  private pinY!: Float64Array;
  private pinZ!: Float64Array;
  /** Body pose: 0 standing, 1 seated. Eases towards the target pose. */
  private pose!: Float32Array;
  /** 0 = stand (stay pinned), 1 = sit (stay pinned), 2 = stand up, then release. */
  private poseTarget!: Uint8Array;
  /** Yaw to face while pinned, or NaN to face the direction of travel. */
  private facing!: Float32Array;
  /** Route requests: NPCs near the player are served first, so nobody visible waits. */
  private queueNear: number[] = [];
  private queueFar: number[] = [];
  private nearHead = 0;
  private farHead = 0;
  private grid: DynamicGrid;
  private readonly tmp = new Float64Array(1);
  /** NPCs glance at the player on their own (see setGlances). */
  private glancePlayer = true;
  /** What else hides the player from a glance (setSightBlock). */
  private sightBlock: ((ax: number, ay: number, az: number, bx: number, bz: number) => boolean) | null = null;
  private readonly cornerTmp = new Float64Array(MAX_CORNERS * 3 + 3);
  private readonly offsetTmp = new Float64Array(MAX_CORNERS * 2 + 2);
  private readonly p = CROWD_PARAMS;

  constructor(
    private readonly nav: NavData,
    private readonly paths: PathSource,
    capacity = 256,
  ) {
    this.cap = 0;
    this.edgeStamp = new Uint32Array(nav.wallCount);
    // Floor-grid cells with any sloped floor (stairs, ramps) or where spaces meet: only near
    // these can there be an edge of the floor, so everywhere else nobody needs to look.
    const g = nav.triGrid;
    this.featureCells = new Uint8Array(g.cols * g.rows);
    if (nav.spaces) this.featureCells.set(nav.spaces.boundaryCell);
    this.exclusive = new Uint8Array(nav.spaces?.spaces.length ?? 0);
    nav.spaces?.spaces.forEach((sp, k) => (this.exclusive[k] = sp.exclusive ? 1 : 0));
    for (let c = 0; c < g.cols * g.rows; c++) {
      for (let q = g.cellStart[c]!; q < g.cellStart[c + 1]!; q++) {
        const o = g.items[q]! * 9;
        const t = nav.tris;
        const ux = t[o + 3]! - t[o]!, uy = t[o + 4]! - t[o + 1]!, uz = t[o + 5]! - t[o + 2]!;
        const vx = t[o + 6]! - t[o]!, vy = t[o + 7]! - t[o + 1]!, vz = t[o + 8]! - t[o + 2]!;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-9 && Math.abs(ny) / len < 0.995) {
          this.featureCells[c] = 1;
          break;
        }
      }
    }
    this.grow(Math.max(16, capacity));
    this.grid = new DynamicGrid(nav.bounds, this.p.cellSize, this.cap);
  }

  private grow(cap: number): void {
    const f64 = (old: Float64Array | undefined, k = 1) => {
      const a = new Float64Array(cap * k);
      if (old) a.set(old.subarray(0, Math.min(old.length, a.length)));
      return a;
    };
    const u8 = (old: Uint8Array | undefined) => {
      const a = new Uint8Array(cap);
      if (old) a.set(old.subarray(0, Math.min(old.length, a.length)));
      return a;
    };
    const f32 = (old: Float32Array | undefined) => {
      const a = new Float32Array(cap);
      if (old) a.set(old.subarray(0, Math.min(old.length, a.length)));
      return a;
    };
    this.px = f64(this.px);
    this.py = f64(this.py);
    this.pz = f64(this.pz);
    this.vx = f64(this.vx);
    this.vz = f64(this.vz);
    this.ax = f64(this.ax);
    this.az = f64(this.az);
    this.cx = f64(this.cx);
    this.cz = f64(this.cz);
    this.ux = f64(this.ux);
    this.wantX = f64(this.wantX);
    this.ox = f64(this.ox);
    this.oz = f64(this.oz);
    this.wantZ = f64(this.wantZ);
    this.uz = f64(this.uz);
    this.speed = f64(this.speed);
    const tri = new Int32Array(cap).fill(-1);
    if (this.tri) tri.set(this.tri.subarray(0, Math.min(this.tri.length, cap)));
    this.tri = tri;
    this.gx = f64(this.gx);
    this.gy = f64(this.gy);
    this.gz = f64(this.gz);
    this.state = u8(this.state);
    const path = new Float32Array(cap * MAX_CORNERS * 3);
    if (this.path) path.set(this.path.subarray(0, Math.min(this.path.length, path.length)));
    this.path = path;
    this.pathLen = u8(this.pathLen);
    this.pathIdx = u8(this.pathIdx);
    this.truncated = u8(this.truncated);
    const stride = new Uint8Array(cap).fill(1);
    if (this.stride) stride.set(this.stride.subarray(0, Math.min(this.stride.length, cap)));
    this.stride = stride;
    this.best = f64(this.best);
    this.stuckT = f64(this.stuckT);
    this.stuckN = u8(this.stuckN);
    this.farK = u8(this.farK);
    this.unreachable = u8(this.unreachable);
    this.active = u8(this.active);
    this.stalls = u8(this.stalls);
    this.kerbHeld = u8(this.kerbHeld);
    this.redGap = f32(this.redGap);
    const i16 = (a: Int16Array | undefined) => {
      const b = new Int16Array(cap).fill(-1);
      if (a) b.set(a.subarray(0, Math.min(a.length, cap)));
      return b;
    };
    this.heldBy = i16(this.heldBy);
    this.redOn = i16(this.redOn);
    this.roundX = f32(this.roundX);
    this.roundZ = f32(this.roundZ);
    const sq = new Float32Array(cap);
    if (this.squeeze) sq.set(this.squeeze.subarray(0, Math.min(this.squeeze.length, cap)));
    this.squeeze = sq;
    this.queued = u8(this.queued);
    this.bump = f64(this.bump);
    const lookYaw = new Float64Array(cap).fill(NaN);
    if (this.lookYaw) lookYaw.set(this.lookYaw.subarray(0, Math.min(this.lookYaw.length, cap)));
    this.lookYaw = lookYaw;
    this.lookT = f64(this.lookT);
    this.hesitate = f64(this.hesitate);
    this.attn = f64(this.attn);
    this.pinned = u8(this.pinned);
    this.solid = u8(this.solid);
    this.crowded = u8(this.crowded);
    const grp = new Int32Array(cap).fill(-1);
    if (this.group) grp.set(this.group.subarray(0, Math.min(this.group.length, cap)));
    this.group = grp;
    this.wayOff = f32(this.wayOff);
    this.wayT = f32(this.wayT);
    this.heldT = f32(this.heldT);
    this.narrowT = f32(this.narrowT);
    this.pushT = f32(this.pushT);
    this.hurryT = f32(this.hurryT);
    this.hurryK = f32(this.hurryK);
    this.assertive = f32(this.assertive);
    const ns = new Int8Array(cap).fill(1);
    if (this.narrowSide) ns.set(this.narrowSide.subarray(0, Math.min(this.narrowSide.length, cap)));
    this.narrowSide = ns;
    const fo = new Int32Array(cap).fill(-1);
    if (this.frontOf) fo.set(this.frontOf.subarray(0, Math.min(this.frontOf.length, cap)));
    this.frontOf = fo;
    this.frontD = f32(this.frontD);
    this.edgeR = f32(this.edgeR);
    this.edgeL = f32(this.edgeL);
    this.edgeT = f32(this.edgeT);
    this.edgeHard = u8(this.edgeHard);
    const gate = new Float32Array(cap * GATE);
    if (this.gate) gate.set(this.gate.subarray(0, Math.min(this.gate.length, gate.length)));
    this.gate = gate;
    const gk = new Uint8Array(cap).fill(255);
    if (this.gateK) gk.set(this.gateK.subarray(0, Math.min(this.gateK.length, cap)));
    this.gateK = gk;
    const bk = new Uint8Array(cap).fill(255);
    if (this.backK) bk.set(this.backK.subarray(0, Math.min(this.backK.length, cap)));
    this.backK = bk;
    const lk = new Uint8Array(cap).fill(255);
    if (this.lostK) lk.set(this.lostK.subarray(0, Math.min(this.lostK.length, cap)));
    this.lostK = lk;
    const iw = new Uint8Array(cap);
    if (this.intoWall) iw.set(this.intoWall.subarray(0, Math.min(this.intoWall.length, cap)));
    this.intoWall = iw;
    this.gateT = f32(this.gateT);
    this.offT = f32(this.offT);
    this.routeN = u8(this.routeN);
    const rsp = new Int16Array(cap * MAX_ROUTE_SPACES);
    if (this.routeSp) rsp.set(this.routeSp.subarray(0, Math.min(this.routeSp.length, rsp.length)));
    this.routeSp = rsp;
    this.pinX = f64(this.pinX);
    this.pinY = f64(this.pinY);
    this.pinZ = f64(this.pinZ);
    const pose = new Float32Array(cap);
    if (this.pose) pose.set(this.pose.subarray(0, Math.min(this.pose.length, cap)));
    this.pose = pose;
    this.poseTarget = u8(this.poseTarget);
    const facing = new Float32Array(cap).fill(NaN);
    if (this.facing) facing.set(this.facing.subarray(0, Math.min(this.facing.length, cap)));
    this.facing = facing;
    this.cap = cap;
  }

  /**
   * Makes room for `n` agents in one allocation. Growing by doubling as agents arrive would,
   * at 64,001 agents, briefly hold arrays for 64,000 and 128,000 (hundreds of MB on a phone).
   */
  reserve(n: number): void {
    if (n <= this.cap) return;
    this.grow(n);
    this.grid.ensureCapacity(this.cap);
  }

  add(p: Vec3, speed: number): void {
    if (this.count === this.cap) {
      this.grow(Math.ceil(this.cap * 1.25) + 16);
      this.grid.ensureCapacity(this.cap);
    }
    const i = this.count++;
    this.active[i] = 1;
    this.activeCount++;
    this.px[i] = p.x;
    this.py[i] = p.y;
    this.pz[i] = p.z;
    this.vx[i] = this.vz[i] = this.ax[i] = this.az[i] = this.cx[i] = this.cz[i] = this.ux[i] = this.uz[i] = 0;
    this.speed[i] = speed;
    this.tri[i] = findFloor(this.nav, p.x, p.z, p.y, 1, this.tmp);
    if (this.tri[i]! >= 0) this.py[i] = this.tmp[0]!;
    this.state[i] = State.Idle;
    this.pathLen[i] = this.pathIdx[i] = this.truncated[i] = this.stuckN[i] = this.queued[i] = this.stalls[i] = 0;
    this.squeeze[i] = 0;
    this.wayOff[i] = this.edgeT[i] = this.heldT[i] = this.narrowT[i] = this.pushT[i] = this.hurryT[i] = 0;
    this.assertive[i] = 0.5;
    this.gateK[i] = this.backK[i] = this.lostK[i] = 255;
    this.intoWall[i] = 0;
    this.gateT[i] = 0;
    this.frontOf[i] = -1;
    this.wayT[i] = (i % 3) * 0.033;
    this.edgeR[i] = this.edgeL[i] = Infinity;
        this.edgeHard[i] = 0;
    this.offT[i] = 0;
    this.routeN[i] = 255;
    this.group[i] = -1;
    this.stride[i] = 1;
    this.bump[i] = this.lookT[i] = this.hesitate[i] = 0;
    this.lookYaw[i] = NaN;
    this.pinned[i] = this.poseTarget[i] = 0;
    this.pose[i] = 0;
    this.facing[i] = NaN;
    // Deterministic per index: roughly 1 in 10 walks distracted.
    const h = (Math.imul(i + 1, 2654435761) >>> 0) / 4294967296;
    this.attn[i] = h < this.p.distractedShare ? this.p.distractedAttention : 1;
  }

  removeLast(k: number): void {
    const to = Math.max(0, this.count - k);
    for (let i = to; i < this.count; i++) if (this.active[i]) this.activeCount--;
    this.count = to;
    // Queued requests for removed agents are skipped when popped.
  }

  setGoal(i: number, g: Vec3): void {
    if (!this.pinned[i]) this.facing[i] = NaN; // facing set while standing (see face)
    this.gx[i] = g.x;
    this.gy[i] = g.y;
    this.gz[i] = g.z;
    this.state[i] = State.WaitingForPath;
    if (!this.queued[i]) {
      this.queued[i] = 1;
      (this.stride[i] === 1 ? this.queueNear : this.queueFar).push(i);
    }
  }

  /** Agents currently in the world. */
  activeCount = 0;

  setActive(i: number, on: boolean): void {
    if (!!this.active[i] === on) return;
    this.active[i] = on ? 1 : 0;
    this.activeCount += on ? 1 : -1;
    if (!on) {
      // Out of the world: no destination, no slot, no motion. teleport() brings it back.
      this.state[i] = State.Idle;
      this.pathLen[i] = this.pathIdx[i] = 0;
      this.pinned[i] = this.poseTarget[i] = 0;
      this.pose[i] = 0;
      this.facing[i] = NaN;
      this.vx[i] = this.vz[i] = 0;
      this.squeeze[i] = this.narrowT[i] = this.pushT[i] = 0;
      this.stalls[i] = this.stuckN[i] = this.kerbHeld[i] = 0;
      this.redGap[i] = 0;
      this.heldBy[i] = this.redOn[i] = -1;
      this.roundX[i] = this.roundZ[i] = 0;
      this.frontOf[i] = -1;
    }
  }

  isActive(i: number): boolean {
    return this.active[i] === 1;
  }

  simLevel(i: number): number {
    return this.stride[i]!;
  }

  /** True if the last route request couldn't reach its destination (only got close, or not at all). */
  destinationUnreachable(i: number): boolean {
    return this.unreachable[i] === 1;
  }

  /**
   * Calls fn(i) for every NPC in the world within `r` of a point (same storey), using the
   * neighbour grid from the last tick.
   */
  forEachNear(x: number, y: number, z: number, r: number, fn: (i: number) => void): void {
    const g = this.grid;
    const c0 = g.col(x - r);
    const c1 = g.col(x + r);
    const r0 = g.row(z - r);
    const r1 = g.row(z + r);
    const r2 = r * r;
    for (let row = r0; row <= r1; row++) {
      for (let col = c0; col <= c1; col++) {
        const cell = row * g.cols + col;
        for (let q = g.cellStart[cell]!; q < g.cellStart[cell + 1]!; q++) {
          const i = g.sorted[q]!;
          const dx = this.px[i]! - x;
          const dz = this.pz[i]! - z;
          if (dx * dx + dz * dz <= r2 && Math.abs(this.py[i]! - y) < 1.5) fn(i);
        }
      }
    }
  }

  /** Puts NPC `i` in friend group `g` (-1: none): it walks with the mates it can see (see groupGap). */
  setGroup(i: number, g: number): void {
    this.group[i] = g;
  }

  /** An NPC standing still (not pinned) turns to face `yaw`, until it's given somewhere to go. */
  face(i: number, yaw: number): void {
    if (!this.pinned[i]) this.facing[i] = yaw;
  }

  velocity(i: number, out: Float64Array): void {
    out[0] = this.vx[i]!;
    out[1] = 0;
    out[2] = this.vz[i]!;
  }

  setSpeed(i: number, speed: number): void {
    this.speed[i] = speed;
  }

  setGlances(on: boolean): void {
    this.glancePlayer = on;
  }

  setSightBlock(blocked: ((ax: number, ay: number, az: number, bx: number, bz: number) => boolean) | null): void {
    this.sightBlock = blocked;
  }

  /** Turns the head towards a point for a while (reacting to something). */
  lookAt(i: number, x: number, z: number, seconds: number): void {
    this.lookYaw[i] = Math.atan2(-(x - this.px[i]!), -(z - this.pz[i]!));
    this.lookT[i] = seconds;
  }

  /**
   * Squeeze past someone on purpose for `seconds`: shoulders turned (a narrower body, see
   * narrowRadius) and walls kept off less, so the NPC slips through a gap it wouldn't take
   * walking normally. `side` is which way the shoulders turn (+1 / -1), towards the person passed.
   */
  squeezePast(i: number, seconds: number, side = 1): void {
    this.narrowT[i] = Math.max(this.narrowT[i]!, seconds);
    this.narrowSide[i] = side < 0 ? -1 : 1;
  }

  /** How readily NPC i pushes through a jam, 0 (patient, polite) .. 1 (bold, impatient); default 0.5. */
  setAssertive(i: number, a: number): void {
    this.assertive[i] = Math.max(0, Math.min(1, a));
  }

  /** True while pushing through a jam (see pushAfter). */
  isPushing(i: number): boolean {
    return this.pushT[i]! > 0;
  }

  /** NPCs who started pushing through a jam since the last call. */
  takePushStarts(): number[] {
    const out = this.pushStarts;
    this.pushStarts = [];
    return out;
  }

  /** Visible bumps since the last call, as pairs (who felt it, whom they touched; -2 the player). */
  takeBumps(): number[] {
    const out = this.bumpPairs;
    this.bumpPairs = [];
    return out;
  }
  private bumpPairs: number[] = [];

  /** The player's body radius as people avoid them (what they carry takes room too). */
  setPlayerRadius(r: number): void {
    this.playerR = Math.max(0.15, Math.min(1, r));
  }
  private playerR = CROWD_PARAMS.playerRadius;

  /** True while squeezing past on purpose (see squeezePast). */
  isSqueezing(i: number): boolean {
    return this.narrowT[i]! > 0;
  }

  /**
   * The person nearest ahead in this NPC's way when it last steered: an agent index, -1 for
   * nobody (within 4 m), -2 for the player. `frontDistance` is how far ahead they are. Someone in
   * its lane (see headwayLane) first; failing that, someone standing still within a metre whose
   * body is across its way (half in a gap it's trying to get through).
   */
  frontOfAgent(i: number): number {
    return this.state[i] === State.Moving ? this.frontOf[i]! : -1;
  }

  frontDistance(i: number): number {
    return this.frontD[i]!;
  }

  /** Seconds this NPC has been held up (walking at under half its speed with somewhere to go). */
  heldTime(i: number): number {
    return this.state[i] === State.Moving ? this.heldT[i]! : 0;
  }

  /** Hesitate (slow right down) for a moment, e.g. to open a door. */
  pause(i: number, seconds: number): void {
    this.hesitate[i] = Math.max(this.hesitate[i]!, seconds);
  }

  /** Walk (or run) at `factor` times the NPC's own pace for a while (running to see something). */
  hurry(i: number, factor: number, seconds: number): void {
    this.hurryK[i] = factor;
    this.hurryT[i] = seconds;
  }

  /**
   * Knocked off balance: a push of (vx, vz) m/s at once, a flinch, and a moment to recover (a
   * shove). A pinned NPC is unpinned first by whoever moves it (see EventWorld.stagger).
   */
  stagger(i: number, vx: number, vz: number): void {
    this.ux[i] = this.ux[i]! + vx;
    this.uz[i] = this.uz[i]! + vz;
    this.bump[i] = 1;
    this.hesitate[i] = Math.max(this.hesitate[i]!, 0.8);
  }

  /**
   * True if NPC `i`, moving, has a remaining route (from where it is, corner by corner) that
   * crosses the segment from (ax, az) to (bx, bz) on its storey (about height y).
   */
  routeCrosses(i: number, ax: number, az: number, bx: number, bz: number, y: number): boolean {
    if (!this.active[i] || this.state[i] !== State.Moving) return false;
    const base = i * MAX_CORNERS * 3;
    const ex = bx - ax;
    const ez = bz - az;
    let px = this.px[i]!;
    let pz = this.pz[i]!;
    for (let c = this.pathIdx[i]!; c < this.pathLen[i]!; c++) {
      const o = base + c * 3;
      const qx = this.path[o]!;
      const qz = this.path[o + 2]!;
      if (Math.abs(this.path[o + 1]! - y) < 2) {
        // Proper crossing: each segment's ends on either side of the other.
        const fx = qx - px;
        const fz = qz - pz;
        const s1 = ex * (pz - az) - ez * (px - ax);
        const s2 = ex * (qz - az) - ez * (qx - ax);
        const s3 = fx * (az - pz) - fz * (ax - px);
        const s4 = fx * (bz - pz) - fz * (bx - px);
        if (s1 * s2 <= 0 && s3 * s4 <= 0 && (s1 !== 0 || s2 !== 0)) return true;
      }
      px = qx;
      pz = qz;
    }
    return false;
  }

  /**
   * Replans every moving NPC whose remaining route passes within `radius` of a point (a door that
   * was just locked or unlocked). Returns how many.
   */
  replanNear(x: number, y: number, z: number, radius: number): number {
    let k = 0;
    const r2 = radius * radius;
    for (let i = 0; i < this.count; i++) {
      if (!this.active[i] || this.state[i] !== State.Moving) continue;
      const base = i * MAX_CORNERS * 3;
      let ax = this.px[i]!;
      let az = this.pz[i]!;
      for (let c = this.pathIdx[i]!; c < this.pathLen[i]!; c++) {
        const o = base + c * 3;
        const bx = this.path[o]!;
        const by = this.path[o + 1]!;
        const bz = this.path[o + 2]!;
        const ex = bx - ax;
        const ez = bz - az;
        const l2 = ex * ex + ez * ez || 1e-9;
        const t = Math.max(0, Math.min(1, ((x - ax) * ex + (z - az) * ez) / l2));
        const dx = ax + ex * t - x;
        const dz = az + ez * t - z;
        if (dx * dx + dz * dz < r2 && Math.abs(by - y) < 2) {
          this.setGoal(i, { x: this.gx[i]!, y: this.gy[i]!, z: this.gz[i]! });
          k++;
          break;
        }
        ax = bx;
        az = bz;
      }
    }
    return k;
  }

  /**
   * Temporary walls (closed or locked doors): segments of 8 floats like navmesh walls (ax, ay, az,
   * bx, by, bz, nx, nz), checked against NPCs within 3 m. Replaces the previous set.
   */
  /**
   * Vehicles people keep out of (MOVER_FLOATS each, `count` of them): nobody walks into one, and
   * nobody steps off the kerb in front of one coming (see kerbGap). Set every tick.
   */
  setMovers(data: Float32Array, count: number): void {
    this.movers = data;
    this.moverCount = count;
    const cells = this.moverCells;
    for (const l of cells.values()) l.length = 0;
    cells.clear();
    let used = 0;
    for (let k = 0; k < count; k++) {
      const o = k * MOVER_FLOATS;
      const r = data[o + 5]! + 1;
      const c0 = Math.floor((data[o]! - r) / MOVER_CELL);
      const c1 = Math.floor((data[o]! + r) / MOVER_CELL);
      const r0 = Math.floor((data[o + 2]! - r) / MOVER_CELL);
      const r1 = Math.floor((data[o + 2]! + r) / MOVER_CELL);
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = c0; cc <= c1; cc++) {
          const key = moverKey(cc, rr);
          let l = cells.get(key);
          if (!l) {
            l = this.moverLists[used] ?? (this.moverLists[used] = []);
            used++;
            cells.set(key, l);
          }
          l.push(k);
        }
      }
    }
  }

  /** Carriageways, as rectangles (x0, z0, x1, z1, surface y each): where people look for cars. */
  setRoads(rects: Float32Array): void {
    if (rects.length < 5) {
      this.roadCols = this.roadRows = 0;
      return;
    }
    let x0 = Infinity;
    let z0 = Infinity;
    let x1 = -Infinity;
    let z1 = -Infinity;
    for (let o = 0; o + 4 < rects.length; o += 5) {
      x0 = Math.min(x0, rects[o]!);
      z0 = Math.min(z0, rects[o + 1]!);
      x1 = Math.max(x1, rects[o + 2]!);
      z1 = Math.max(z1, rects[o + 3]!);
    }
    // A cell of no road all round.
    x0 -= ROAD_CELL;
    z0 -= ROAD_CELL;
    this.roadX0 = x0;
    this.roadZ0 = z0;
    this.roadCols = Math.ceil((x1 - x0) / ROAD_CELL) + 2;
    this.roadRows = Math.ceil((z1 - z0) / ROAD_CELL) + 2;
    this.roadY = new Float32Array(this.roadCols * this.roadRows).fill(NaN);
    for (let o = 0; o + 4 < rects.length; o += 5) {
      const c0 = Math.round((rects[o]! - x0) / ROAD_CELL);
      const c1 = Math.round((rects[o + 2]! - x0) / ROAD_CELL);
      const r0 = Math.round((rects[o + 1]! - z0) / ROAD_CELL);
      const r1 = Math.round((rects[o + 3]! - z0) / ROAD_CELL);
      for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) this.roadY[r * this.roadCols + c] = rects[o + 4]!;
    }
    // Distance from the kerb, in cells (city-block).
    const C = this.roadCols;
    const R = this.roadRows;
    const D = (this.roadDepth = new Uint8Array(C * R));
    for (let k = 0; k < C * R; k++) D[k] = this.roadY[k] === this.roadY[k] ? 255 : 0;
    for (let r = 0; r < R; r++)
      for (let c = 0; c < C; c++) {
        const k = r * C + c;
        if (!D[k]) continue;
        D[k] = Math.min(D[k]!, D[k - C]! + 1, D[k - 1]! + 1);
      }
    for (let r = R - 1; r >= 0; r--)
      for (let c = C - 1; c >= 0; c--) {
        const k = r * C + c;
        if (!D[k]) continue;
        D[k] = Math.min(D[k]!, D[k + C]! + 1, D[k + 1]! + 1);
      }
    this.rasterLights();
  }

  /**
   * Crossings with lights, as rectangles (x0, z0, x1, z1 each, kerb to kerb): people wait at the
   * kerb there until setWalk says they may go. Call after setRoads.
   */
  setCrossings(rects: Float32Array): void {
    this.lightRects = rects;
    this.rasterLights();
  }

  /** Whether people may walk now, per crossing given to setCrossings. Set every tick. */
  setWalk(walk: ArrayLike<number>): void {
    this.walk = walk;
  }

  /**
   * Crossings where people have priority over vehicles (zebras), as rectangles (x0, z0, x1, z1
   * each, kerb to kerb): people step out unless a vehicle couldn't stop for them (yieldBrake).
   * Call after setRoads.
   */
  setZebras(rects: Float32Array): void {
    this.zebraRects = rects;
    this.rasterLights();
  }

  /**
   * Lets someone cross against the lights: while `gap` > 0 (s), a crossing that says wait is to
   * them a road without lights, and they step off once no vehicle will reach their line within
   * `gap` seconds. 0: they wait for the lights again.
   */
  setCrossOnRed(i: number, gap: number): void {
    this.redGap[i] = Math.max(0, gap);
    if (gap <= 0) this.redOn[i] = -1;
  }

  /**
   * What holds someone at the kerb now: the index of a crossing whose lights say wait, -2 a
   * vehicle (waiting for a gap, or for one that couldn't stop), -1 nothing.
   */
  kerbHold(i: number): number {
    return this.kerbHeld[i] ? this.heldBy[i]! : -1;
  }

  /**
   * How drivers should see someone (WALKER_* in src/traffic/traffic.ts): 1 waiting at the kerb
   * to cross; 2 out in the road against the lights.
   */
  walkerFlags(i: number): number {
    let f = this.kerbHeld[i] ? 1 : 0;
    if (this.redOn[i]! >= 0 && this.inRoad(this.px[i]!, this.py[i]!, this.pz[i]!)) f |= 2;
    return f;
  }

  /** The crossing with lights someone stepped onto against the lights (index), or -1. */
  crossingOnRed(i: number): number {
    return this.redOn[i]!;
  }

  /**
   * People who have stepped off the kerb against the lights since the last call: who, onto which
   * crossing, and the gap they took (s before the first vehicle would have reached their line;
   * Infinity with none coming).
   */
  takeRedSteps(): Array<{ agent: number; crossing: number; gap: number }> {
    const out = this.redSteps;
    this.redSteps = [];
    return out;
  }

  /** Which crossing with lights (x, z) is on or beside (index), or -1. */
  crossingAt(x: number, z: number): number {
    if (!this.roadCols) return -1;
    const c = Math.floor((x - this.roadX0) / ROAD_CELL);
    const r = Math.floor((z - this.roadZ0) / ROAD_CELL);
    if (c < 0 || r < 0 || c >= this.roadCols || r >= this.roadRows) return -1;
    return this.roadLight[r * this.roadCols + c]!;
  }

  private readonly tmpV = new Float64Array(2);

  /**
   * If someone at (x, y, z) wanting to walk (dvx, dvz) is up against a vehicle that's standing
   * or crawling and wants to go through it: the way along its side instead (in tmpV, at the
   * same speed), towards whichever end they're already heading for. False if no vehicle's in the way.
   */
  private roundCar(i: number, x: number, y: number, z: number, dvx: number, dvz: number, vx: number, vz: number): boolean {
    const near = this.moverCells.get(moverKey(Math.floor(x / MOVER_CELL), Math.floor(z / MOVER_CELL)));
    if (!near) return false;
    const m = this.movers;
    const reach = this.p.radius + 0.5;
    for (const k of near) {
      const o = k * MOVER_FLOATS;
      if (Math.abs(m[o + 1]! - y) > 1.5) continue;
      if (Math.hypot(m[o + 7]!, m[o + 8]!) > 1) continue; // moving: drivers and kerbs deal with it
      const hx = m[o + 3]!;
      const hz = m[o + 4]!;
      const rx = x - m[o]!;
      const rz = z - m[o + 2]!;
      const a = rx * hx + rz * hz; // along the car, + towards its front
      const l = rx * -hz + rz * hx; // across it
      const hl = m[o + 5]! + reach;
      const hw = m[o + 6]! + reach;
      if (Math.abs(a) > hl || Math.abs(l) > hw) continue;
      // The side they're at, and its outward normal; going into it?
      const onEnd = hl - Math.abs(a) < hw - Math.abs(l);
      const nx = onEnd ? hx * Math.sign(a || 1) : -hz * Math.sign(l || 1);
      const nz = onEnd ? hz * Math.sign(a || 1) : hx * Math.sign(l || 1);
      const into = dvx * nx + dvz * nz;
      if (into >= 0) continue;
      // Along the side: the way they chose before; else the way they're heading if at a slant
      // (over 30 degrees off straight at it), else the way they're already going along it, else
      // to the nearer corner.
      let tx = -nz;
      let tz = nx;
      const sp = Math.hypot(dvx, dvz);
      const before = this.roundX[i]! * tx + this.roundZ[i]! * tz;
      const lean = dvx * tx + dvz * tz;
      const going = vx * tx + vz * tz;
      const along = onEnd ? l * (tx * -hz + tz * hx) : a * (tx * hx + tz * hz);
      if (Math.abs(before) > 0.5 ? before < 0 : Math.abs(lean) > 0.5 * sp ? lean < 0 : Math.abs(going) > 0.2 ? going < 0 : along < 0) {
        tx = -tx;
        tz = -tz;
      }
      this.roundX[i] = tx;
      this.roundZ[i] = tz;
      this.tmpV[0] = tx * sp;
      this.tmpV[1] = tz * sp;
      return true;
    }
    return false;
  }

  /** Whether (x, z) is on a crossing with lights that say wait. */
  private lightSaysWait(x: number, z: number): boolean {
    if (!this.lightRects.length) return false;
    const c = Math.floor((x - this.roadX0) / ROAD_CELL);
    const r = Math.floor((z - this.roadZ0) / ROAD_CELL);
    if (c < 0 || r < 0 || c >= this.roadCols || r >= this.roadRows) return false;
    const k = this.roadLight[r * this.roadCols + c]!;
    return k >= 0 && !this.walk[k];
  }

  private rasterLights(): void {
    this.roadLight = new Int16Array(this.roadCols * this.roadRows).fill(-1);
    this.roadZebra = new Uint8Array(this.roadCols * this.roadRows);
    const Z = this.zebraRects;
    for (let o = 0; o + 3 < Z.length; o += 4) {
      const c0 = Math.max(0, Math.floor((Z[o]! - this.roadX0) / ROAD_CELL));
      const c1 = Math.min(this.roadCols, Math.ceil((Z[o + 2]! - this.roadX0) / ROAD_CELL));
      const r0 = Math.max(0, Math.floor((Z[o + 1]! - this.roadZ0) / ROAD_CELL));
      const r1 = Math.min(this.roadRows, Math.ceil((Z[o + 3]! - this.roadZ0) / ROAD_CELL));
      for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) this.roadZebra[r * this.roadCols + c] = 1;
    }
    const R = this.lightRects;
    for (let o = 0, k = 0; o + 3 < R.length; o += 4, k++) {
      // A metre either side along the road: people heading for the crossing at a slant too.
      const wide = R[o + 2]! - R[o]! < R[o + 3]! - R[o + 1]!;
      const px = wide ? 1 : 0;
      const pz = wide ? 0 : 1;
      const c0 = Math.max(0, Math.floor((R[o]! - px - this.roadX0) / ROAD_CELL));
      const c1 = Math.min(this.roadCols, Math.ceil((R[o + 2]! + px - this.roadX0) / ROAD_CELL));
      const r0 = Math.max(0, Math.floor((R[o + 1]! - pz - this.roadZ0) / ROAD_CELL));
      const r1 = Math.min(this.roadRows, Math.ceil((R[o + 3]! + pz - this.roadZ0) / ROAD_CELL));
      for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) this.roadLight[r * this.roadCols + c] = k;
    }
  }

  /** Whether (x, z) at about height y is over a carriageway. */
  private onRoad(x: number, y: number, z: number): boolean {
    const c = Math.floor((x - this.roadX0) / ROAD_CELL);
    const r = Math.floor((z - this.roadZ0) / ROAD_CELL);
    if (c < 0 || r < 0 || c >= this.roadCols || r >= this.roadRows) return false;
    const ry = this.roadY[r * this.roadCols + c]!;
    return ry === ry && Math.abs(ry - y) < 0.6;
  }

  /** How many road cells (x, z) is from the kerb: 0 off the road, 1 in the gutter, and so on. */
  private kerbDepth(x: number, z: number): number {
    const c = Math.floor((x - this.roadX0) / ROAD_CELL);
    const r = Math.floor((z - this.roadZ0) / ROAD_CELL);
    if (c < 0 || r < 0 || c >= this.roadCols || r >= this.roadRows) return 0;
    return this.roadDepth[r * this.roadCols + c]!;
  }

  /**
   * Whether someone at (x, y, z) is out in a carriageway, not just over its edge (pressed from
   * behind, someone waiting at the kerb ends up a little past its line).
   */
  private inRoad(x: number, y: number, z: number): boolean {
    return this.onRoad(x, y, z) && this.kerbDepth(x, z) >= KERB_EDGE;
  }

  /**
   * Whether someone (agent i) at (x, y, z) heading (dvx, dvz) is at the kerb about to step into a
   * carriageway and should wait (sets heldBy[i]):
   *  - onto a crossing whose lights say wait (unless they've decided to go on red: setCrossOnRed);
   *  - where people have priority (a zebra, or lights that say walk): only for a vehicle that
   *    couldn't stop for them (yieldBrake);
   *  - anywhere else (and on red, for those going anyway): for a gap, no vehicle reaching their
   *    line within kerbGap seconds (their own gap on red), or one right across their way.
   * Once in the road they carry on (drivers stop for them).
   */
  private kerbWait(i: number, x: number, y: number, z: number, dvx: number, dvz: number): boolean {
    this.heldBy[i] = -1;
    this.gapSeen = Infinity;
    const d = Math.hypot(dvx, dvz);
    if (d < 0.05 || this.inRoad(x, y, z)) return false;
    const lx = x + (dvx / d) * 0.8;
    const lz = z + (dvz / d) * 0.8;
    // Only stepping further out: not walking along the kerb's edge (paths from corner to corner
    // of a block run right along it).
    if (!this.onRoad(lx, y, lz) || this.kerbDepth(lx, lz) <= this.kerbDepth(x, z)) return false;
    const red = this.redGap[i]!;
    const cell = (px: number, pz: number) => Math.floor((pz - this.roadZ0) / ROAD_CELL) * this.roadCols + Math.floor((px - this.roadX0) / ROAD_CELL);
    const light = this.roadLight[cell(lx, lz)] ?? -1;
    let against = light >= 0 && !this.walk[light];
    if (!against) {
      // Beside a crossing that says wait, heading onto it at a slant: as if on it.
      const fx = x + (dvx / d) * 2.5;
      const fz = z + (dvz / d) * 2.5;
      if (this.onRoad(fx, y, fz) && this.lightSaysWait(fx, fz)) against = true;
    }
    const against0 = against ? (light >= 0 ? light : this.roadLight[cell(x + (dvx / d) * 2.5, z + (dvz / d) * 2.5)] ?? -1) : -1;
    if (against && red <= 0) {
      this.heldBy[i] = against0;
      return true;
    }
    // Priority for people: a zebra, or lights that say walk (drivers must give way).
    const priority = !against && (light >= 0 || this.roadZebra[cell(lx, lz)] === 1);
    const gapNeed = against ? red : this.p.kerbGap;
    const m = this.movers;
    const P = this.p;
    let wait = false;
    for (let k = 0; k < this.moverCount; k++) {
      const o = k * MOVER_FLOATS;
      if (Math.abs(m[o + 1]! - y) > 2) continue;
      const hx = m[o + 3]!;
      const hz = m[o + 4]!;
      const rx = lx - m[o]!;
      const rz = lz - m[o + 2]!;
      const along = rx * hx + rz * hz;
      const lat = Math.abs(rx * hz - rz * hx);
      // Going on red, they look at every lane, however wide the road; otherwise at those near.
      if (lat > (against ? 30 : 12) || along > (against ? 250 : 90)) continue;
      // How far its front is short of the line we'd walk across its path.
      const ahead = along - m[o + 5]! - 1;
      if (ahead < -2 * m[o + 5]! - 1) continue; // gone by
      if (ahead < 1.5) {
        if (lat < m[o + 6]! + 1.2) wait = true; // right there, across our way
        continue;
      }
      const sp = m[o + 7]! * hx + m[o + 8]! * hz;
      if (sp <= 0.05) continue;
      this.gapSeen = Math.min(this.gapSeen, ahead / sp);
      if (priority) {
        // Only one that couldn't stop: its reaction distance and braking, and a metre.
        if (ahead < sp * P.yieldReact + (sp * sp) / (2 * P.yieldBrake) + 1) wait = true;
      } else if (sp > P.kerbCrawl && ahead / sp < gapNeed + Math.max(0, lat - m[o + 6]! - 0.5) / P.gapWalk) wait = true;
    }
    if (wait) {
      this.heldBy[i] = -2;
      return true;
    }
    if (against && this.redOn[i] !== against0) {
      // Stepping off against the lights: logged with the gap taken.
      this.redOn[i] = against0;
      this.redSteps.push({ agent: i, crossing: against0, gap: this.gapSeen });
    }
    return false;
  }

  setBlockers(segments: Float64Array): void {
    this.blockers = segments;
  }

  stop(i: number): void {
    this.state[i] = State.Idle;
    this.pathLen[i] = this.pathIdx[i] = this.truncated[i] = 0;
  }

  /**
   * Holds an agent at a slot. It eases onto the exact spot and turns to `yaw`; with `sit` its
   * pose eases to seated. Pinned agents aren't steered and others' steering ignores them.
   */
  pin(i: number, p: Vec3, yaw: number, sit: boolean): void {
    this.pinned[i] = 1;
    this.solid[i] = sit ? 0 : 1;
    this.pinX[i] = p.x;
    this.pinY[i] = p.y;
    this.pinZ[i] = p.z;
    this.facing[i] = yaw;
    this.poseTarget[i] = sit ? 1 : 0;
    this.state[i] = State.Idle;
    this.vx[i] = this.vz[i] = 0;
  }

  /** A pinned NPC sits down (true) or stands up (false) where it is pinned. */
  setSeated(i: number, sit: boolean): void {
    if (!this.pinned[i] || this.poseTarget[i] === 2) return;
    this.poseTarget[i] = sit ? 1 : 0;
    this.solid[i] = sit ? 0 : 1;
  }

  /** 0 standing .. 1 seated. */
  poseOf(i: number): number {
    return this.pose[i]!;
  }

  /**
   * A pinned NPC is standing still to everyone around it: someone coming up behind it, from
   * either side, keeps step space and sees a person standing in the way (see frontOfAgent),
   * rather than someone heading where it last walked.
   */
  standStill(i: number): void {
    this.wantX[i] = this.wantZ[i] = 0;
  }

  /** Releases a pinned agent: it stands up first (if seated), then moves on normally. */
  unpin(i: number): void {
    if (!this.pinned[i]) return;
    if (this.pose[i]! <= 0) {
      this.pinned[i] = 0;
      this.poseTarget[i] = 0;
      this.facing[i] = NaN;
    } else {
      this.poseTarget[i] = 2;
    }
  }

  isPinned(i: number): boolean {
    return this.pinned[i] === 1;
  }

  /** Moves an agent instantly (no path, standing). */
  teleport(i: number, p: Vec3): void {
    this.px[i] = p.x;
    this.py[i] = p.y;
    this.pz[i] = p.z;
    this.vx[i] = this.vz[i] = this.ax[i] = this.az[i] = 0;
    this.tri[i] = findFloor(this.nav, p.x, p.z, p.y, 1, this.tmp);
    if (this.tri[i]! >= 0) this.py[i] = this.tmp[0]!;
    this.state[i] = State.Idle;
    this.pinned[i] = this.poseTarget[i] = 0;
    this.pose[i] = 0;
    this.facing[i] = NaN;
  }

  /** Sets pose instantly (for placing seated agents when jumping the clock). */
  setPose(i: number, pose: number): void {
    this.pose[i] = pose;
    this.poseTarget[i] = pose > 0.5 ? 1 : 0;
  }

  isIdle(i: number): boolean {
    return this.state[i] === State.Idle;
  }

  position(i: number, out: Float64Array): void {
    out[0] = this.px[i]!;
    out[1] = this.py[i]!;
    out[2] = this.pz[i]!;
  }

  private servePaths(stats: CrowdStats): void {
    let served = 0;
    let used = 0;
    const backlog = this.queueNear.length - this.nearHead + (this.queueFar.length - this.farHead);
    const budget = Math.min(this.p.pathUnitsMax, this.p.pathUnits + backlog / 25);
    const from = { x: 0, y: 0, z: 0 };
    const to = { x: 0, y: 0, z: 0 };
    while (served < this.p.maxPathsPerTick) {
      let i: number;
      if (this.nearHead < this.queueNear.length) i = this.queueNear[this.nearHead++]!;
      else if (this.farHead < this.queueFar.length) i = this.queueFar[this.farHead++]!;
      else break;
      if (i >= this.count || !this.queued[i]) continue;
      this.queued[i] = 0;
      if (this.state[i] !== State.WaitingForPath) continue;
      from.x = this.px[i]!;
      from.y = this.py[i]!;
      from.z = this.pz[i]!;
      to.x = this.gx[i]!;
      to.y = this.gy[i]!;
      to.z = this.gz[i]!;
      const raw = this.paths(from, to, this.cornerTmp, MAX_CORNERS + 1, i);
      const n = Math.abs(raw);
      this.unreachable[i] = raw <= 0 ? 1 : 0;
      served++;
      if (n <= (raw < 0 ? 1 : 0)) {
        this.state[i] = State.Idle;
      } else {
        const keep = Math.min(n, MAX_CORNERS);
        offsetCorners(this.cornerTmp, keep, this.p.cornerOffset, this.offsetTmp);
        this.path.set(this.cornerTmp.subarray(0, keep * 3), i * MAX_CORNERS * 3);
        this.pathLen[i] = keep;
        // Detour's first corner is the start position; aim for the next one.
        this.pathIdx[i] = keep > 1 ? 1 : 0;
        this.gateK[i] = this.backK[i] = this.lostK[i] = 255;
        this.intoWall[i] = 0;
        this.truncated[i] = n > MAX_CORNERS ? 1 : 0;
        this.state[i] = State.Moving;
        this.best[i] = Infinity;
        this.farK[i] = this.pathIdx[i]!;
        this.stuckT[i] = 0;
        this.stuckN[i] = 0;
        this.edgeT[i] = 0;
        this.edgeR[i] = this.edgeL[i] = Infinity;
        this.edgeHard[i] = 0;
        this.routeSpaces(i, keep);
      }
      used += 1 + Math.hypot(to.x - from.x, to.z - from.z) / 50;
      if (used >= budget) break;
    }
    if (this.nearHead > 4096 && this.nearHead * 2 > this.queueNear.length) {
      this.queueNear = this.queueNear.slice(this.nearHead);
      this.nearHead = 0;
    }
    if (this.farHead > 4096 && this.farHead * 2 > this.queueFar.length) {
      this.queueFar = this.queueFar.slice(this.farHead);
      this.farHead = 0;
    }
    stats.paths = served;
    stats.queued = this.queueNear.length - this.nearHead + (this.queueFar.length - this.farHead);
  }

  step(dt: number, tick: number, viewer: Vec3 | null): CrowdStats {
    const stats: CrowdStats = { paths: 0, queued: 0, steered: 0, bumps: 0 };
    this.servePaths(stats);
    const n = this.count;
    if (n === 0) return stats;
    const P = this.p;
    const { px, py, pz, vx, vz, ax, az, cx, cz, ux, uz, speed, state, path, pathLen, pathIdx, stride } = this;
    const { bump, lookYaw, lookT, hesitate, attn } = this;
    const glance2 = P.glanceRadius * P.glanceRadius;
    let bumps = 0;

    // The player's velocity, for anticipating them (a jump in position is a teleport, not speed).
    if (viewer && !Number.isNaN(this.playerPrevX)) {
      let pvx = (viewer.x - this.playerPrevX) / dt;
      let pvz = (viewer.z - this.playerPrevZ) / dt;
      const ps = Math.hypot(pvx, pvz);
      if (ps > 9) pvx = pvz = 0;
      this.playerVX = pvx;
      this.playerVZ = pvz;
    } else {
      this.playerVX = this.playerVZ = 0;
    }
    this.playerPrevX = viewer ? viewer.x : NaN;
    this.playerPrevZ = viewer ? viewer.z : NaN;

    // Simulation LOD: steering rate by distance from the player.
    if (viewer && tick % 15 === 0) {
      for (let i = 0; i < n; i++) {
        const d = Math.hypot(px[i]! - viewer.x, pz[i]! - viewer.z);
        stride[i] = d < 40 ? 1 : d < 100 ? 2 : 4;
      }
    } else if (!viewer && tick % 15 === 0) {
      stride.fill(1, 0, n);
    }

    const grid = this.grid;
    grid.rebuild(n, px, pz, this.active);
    const { cellStart, sorted, cols, rows } = grid;
    const total = cellStart[cols * rows]!;
    if (this.nb.length < total * NB) this.nb = new Float64Array(this.cap * NB);
    if (this.nbAt.length < n) this.nbAt = new Int32Array(this.cap);
    const nb = this.nb;
    const nbAt = this.nbAt;
    {
      const { pinned, solid, group, wantX, wantZ, narrowT } = this;
      for (let q = 0; q < total; q++) {
        const j = sorted[q]!;
        const o = q * NB;
        nbAt[j] = o;
        nb[o] = px[j]!;
        nb[o + 1] = py[j]!;
        nb[o + 2] = pz[j]!;
        nb[o + 3] = vx[j]!;
        nb[o + 4] = vz[j]!;
        nb[o + 5] = wantX[j]!;
        nb[o + 6] = wantZ[j]!;
        // Seated people are out of the way; someone standing at a spot is an obstacle.
        // Bit 0: pinned; bit 1: seated; bit 2: squeezing past (narrow); then the group + 1.
        nb[o + 7] = ((group[j]! + 1) << 3) | (narrowT[j]! > 0 ? 4 : 0) | (pinned[j] ? (solid[j] ? 1 : 3) : 0);
      }
    }
    const sense2 = P.senseRadius * P.senseRadius;
    const rsum = 2 * P.radius;
    const rsum2 = rsum * rsum;
    const invT0 = 1 / P.ttcT0;
    const side = P.passSide;
    const walls = this.nav.walls;
    const wg = this.nav.wallGrid;
    const nbr = this.nbr;
    const way2 = P.wayHorizon * P.wayHorizon;
    const group = this.group;
    const headwayLane = P.headwayLane;
    const oncomingRange = P.oncomingRange;

    // ---- Pass 1: steering accelerations (read-only on positions and velocities).
    const pinned = this.pinned;
    for (let i = 0; i < n; i++) {
      if (pinned[i] || !this.active[i]) continue;
      const s = stride[i]!;
      if ((tick + i) % s !== 0) continue;
      stats.steered++;
      const xi = px[i]!;
      const yi = py[i]!;
      const zi = pz[i]!;
      const vxi = vx[i]!;
      const vzi = vz[i]!;

      // Desired velocity from the path.
      let dvx = 0;
      let dvz = 0;
      // Finding a way through: whether to look, the route direction before turning off it, how
      // far ahead they look and the point on the way to their waypoint they must still see.
      let wayGo = false;
      let wayFovI = 0; // the half-angle they look across (see wayFov, wayFovStill)
      // The route leg's frame, for the edge of the floor: right of the leg (lrx, lrz), and how
      // far right of the leg line this NPC is (le).
      let legOK = false;
      let lrx = 0;
      let lrz = 0;
      let le = 0;
      let baseX = 0;
      let baseZ = 0;
      let wayD = 0;
      let waySX = 0;
      let waySZ = 0;
      let nn = 0;
      if (state[i] === State.Moving) {
        const base = i * MAX_CORNERS * 3;
        let k = pathIdx[i]!;
        const last = pathLen[i]! - 1;
        // Advance past reached intermediate corners: within the corner radius AND not short of
        // the corner along the leg leading to it. Corners hug walls and door jambs; taking one
        // early from the wrong side of a jamb aims the NPC at the next corner through the wall.
        const gate = this.gate;
        // The gate is looked at again every second while coming up to it (people standing across
        // it come and go); further off, and for people far from the viewer, once is enough.
        this.gateT[i] = this.gateT[i]! - dt * s;
        // (And straight away for someone pressing into a wall they want to go through.)
        const pressing = this.intoWall[i] === 1;
        if (this.gateT[i]! <= 0 || pressing) {
          if (pressing) this.intoWall[i] = 2;
          else this.gateT[i] = 1;
          const o = base + k * 3;
          const ex = xi - path[o]!;
          const ez = zi - path[o + 2]!;
          if (s < 4) {
            if (ex * ex + ez * ez < 25) this.gateK[i] = 255;
            // Lost corner: held up, pushed back behind a jamb after passing the last one, and the
            // corner aimed for is through a wall, however far off. Go back to the last corner if
            // it's in sight, or plan again from here. (Only when held up: walking on, a corner
            // just out of sight round a jamb is the next thing to come into view.) The jamb in the
            // way is beside them, so only the first 5 m of the line are looked at: a long look
            // costs a wall check over all its length.
            const cd = Math.sqrt(ex * ex + ez * ez);
            const near = cd > 5 ? 5 / cd : 1;
            if ((this.heldT[i]! > 1.5 || pressing) && k > 0 && Math.abs(path[o + 1]! - yi) < 1 && !this.inSight(xi, yi, zi, xi - ex * near, zi - ez * near)) {
              const p0 = o - 3;
              const bx = path[p0]! - xi, bz = path[p0 + 2]! - zi;
              // (Standing on it already, stepping back gets nowhere; and a corner lost twice
              // is out of reach from round here: plan again.)
              if (this.lostK[i] !== k && k > 1 && Math.abs(path[p0 + 1]! - yi) < 1 && bx * bx + bz * bz > 0.0625 && this.inSight(xi, yi, zi, path[p0]!, path[p0 + 2]!)) {
                this.lostK[i] = k;
                this.backK[i] = --k;
              } else this.setGoal(i, { x: this.gx[i]!, y: this.gy[i]!, z: this.gz[i]! });
            }
          }
        }
        while (k < last) {
          const o = base + k * 3;
          if (this.gateK[i] !== k) this.setGate(i, k);
          const ex = xi - path[o]!;
          const ez = zi - path[o + 2]!;
          if (Math.abs(path[o + 1]! - yi) >= 1.5) break;
          let passed = false;
          if (this.backK[i] === k) {
            // Stepped back to this corner: on past it only from (nearly) the corner itself, or
            // once the next one is in sight; not across its gate or from round the end of a jamb,
            // which is where they lost the way.
            if (ex * ex + ez * ez < 0.0625 || this.inSight(xi, yi, zi, path[o + 3]!, path[o + 5]!)) {
              this.backK[i] = 255;
              k++;
              continue;
            }
            break;
          }
          if (ex * ex + ez * ez < P.cornerRadius * P.cornerRadius) {
            passed = true;
            if (k > 0) {
              const lx = path[o]! - path[o - 3]!;
              const lz = path[o + 2]! - path[o - 1]!;
              const ll = Math.hypot(lx, lz);
              if (ll > 1e-3 && (ex * lx + ez * lz) / ll < -P.cornerShort) passed = false;
            }
          }
          // Or across its gate anywhere along it (see gateMax). On the inside of the turn, only
          // half the corner's offset past it: further in is round the back of what they're turning
          // round (a lamp post), and the next leg from there runs into it.
          const g = i * GATE;
          if (!passed && gate[g + 2]! > 0) {
            const s = ex * gate[g]! + ez * gate[g + 1]!;
            if (s > -0.5 * P.cornerOffset && s < gate[g + 2]! + 0.5 && ex * gate[g + 3]! + ez * gate[g + 4]! >= -P.cornerShort) passed = true;
          }
          if (!passed) break;
          k++;
        }
        if (k !== pathIdx[i]) {
          // A corner further on than ever: measure progress afresh. (Stepping back to an earlier
          // corner and on again doesn't count as progress: that can go on for ever.)
          if (k > this.farK[i]!) {
            this.farK[i] = k;
            this.best[i] = Infinity;
          }
          this.edgeT[i] = 0; // and look at the floor beside the new leg
          this.edgeR[i] = this.edgeL[i] = Infinity;
        this.edgeHard[i] = 0;
        }
        pathIdx[i] = k;
        const o = base + k * 3;
        if (k < last && this.gateK[i] !== k) this.setGate(i, k);
        let tx = path[o]! - xi;
        let tz = path[o + 2]! - zi;
        {
          // Aim at the corner's gate where we are across the way (see gateMax).
          const g = i * GATE;
          const gw = k < last && this.backK[i] !== k ? gate[g + 2]! : 0; // stepped back: the corner itself
          if (gw > 0) {
            const lat = -tx * gate[g + 5]! - tz * gate[g + 6]!;
            const sg = Math.min(gw, Math.max(0, lat / gate[g + 7]!));
            tx += gate[g]! * sg;
            tz += gate[g + 1]! * sg;
          }
        }
        const dist = Math.hypot(tx, tz);
        if (k === last && (dist < P.arriveRadius || (this.unreachable[i] && dist < P.blockedRadius))) {
          if (this.truncated[i]) {
            this.setGoal(i, { x: this.gx[i]!, y: this.gy[i]!, z: this.gz[i]! }); // long route: plan the rest
          } else {
            state[i] = State.Idle;
          }
        } else if (dist > 1e-6) {
          let v = speed[i]!;
          if (this.hurryT[i]! > 0) v *= this.hurryK[i]!; // running to see something
          if (hesitate[i]! > 0) v *= 0.4; // just bumped into someone
          if (k === last && dist < P.slowdownRadius) v *= dist / P.slowdownRadius;
          dvx = (tx / dist) * v;
          dvz = (tz / dist) * v;
          // The route leg: from the last corner to the next. `le` is how far right of it we are.
          if (k > 0) {
            const o0 = base + (k - 1) * 3;
            let lx = path[o]! - path[o0]!;
            let lz = path[o + 2]! - path[o0 + 2]!;
            const ll = Math.hypot(lx, lz);
            if (ll > 0.3) {
              lx /= ll;
              lz /= ll;
              legOK = true;
              lrx = -lz; // right of the leg
              lrz = lx;
              le = (xi - path[o0]!) * lrx + (zi - path[o0 + 2]!) * lrz;
              // The edge of the floor beside the leg (see edgeKeep), on a level leg: walking a
              // floor beside stairs, not turning on a landing between flights.
              this.edgeT[i] = this.edgeT[i]! - dt * s;
              const look = this.edgeT[i]! <= 0;
              if (look) {
                this.edgeT[i] = 0.3;
                this.edgeR[i] = this.edgeL[i] = Infinity;
        this.edgeHard[i] = 0;
              }
              const reach = Math.max(P.edgeReach, Math.abs(le) + 0.6);
              if (look && P.edgeReach > 0 && this.nearFeature(xi, zi, reach + 0.6)) {
                // A change of level counts on a level leg (walking a floor beside stairs, not
                // turning on a landing between flights); a space the route doesn't use, anywhere.
                this.edgeLevel = Math.abs(path[o + 1]! - path[o0 + 1]!) < 0.1;
                // The flights the route comes off and takes next are part of the way, not edges.
                this.edgeLo1 = this.edgeLo2 = Infinity;
                this.edgeHi1 = this.edgeHi2 = -Infinity;
                if (k >= 2 && Math.abs(path[o0 + 1]! - path[o0 - 2]!) >= 0.1) {
                  this.edgeLo1 = Math.min(path[o0 + 1]!, path[o0 - 2]!) - 0.02;
                  this.edgeHi1 = Math.max(path[o0 + 1]!, path[o0 - 2]!) + 0.02;
                }
                if (k < last && Math.abs(path[o + 4]! - path[o + 1]!) >= 0.1) {
                  this.edgeLo2 = Math.min(path[o + 1]!, path[o + 4]!) - 0.02;
                  this.edgeHi2 = Math.max(path[o + 1]!, path[o + 4]!) + 0.02;
                }
                // Here and a stride ahead, so an edge coming up is seen before it's underfoot.
                const fwd = Math.min(0.6, Math.max(0, ll - ((xi - path[o0]!) * lx + (zi - path[o0 + 2]!) * lz)));
                let hard = 0;
                for (const [sgn, bit] of [[1, 1], [-1, 2]] as const) {
                  const a = this.surfaceEdge(i, path[o0]!, path[o0 + 2]!, lx, lz, sgn * lrx, sgn * lrz, reach, 0);
                  const aLevel = this.edgeWasLevel;
                  const b = this.surfaceEdge(i, path[o0]!, path[o0 + 2]!, lx, lz, sgn * lrx, sgn * lrz, reach, fwd);
                  const near = a <= b ? a : b;
                  // Bits 1/2: a change of level (always a hard limit); 4/8: a space (hard while not stuck).
                  if (near < Infinity) hard |= (a <= b ? aLevel : this.edgeWasLevel) ? bit : P.spaceHard ? bit << 2 : 0;
                  if (sgn > 0) this.edgeR[i] = near;
                  else this.edgeL[i] = near;
                }
                this.edgeHard[i] = hard;
                // Self-check: standing in a space the route doesn't use (pushed into a doorway, say)
                // for about a second: plan again from here, which leads out of it.
                const sm = this.nav.spaces;
                const here = sm ? spaceAt(sm, xi, yi, zi) : -1;
                if (sm && !this.permitted(i, here)) {
                  this.offT[i] = this.offT[i]! + 0.3;
                  if (this.offT[i]! >= 0.9) {
                    this.offT[i] = 0;
                    this.setGoal(i, { x: this.gx[i]!, y: this.gy[i]!, z: this.gz[i]! });
                  }
                } else this.offT[i] = 0;
              }
              // Lane keeping: follow a line `laneOffset` to the passing side of the route leg, so
              // opposing flows use separate lanes in corridors, doorways and on stairs instead
              // of meeting head-on; no closer to an edge of the floor than a body width. Not on
              // the final approach, where the exact spot matters.
              if (side !== 0 && P.laneOffset > 0 && ll > 1.5 && !(k === last && dist < 2)) {
                const room = side > 0 ? this.edgeR[i]! : this.edgeL[i]!;
                const lane = Math.min(P.laneOffset, room - P.edgeKeep - P.edgeZone);
                const c = Math.max(-0.6, Math.min(0.6, (lane - le * side) * P.laneGain)) * v;
                dvx += lrx * side * c;
                dvz += lrz * side * c;
              }
            }
          }
          // Finding a way through (see wayHorizon): head the way chosen when they last looked.
          // Not on the final approach, where they're walking up to a spot, not through a crowd.
          const sp = Math.hypot(vxi, vzi);
          if (sp < 0.5 * v) this.heldT[i] = this.heldT[i]! + dt * s;
          else if (sp > 0.7 * v) this.heldT[i] = 0;
          if (P.wayFov > 0) wayFovI = P.wayFov;
          else if (P.wayFovStill > 0 && viewer !== null && this.heldT[i]! >= P.wayAfter && this.frontOf[i] === -2 && Math.hypot(this.playerVX, this.playerVZ) < 0.2) {
            // Behind the player standing still (last step's nearest ahead; see wayFovStill).
            wayFovI = P.wayFovStill;
          }
          if (wayFovI > 0 && this.heldT[i]! >= P.wayAfter && !(k === last && dist < 2)) {
            wayGo = true;
            wayD = Math.min(dist, P.wayHorizon);
            waySX = xi + (tx / dist) * wayD;
            waySZ = zi + (tz / dist) * wayD;
            baseX = dvx;
            baseZ = dvz;
            const off = this.wayOff[i]!;
            if (off !== 0) {
              const co = Math.cos(off);
              const so = Math.sin(off);
              const rx = dvx * co - dvz * so;
              dvz = dvx * so + dvz * co;
              dvx = rx;
            }
          }
          // Stuck detection: no progress towards the furthest corner yet for a while -> replan.
          this.stuckT[i] = this.stuckT[i]! + dt * s;
          if (this.stuckT[i]! >= P.stuckCheckSeconds) {
            this.stuckT[i] = 0;
            const of = base + this.farK[i]! * 3;
            const far = this.farK[i] === k ? dist : Math.hypot(path[of]! - xi, path[of + 2]! - zi);
            // (The first check on a corner only records the distance.)
            if (this.best[i] === Infinity) {
              /* first measurement */
            } else if (far > this.best[i]! - 0.25) this.stuckN[i] = this.stuckN[i]! + 1;
            else this.stuckN[i] = this.stalls[i] = 0;
            this.best[i] = Math.min(this.best[i]!, far);
            if (this.stuckN[i]! >= 3 && this.unreachable[i] && k === last && dist < 2 * P.blockedRadius) {
              state[i] = State.Idle; // can't get there anyway: wait here
            } else if (this.stuckN[i]! >= 3) {
              // Second stall in a row: squeeze past for a few seconds after replanning.
              if (this.stalls[i]! >= 1) this.squeeze[i] = P.squeezeSeconds;
              this.stalls[i] = Math.min(255, this.stalls[i]! + 1);
              this.setGoal(i, { x: this.gx[i]!, y: this.gy[i]!, z: this.gz[i]! });
            }
          }
        }
      }
      // A car coming: wait at the kerb for a gap.
      // A car standing in the way: walk round it, along its side, instead of into it.
      if (this.moverCount && (dvx !== 0 || dvz !== 0)) {
        if (this.roundCar(i, xi, yi, zi, dvx, dvz, vxi, vzi)) {
          dvx = this.tmpV[0]!;
          dvz = this.tmpV[1]!;
        } else this.roundX[i] = this.roundZ[i] = 0;
      } else this.roundX[i] = this.roundZ[i] = 0;
      this.kerbHeld[i] = 0;
      if (this.roadCols && (dvx !== 0 || dvz !== 0) && this.kerbWait(i, xi, yi, zi, dvx, dvz)) {
        dvx = 0;
        dvz = 0;
        this.kerbHeld[i] = 1;
      }
      let fx = (dvx - vxi) / P.relaxTime;
      let fz = (dvz - vzi) / P.relaxTime;
      let corrX = 0;
      let corrZ = 0;
      // The part of the contact correction that comes from people going the other way (bracing
      // applies only to that: a same-direction crowd pushes both ways, as it should).
      let oppX = 0;
      let oppZ = 0;

      // Neighbours. Contact (touching NPCs) is checked against everyone in the 3x3 cells
      // around, with no cap: missing a touching neighbour is what lets crowds interpenetrate.
      // Anticipatory power-law forces use the nearest `maxNeighbours` within sense range.
      const c0 = grid.col(xi);
      const r0 = grid.row(zi);
      let seen = 0;
      let dvcx = 0;
      let dvcz = 0;
      // Simulation LOD for anticipation: far NPCs look at fewer neighbours in a smaller area.
      // Contact (in the 3x3 cells) is always complete, so nobody passes through anybody.
      const cap = s >= 4 ? 6 : s === 2 ? 10 : P.maxNeighbours;
      // Heading for the passing-side rule: current velocity, or the desired one from rest.
      let hvx = vxi;
      let hvz = vzi;
      if (hvx * hvx + hvz * hvz < 0.04) {
        hvx = dvx;
        hvz = dvz;
      }
      const hs = Math.sqrt(hvx * hvx + hvz * hvz) || 1;
      // Step space: the nearest person ahead in the desired path (see headwayMin).
      const dvs = Math.hypot(dvx, dvz);
      const dux = dvs > 1e-6 ? dvx / dvs : 0;
      const duz = dvs > 1e-6 ? dvz / dvs : 0;
      let front = Infinity;
      let frontLat = 0;
      let frontSpeed = 0;
      let frontJ = -1;
      // Someone standing still with their body across our way, though not in the step-space lane
      // (half in a gap we're trying to get through): who's in our way when nobody's in the lane
      // (see frontOfAgent).
      let blockJ = -1;
      let blockD = 1;
      // Squeezing past on purpose: a narrower body to those it touches (see narrowRadius).
      const narrowI = this.narrowT[i]! > 0;
      const pushI = this.pushT[i]! > 0;
      const ri = narrowI ? P.narrowRadius : P.radius;
      // Someone coming the other way close ahead: then people keep their lane by following
      // closely (matching the speed of whoever is in front) rather than leaving step space.
      let oncoming = false;
      // People within arm's reach: in a dense crowd nobody weaves through gaps.
      let close = 0;
      // Group mates walking near: how many, and on average how far ahead / to the right.
      const gi = group[i]!;
      let mates = 0;
      let mAlong = 0;
      let mLat = 0;
      const rings = s >= 4 ? 9 : RING_OFFSETS.length;
      for (let ring = 0; ring < rings; ring++) {
        if (ring >= 9 && seen >= cap) break;
        const off = RING_OFFSETS[ring]!;
        const c = c0 + off[0];
        const r = r0 + off[1];
        if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
        const cell = r * cols + c;
        const qEnd = cellStart[cell + 1]!;
        for (let q = cellStart[cell]!; q < qEnd; q++) {
          const o = q * NB;
          const fl = nb[o + 7]!;
          if ((fl & 2) !== 0) continue; // seated (see the packing above)
          const j = sorted[q]!;
          if (j === i) continue;
          const wx = nb[o]! - xi;
          const wz = nb[o + 2]! - zi;
          const d2 = wx * wx + wz * wz;
          if (d2 > sense2 || Math.abs(nb[o + 1]! - yi) > 1.6) continue;
          const vxj = nb[o + 3]!;
          const vzj = nb[o + 4]!;
          if (d2 < 1.44) close++;
          if (wayGo && nn < nbr.length && d2 < way2) nbr[nn++] = j;
          if (dvs > 1e-6) {
            const along = wx * dux + wz * duz;
            const lat = wz * dux - wx * duz; // + : to the right of the path
            if (along > 0) {
              // Only people who want to go the same way, or who are standing still (no goal):
              // someone heading towards or across us is avoided by stepping aside
              // (anticipation), not by slowing down behind them. Wanting, not moving: someone
              // stuck in a jam still has a direction.
              const wxj = nb[o + 5]!;
              const wzj = nb[o + 6]!;
              const wj = wxj * dux + wzj * duz;
              const alat = lat < 0 ? -lat : lat;
              if (along < front && alat < headwayLane && (wj > 0.5 || (wxj === 0 && wzj === 0))) {
                front = along;
                frontLat = lat;
                frontSpeed = Math.max(0, vxj * dux + vzj * duz);
                frontJ = j;
              }
              else if (along < blockD && alat < rsum && wxj === 0 && wzj === 0) {
                blockD = along;
                blockJ = j;
              }
              if (wj < -0.5 && along < oncomingRange && alat < oncomingRange) oncoming = true;
            }
            if (gi >= 0 && (fl >> 3) - 1 === gi && state[j] === State.Moving) {
              mates++;
              mAlong += along;
              mLat += lat;
            }
          }
          let rs = rsum;
          let rs2 = rsum2;
          if (narrowI || (fl & 4) !== 0) {
            rs = ri + ((fl & 4) !== 0 ? P.narrowRadius : P.radius);
            rs2 = rs * rs;
          }
          if (d2 < rs2) {
            // Touching: separate directly (half each; the other NPC does its half) and stop
            // closing in on each other.
            const d = Math.sqrt(d2) || 1e-4;
            const ux = wx / d;
            const uz = wz / d;
            const push = (rs - d) * ((fl & 1) !== 0 ? 1 : 0.5); // a pinned one doesn't do its half
            if (vxi * vxj + vzi * vzj < 0) {
              oppX -= ux * push;
              oppZ -= uz * push;
            } else {
              corrX -= ux * push;
              corrZ -= uz * push;
            }
            const closing = (vxi - vxj) * ux + (vzi - vzj) * uz;
            if (closing > 0) {
              dvcx -= ux * closing * 0.5;
              dvcz -= uz * closing * 0.5;
              // Squeezing past someone coming the other way: slide to the passing side.
              if (side !== 0 && P.contactSidestep > 0 && vxi * vxj + vzi * vzj < 0) {
                const hs2 = Math.hypot(vxi, vzi) || 1;
                const m = closing * P.contactSidestep * side;
                dvcx -= (vzi / hs2) * m;
                dvcz += (vxi / hs2) * m;
              }
              if (closing > P.bumpSpeed) {
                // A bump costs a step, in a crowd or not: that's much of why dense crowds are
                // slow. Out of a packed crowd it's also a visible bump: flinch, look at them.
                // (In a packed crowd, being pressed against is expected: flinching at every
                // contact there looks like flailing.)
                hesitate[i] = P.bumpHesitate;
                if (this.crowded[i]! < P.overtakeCrowd) {
                  if (bump[i]! < 0.3 && this.bumpPairs.length < 512) this.bumpPairs.push(i, j);
                  bump[i] = Math.min(1, bump[i]! + closing * 1.2);
                  lookYaw[i] = Math.atan2(-wx, -wz);
                  lookT[i] = P.bumpLook;
                  bumps++;
                }
              }
            }
            continue;
          }
          if (seen >= cap) continue;
          seen++;
          {
            const rvx = vxi - vxj;
            const rvz = vzi - vzj;
            const a = rvx * rvx + rvz * rvz;
            if (a > 1e-6) {
              const b = wx * rvx + wz * rvz;
              const disc = b * b - a * (d2 - rs2);
              if (disc > 0) {
                const sq = Math.sqrt(disc);
                const tau = (b - sq) / a;
                if (tau > 0 && tau < P.ttcMax) {
                  // Pushing through: giving way less to people crossing or coming the other way
                  // (people on the move, who can make room; someone standing still is squeezed
                  // past, not walked into).
                  const wjx = nb[o + 5]!, wjz = nb[o + 6]!;
                  const yieldK = pushI && (wjx !== 0 || wjz !== 0) && wjx * dux + wjz * duz < 0.5 ? P.pushYield : 1;
                  const coef = (-P.ttcK * attn[i]! * yieldK * Math.exp(-tau * invT0) * (2 / tau + invT0)) / (a * tau * tau);
                  const ax = coef * (rvx - (b * rvx - a * wx) / sq);
                  const az = coef * (rvz - (b * rvz - a * wz) / sq);
                  fx += ax;
                  fz += az;
                  // Head-on (they come towards us, roughly against our heading): also step to
                  // the passing side, so both pick complementary sides instead of mirroring.
                  if (side !== 0 && hvx * vxj + hvz * vzj < -0.2 * hs && hvx * wx + hvz * wz > 0) {
                    const m = Math.sqrt(ax * ax + az * az) * P.passBias * side / hs;
                    fx -= hvz * m;
                    fz += hvx * m;
                  }
                }
              }
            }
          }
        }
      }
      // The player is a person too: anticipated, steered round, kept step space behind, and
      // never pushed (contact is all ours to resolve). Someone who bumps into them looks round.
      if (viewer && Math.abs(viewer.y - yi) < 1.6) {
        const wx = viewer.x - xi;
        const wz = viewer.z - zi;
        const d2 = wx * wx + wz * wz;
        if (d2 < sense2) {
          const pr = P.radius + this.playerR;
          const pvx = this.playerVX;
          const pvz = this.playerVZ;
          if (dvs > 1e-6) {
            const along = wx * dux + wz * duz;
            const lat = wz * dux - wx * duz;
            if (along > 0 && along < front && Math.abs(lat) < P.headwayLane + this.playerR - P.radius) {
              front = along;
              frontLat = lat;
              frontSpeed = Math.max(0, pvx * dux + pvz * duz);
              frontJ = -2;
            }
          }
          if (d2 < pr * pr) {
            const d = Math.sqrt(d2) || 1e-4;
            const qx = wx / d;
            const qz = wz / d;
            corrX -= qx * (pr - d);
            corrZ -= qz * (pr - d);
            const closing = (vxi - pvx) * qx + (vzi - pvz) * qz;
            if (closing > 0) {
              dvcx -= qx * closing;
              dvcz -= qz * closing;
              if (closing > P.bumpSpeed) {
                if (bump[i]! < 0.3 && this.bumpPairs.length < 512) this.bumpPairs.push(i, -2);
                bump[i] = Math.min(1, bump[i]! + closing * 1.2);
                lookYaw[i] = Math.atan2(-wx, -wz);
                lookT[i] = P.bumpLook;
                hesitate[i] = P.bumpHesitate;
                bumps++;
              }
            }
          } else {
            const rvx = vxi - pvx;
            const rvz = vzi - pvz;
            const a = rvx * rvx + rvz * rvz;
            if (a > 1e-6) {
              const b = wx * rvx + wz * rvz;
              const disc = b * b - a * (d2 - pr * pr);
              if (disc > 0) {
                const sq = Math.sqrt(disc);
                const tau = (b - sq) / a;
                if (tau > 0 && tau < P.ttcMax) {
                  const coef = (-P.ttcK * attn[i]! * Math.exp(-tau * invT0) * (2 / tau + invT0)) / (a * tau * tau);
                  fx += coef * (rvx - (b * rvx - a * wx) / sq);
                  fz += coef * (rvz - (b * rvz - a * wz) / sq);
                }
              }
            }
          }
        }
      }

      this.crowded[i] = Math.min(255, close);
      // Pushing through a jam (see pushAfter): the head of a jam, held up a while, or someone
      // right behind a person pushing through who is getting somewhere.
      if (pushI) this.pushT[i] = this.pushT[i]! - dt * s;
      else if (P.pushAfter > 0 && dvs > 1e-6 && state[i] === State.Moving) {
        const held = this.heldT[i]!;
        const after = P.pushAfter * (1.5 - this.assertive[i]!);
        const head = frontJ < 0 || front > P.pushFront;
        const wake = frontJ >= 0 && front < 1.2 && this.pushT[frontJ]! > 0 && frontSpeed > 0.1;
        // (Wedged for a long time, even among only a few: push all the same.)
        const packed = close >= P.pushCrowd || held >= 3 * after;
        if (packed && ((head && held >= after) || (wake && held >= 0.5))) {
          this.pushT[i] = P.pushSeconds;
          this.narrowT[i] = Math.max(this.narrowT[i]!, P.pushSeconds);
          this.narrowSide[i] = side < 0 ? -1 : 1;
          this.pushStarts.push(i);
        }
      }
      this.frontOf[i] = frontJ !== -1 ? frontJ : blockJ;
      this.frontD[i] = frontJ !== -1 ? front : blockJ !== -1 ? blockD : Infinity;
      if (narrowI) this.narrowT[i] = this.narrowT[i]! - dt * s;

      // Walking together (see groupGap): keep pace with the group, and walk abreast with room.
      if (mates > 0 && dvs > 1e-6 && state[i] === State.Moving) {
        const a = mAlong / mates; // > 0: the group is ahead
        let f = 1;
        if (a < -P.groupGap) f = Math.max(0.3, 1 + P.groupPace * (a + P.groupGap));
        else if (a > P.groupGap) f = Math.min(P.groupCatchUp, 1 + P.groupPace * (a - P.groupGap));
        if (f !== 1) {
          fx += (dvx * (f - 1)) / P.relaxTime;
          fz += (dvz * (f - 1)) / P.relaxTime;
        }
        const l = mLat / mates;
        if (close < P.overtakeCrowd && Math.abs(l) > P.groupSpread) {
          const m = Math.sign(l) * (Math.abs(l) - P.groupSpread) * 0.8 * dvs;
          // Right of the path is (-duz, dux).
          fx += -duz * m;
          fz += dux * m;
        }
      }

      // Finding a way through: look again every `wayEvery`, and turn towards the best heading
      // over `wayTurn`. Off the route (arriving, waiting), straighten up.
      if (wayGo) {
        this.wayT[i] = this.wayT[i]! - dt * s;
        if (this.wayT[i]! <= 0) {
          this.wayT[i] = P.wayEvery;
          const fov = close >= P.overtakeCrowd ? Math.min(P.wayFovCrowd, wayFovI) : wayFovI;
          this.legE = legOK ? le : 0;
          this.legRX = lrx;
          this.legRZ = lrz;
          this.limR = legOK ? this.edgeR[i]! - P.edgeKeep : Infinity;
          this.limL = legOK ? this.edgeL[i]! - P.edgeKeep : Infinity;
          const target = this.findWay(i, xi, yi, zi, baseX, baseZ, wayD, waySX, waySZ, nn, fov, viewer, wayFovI);
          this.wayOff[i] = this.wayOff[i]! + (target - this.wayOff[i]!) * Math.min(1, P.wayEvery / P.wayTurn);
        }
      } else if (this.wayOff[i] !== 0) {
        const w = this.wayOff[i]! * Math.max(0, 1 - (dt * s) / P.wayTurn);
        this.wayOff[i] = Math.abs(w) < 1e-3 ? 0 : w;
      }

      // Step space: no faster than the gap to the person ahead allows (re-aim the drive term).
      if (front < Infinity && dvs > 1e-6) {
        let cap = Math.max(P.creep, (front - P.headwayMin) / P.headwayPerSpeed);
        if (oncoming) cap = P.oncomingClose ? Infinity : Math.max(cap, frontSpeed);
        if (cap < dvs) {
          fx += (dux * cap - dvx) / P.relaxTime;
          fz += (duz * cap - dvz) / P.relaxTime;
          // Look for a way past: drift away from the side they're on (or to the passing side).
          if (P.overtake > 0 && !oncoming && close < P.overtakeCrowd) {
            const away = frontLat > 0.05 ? -1 : frontLat < -0.05 ? 1 : P.passSide || 1;
            const m = P.overtake * (dvs - cap) * away;
            // Right of the path is (-duz, dux).
            fx += -duz * m;
            fz += dux * m;
          }
        }
      }
      // Walls: soft push inside the wall zone (weaker while squeezing past a blockage).
      let wallScale = 1;
      if (this.squeeze[i]! > 0) {
        this.squeeze[i] = this.squeeze[i]! - dt * s;
        wallScale = P.squeezeWall;
      }
      if (narrowI) wallScale = P.squeezeWall;
      const wcell = wg.cellAt(xi, zi);
      let into = false;
      const dv = Math.hypot(dvx, dvz);
      for (let q = wg.cellStart[wcell]!; q < wg.cellStart[wcell + 1]!; q++) {
        const o = wg.items[q]! * 8;
        const ax0 = walls[o]!, ay0 = walls[o + 1]!, az0 = walls[o + 2]!;
        const ex = walls[o + 3]! - ax0, ez = walls[o + 5]! - az0;
        const len2 = ex * ex + ez * ez;
        const t = ((xi - ax0) * ex + (zi - az0) * ez) / len2;
        if (t < 0 || t > 1) continue;
        if (Math.abs(ay0 + t * (walls[o + 4]! - ay0) - yi) > 1.2) continue;
        const nx = walls[o + 6]!, nz = walls[o + 7]!;
        const d = (xi - ax0) * nx + (zi - az0) * nz;
        if (d >= 0 && d < P.wallZone) {
          const k = P.wallK * (1 - d / P.wallZone) * wallScale;
          fx += nx * k;
          fz += nz * k;
          // Wanting to go on into it, not along it.
          if (dvx * nx + dvz * nz < -0.5 * dv) into = true;
        }
      }
      // Pressing into it, held up: look for the way (see wallLost) once, until they come off it.
      if (!into) this.intoWall[i] = 0;
      else if (this.intoWall[i] === 0 && this.heldT[i]! > P.wallLost && state[i] === State.Moving) this.intoWall[i] = 1;

      // The edge of the floor (see edgeKeep): kept off like a wall, from either side. The edge of a
      // space the route doesn't use stops pushing once they're stuck, as it stops being a limit.
      if (legOK) {
        const hard = this.edgeHard[i]!;
        const stuck = this.heldT[i]! >= P.spaceStuck;
        const toR = stuck && hard & 4 && !(hard & 1) ? Infinity : this.edgeR[i]! - P.edgeKeep - le;
        if (toR < P.edgeZone) {
          const k = P.wallK * Math.min(2, 1 - toR / P.edgeZone);
          fx -= lrx * k;
          fz -= lrz * k;
        }
        const toL = stuck && hard & 8 && !(hard & 2) ? Infinity : this.edgeL[i]! - P.edgeKeep + le;
        if (toL < P.edgeZone) {
          const k = P.wallK * Math.min(2, 1 - toL / P.edgeZone);
          fx += lrx * k;
          fz += lrz * k;
        }
      }

      // Glance at the player when close and roughly facing them (unless reacting to a bump).
      if (lookT[i]! <= 0) {
        lookYaw[i] = NaN;
        if (viewer && this.glancePlayer && i % 3 !== 0) {
          const gx = viewer.x - xi;
          const gz = viewer.z - zi;
          const g2 = gx * gx + gz * gz;
          if (g2 < glance2 && g2 > 0.25 && Math.abs(viewer.y - yi) < 2 && gx * vxi + gz * vzi >= -0.1 * Math.sqrt(g2)) {
            // Only if they can see the player: no glancing through a wall.
            const ne = edgesNear(this.nav, xi, yi, zi, Math.sqrt(g2) + 0.5, this.edgeBuf, this.edgeStamp, ++this.edgeMark);
            if (clearOfEdges(this.nav, this.edgeBuf, ne, xi, zi, viewer.x, viewer.z) && !this.sightBlock?.(xi, yi, zi, viewer.x, viewer.z)) lookYaw[i] = Math.atan2(-gx, -gz);
          }
        }
      }
      const f = Math.hypot(fx, fz);
      if (f > P.maxAccel) {
        fx *= P.maxAccel / f;
        fz *= P.maxAccel / f;
      }
      ax[i] = fx;
      az[i] = fz;
      cx[i] = corrX;
      cz[i] = corrZ;
      this.ox[i] = oppX;
      this.oz[i] = oppZ;
      // Remember where this NPC wants to go (unit), for bracing against being pushed back.
      const dl = Math.hypot(dvx, dvz);
      this.wantX[i] = dl > 1e-6 ? dvx / dl : 0;
      this.wantZ[i] = dl > 1e-6 ? dvz / dl : 0;
      if (this.active[i]) {
        nb[nbAt[i]! + 5] = this.wantX[i]!;
        nb[nbAt[i]! + 6] = this.wantZ[i]!;
      }
      ux[i] = dvcx;
      uz[i] = dvcz;
    }

    // ---- Pass 2: integrate, then enforce walls and find the floor.
    const out = this.tmp;
    const decay1 = Math.exp(-dt / 0.45);
    const decay4 = Math.exp((-dt * 4) / 0.45);
    const poseRate = dt / 0.7; // about 0.7 s to sit down or stand up
    for (let i = 0; i < n; i++) {
      if (!this.active[i]) continue;
      if (pinned[i]) {
        // Ease onto the slot, then sit or stand.
        const k = Math.min(1, dt * 4);
        px[i] = px[i]! + (this.pinX[i]! - px[i]!) * k;
        pz[i] = pz[i]! + (this.pinZ[i]! - pz[i]!) * k;
        py[i] = py[i]! + (this.pinY[i]! - py[i]!) * k;
        vx[i] = vz[i] = 0;
        const target = this.poseTarget[i]!;
        const pose = this.pose[i]!;
        this.pose[i] = target === 1 ? Math.min(1, pose + poseRate) : Math.max(0, pose - poseRate);
        // Looking at something (see lookAt), for as long as asked.
        if (lookT[i]! > 0) {
          lookT[i] = lookT[i]! - dt;
          if (lookT[i]! <= 0) lookYaw[i] = NaN;
        }
        // Stood up after unpin(): carry on as a normal agent.
        if (target === 2 && this.pose[i]! <= 0) {
          pinned[i] = 0;
          this.poseTarget[i] = 0;
          this.facing[i] = NaN;
        }
        bump[i] = 0;
        continue;
      }
      // Far NPCs (stride 4) move only on their own ticks, with a 4x step.
      const far = stride[i]! >= 4;
      if (far && (tick + i) % 4 !== 0) continue;
      const sdt = far ? dt * 4 : dt;
      bump[i] = bump[i]! * (far ? decay4 : decay1);
      if (lookT[i]! > 0) lookT[i] = lookT[i]! - sdt;
      if (hesitate[i]! > 0) hesitate[i] = hesitate[i]! - sdt;
      const hurrying = this.hurryT[i]! > 0;
      if (hurrying) this.hurryT[i] = this.hurryT[i]! - sdt;
      let nvx = vx[i]! + ux[i]! + ax[i]! * sdt;
      let nvz = vz[i]! + uz[i]! + az[i]! * sdt;
      ux[i] = uz[i] = 0;
      const vmax = speed[i]! * P.overspeed * (hurrying ? this.hurryK[i]! : 1);
      const v = Math.hypot(nvx, nvz);
      if (v > vmax) {
        nvx *= vmax / v;
        nvz *= vmax / v;
      } else if (state[i] !== State.Moving && v < 0.02) {
        nvx = nvz = 0;
      }
      // Brace: people don't get carried backwards by a crowd coming the other way; they hold
      // their ground and give way sideways. Motion against the desired direction is capped.
      let oxi = this.ox[i]!;
      let ozi = this.oz[i]!;
      if (P.brace > 0 && state[i] === State.Moving) {
        const wx = this.wantX[i]!;
        const wz = this.wantZ[i]!;
        const back = nvx * wx + nvz * wz + P.brace;
        if (back < 0) {
          nvx -= wx * back;
          nvz -= wz * back;
        }
        // Contact with people coming the other way may not carry us backwards either.
        const cb = oxi * wx + ozi * wz + P.brace * sdt;
        if (cb < 0) {
          oxi -= wx * cb;
          ozi -= wz * cb;
        }
      }
      let x = px[i]! + nvx * sdt + cx[i]! + oxi;
      let z = pz[i]! + nvz * sdt + cz[i]! + ozi;
      cx[i] = cz[i] = 0;
      this.ox[i] = this.oz[i] = 0;
      const y = py[i]!;

      // The edge of the floor (see edgeKeep): nobody gets pushed over it either. Someone already
      // past it may only move back.
      if (state[i] === State.Moving && pathIdx[i]! > 0 && (this.edgeR[i] !== Infinity || this.edgeL[i] !== Infinity)) {
        const o = i * MAX_CORNERS * 3 + pathIdx[i]! * 3;
        const o0 = o - 3;
        const lx = path[o]! - path[o0]!;
        const lz = path[o + 2]! - path[o0 + 2]!;
        const ll = Math.hypot(lx, lz);
        if (ll > 0.3) {
          const rx = -lz / ll;
          const rz = lx / ll;
          const e0 = (px[i]! - path[o0]!) * rx + (pz[i]! - path[o0 + 2]!) * rz;
          const e1 = (x - path[o0]!) * rx + (z - path[o0 + 2]!) * rz;
          // A space the route doesn't use is a hard limit only while not stuck: someone trapped in a
          // pocket (a door recess, a corner) may use its mouth to get out, and the self-check walks
          // them out of it again.
          const h = this.edgeHard[i]!;
          const free = this.heldT[i]! < P.spaceStuck;
          const limR = h & 1 || (h & 4 && free) ? this.edgeR[i]! - P.edgeKeep : Infinity;
          const limL = h & 2 || (h & 8 && free) ? -(this.edgeL[i]! - P.edgeKeep) : -Infinity;
          let ec = e1;
          if (e1 > limR && e1 > e0) ec = Math.max(limR, e0);
          else if (e1 < limL && e1 < e0) ec = Math.min(limL, e0);
          if (ec !== e1) {
            x += rx * (ec - e1);
            z += rz * (ec - e1);
            const vn = nvx * rx + nvz * rz;
            if (ec < e1 ? vn > 0 : vn < 0) {
              nvx -= vn * rx;
              nvz -= vn * rz;
            }
          }
        }
      }
      // Hard wall limit: never end a tick outside the walkable area. A squeezing NPC may slip
      // round a wall's end (within 0.15 m of a navmesh vertex), where half-plane limits of two
      // edges meeting at a convex corner can otherwise pin it; the floor check below still
      // keeps it on the navmesh.
      // Only walls just crossed: a wall more than 0.5 m "behind" belongs to the far side of an
      // obstacle, and must not pull the NPC through it. With more than one crossed (the corner of
      // an obstacle, or both sides of one thinner than 0.5 m, such as a lamp post), the shallowest
      // first; then none lying behind one already used (the other face at a convex corner, the far
      // side of a thin obstacle), which would push them sideways or through it.
      const squeezing = this.squeeze[i]! > 0;
      const wcell = wg.cellAt(x, z);
      const hitO = this.hitO;
      const hitD = this.hitD;
      let nHit = 0;
      for (let q = wg.cellStart[wcell]!; q < wg.cellStart[wcell + 1]!; q++) {
        const o = wg.items[q]! * 8;
        const ax0 = walls[o]!, ay0 = walls[o + 1]!, az0 = walls[o + 2]!;
        const ex = walls[o + 3]! - ax0, ez = walls[o + 5]! - az0;
        const len2 = ex * ex + ez * ez;
        const t = ((x - ax0) * ex + (z - az0) * ez) / len2;
        if (t < 0 || t > 1) continue;
        if (squeezing) {
          const len = Math.sqrt(len2);
          if (t * len < 0.15 || (1 - t) * len < 0.15) continue;
        }
        if (Math.abs(ay0 + t * (walls[o + 4]! - ay0) - y) > 1.2) continue;
        const d = (x - ax0) * walls[o + 6]! + (z - az0) * walls[o + 7]!;
        if (d < 0 && d > -0.5 && nHit < hitO.length) {
          // Kept in order, shallowest first.
          let j = nHit++;
          while (j > 0 && hitD[j - 1]! < d) {
            hitO[j] = hitO[j - 1]!;
            hitD[j] = hitD[j - 1]!;
            j--;
          }
          hitO[j] = o;
          hitD[j] = d;
        }
      }
      for (let h = 0; h < nHit; h++) {
        const o = hitO[h]!;
        const ax0 = walls[o]!, az0 = walls[o + 2]!;
        const nx = walls[o + 6]!, nz = walls[o + 7]!;
        let d = hitD[h]!;
        if (h > 0) {
          const mx = (ax0 + walls[o + 3]!) / 2;
          const mz = (az0 + walls[o + 5]!) / 2;
          let behind = false;
          for (let u = 0; u < h && !behind; u++) {
            const a = hitO[u]!;
            if (a < 0) continue;
            behind = (mx - walls[a]!) * walls[a + 6]! + (mz - walls[a + 2]!) * walls[a + 7]! < -1e-3;
          }
          if (behind) {
            hitO[h] = -1;
            continue;
          }
          d = (x - ax0) * nx + (z - az0) * nz;
          if (!(d < 0)) continue;
        }
        x -= d * nx;
        z -= d * nz;
        const vn = nvx * nx + nvz * nz;
        if (vn < 0) {
          nvx -= vn * nx;
          nvz -= vn * nz;
        }
      }
      // Temporary walls (locked doors): never cross one this tick, from either side.
      const bl = this.blockers;
      for (let o = 0; o < bl.length; o += 8) {
        const bx0 = bl[o]!, by0 = bl[o + 1]!, bz0 = bl[o + 2]!;
        if (Math.abs(by0 - y) > 1.2) continue;
        const ex = bl[o + 3]! - bx0, ez = bl[o + 5]! - bz0;
        const t = ((x - bx0) * ex + (z - bz0) * ez) / (ex * ex + ez * ez);
        if (t < -0.05 || t > 1.05) continue;
        const nx = bl[o + 6]!, nz = bl[o + 7]!;
        const d = (x - bx0) * nx + (z - bz0) * nz;
        const d0 = (px[i]! - bx0) * nx + (pz[i]! - bz0) * nz;
        if (d0 >= 0 !== d >= 0) {
          const target = d0 >= 0 ? 0.02 : -0.02;
          x += (target - d) * nx;
          z += (target - d) * nz;
          const vn = nvx * nx + nvz * nz;
          nvx -= vn * nx;
          nvz -= vn * nz;
        }
      }
      // Vehicles: never inside one; pushed out the shortest way (a backstop: drivers stop for
      // people, and people wait at the kerb for a gap).
      const near = this.moverCount ? this.moverCells.get(moverKey(Math.floor(x / MOVER_CELL), Math.floor(z / MOVER_CELL))) : undefined;
      if (near) for (const k of near) {
        const m = this.movers;
        const o = k * MOVER_FLOATS;
        const dx = x - m[o]!;
        const dz = z - m[o + 2]!;
        const hl = m[o + 5]! + P.radius;
        const hw = m[o + 6]! + P.radius;
        if (dx * dx + dz * dz > hl * hl + hw * hw || Math.abs(m[o + 1]! - y) > 1.5) continue;
        const hx = m[o + 3]!;
        const hz = m[o + 4]!;
        const a = dx * hx + dz * hz;
        const l = dx * -hz + dz * hx;
        const pa = hl - Math.abs(a);
        const pl = hw - Math.abs(l);
        if (pa <= 0 || pl <= 0) continue;
        let nx: number;
        let nz: number;
        let depth: number;
        if (pl < pa) {
          nx = -hz * Math.sign(l || 1);
          nz = hx * Math.sign(l || 1);
          depth = pl;
        } else {
          nx = hx * Math.sign(a || 1);
          nz = hz * Math.sign(a || 1);
          depth = pa;
        }
        x += nx * depth;
        z += nz * depth;
        const vn = nvx * nx + nvz * nz;
        if (vn < 0) {
          nvx -= vn * nx;
          nvz -= vn * nz;
        }
      }
      // Waiting at the kerb, or at a crossing that says wait: not pushed off it by the people behind.
      // (Not off the pavement, where the cars pass close; along the kerb, or back up, is all right.
      // Someone already further out than the gutter goes on across.)
      if ((this.kerbHeld[i] || (this.redGap[i] === 0 && this.lightSaysWait(x, z))) && this.onRoad(x, y, z)) {
        const was = this.kerbDepth(px[i]!, pz[i]!);
        if (was < KERB_EDGE && this.kerbDepth(x, z) > 0 && this.kerbDepth(x, z) >= was) {
          x = px[i]!;
          z = pz[i]!;
          nvx = nvz = 0;
        }
      }
      // Floor height: try the last triangle, then search nearby.
      let t = this.tri[i]!;
      let fy = t >= 0 ? triHeight(this.nav, t, x, z) : NaN;
      if (Number.isNaN(fy) || Math.abs(fy - y) > P.floorStep) {
        t = findFloor(this.nav, x, z, y, P.floorStep, out);
        if (t >= 0) {
          fy = out[0]!;
          this.tri[i] = t;
        }
      }
      if (t < 0) {
        // Off the floor (squeezed past a corner): stay put this tick.
        x = px[i]!;
        z = pz[i]!;
        fy = y;
      }
      px[i] = x;
      pz[i] = z;
      py[i] = fy;
      vx[i] = nvx;
      vz[i] = nvz;
    }
    stats.bumps = bumps / 2; // each bump is felt by both people
    return stats;
  }

  /**
   * Finding a way through (see `wayHorizon`). The heading, as an angle from the route direction
   * (bx, bz), that leaves this NPC nearest the point `reach` metres along it, after walking as
   * far as they could that way before running into someone or a wall; from where they'd end
   * up, they must still see (sx, sz), the point on their way to the next waypoint. 0 when
   * nobody is in the way. Headings are tried every `span`/6 rad, out to `fov` either side.
   */
  private findWay(i: number, xi: number, yi: number, zi: number, bx: number, bz: number, reach: number, sx: number, sz: number, nn: number, fov: number, viewer: Vec3 | null, span: number): number {
    const v0 = Math.hypot(bx, bz);
    if (v0 < 0.05 || reach < 0.5) return 0;
    const ux = bx / v0;
    const uz = bz / v0;
    const f0 = this.freeAmong(xi, yi, zi, ux, uz, v0, reach, nn, viewer);
    if (f0 >= reach - 1e-3) return 0;
    const gx = xi + ux * reach;
    const gz = zi + uz * reach;
    const ne = edgesNear(this.nav, xi, yi, zi, reach, this.edgeBuf, this.edgeStamp, ++this.edgeMark);
    const prev = this.wayOff[i]!;
    const K = 6;
    const step = span / K;
    // The three best headings: score, angle, end point.
    const top = this.wayTop;
    top.fill(Infinity, 0, 3);
    for (let k = -K; k <= K; k++) {
      const a = k * step;
      if (Math.abs(a) > fov + 1e-6) continue;
      const co = Math.cos(a);
      const so = Math.sin(a);
      const cx = ux * co - uz * so;
      const cz = ux * so + uz * co;
      let f = k === 0 ? f0 : this.freeAmong(xi, yi, zi, cx, cz, v0, reach, nn, viewer);
      if (f > 0) f = rayToEdges(this.nav, this.edgeBuf, ne, xi, zi, cx, cz, f);
      // ...nor over the edge of the floor beside the route.
      const lat = cx * this.legRX + cz * this.legRZ;
      if (lat > 1e-3) f = Math.min(f, Math.max(0, (this.limR - this.legE) / lat));
      else if (lat < -1e-3) f = Math.min(f, Math.max(0, (this.limL + this.legE) / -lat));
      const ex = xi + cx * f;
      const ez = zi + cz * f;
      // Nearest the goal point, with a slight preference for the heading they already have.
      const score = Math.hypot(gx - ex, gz - ez) + 0.15 * Math.abs(a - prev);
      for (let r = 0; r < 3; r++) {
        if (score >= top[r]!) continue;
        for (let q = 2; q > r; q--) {
          top[q] = top[q - 1]!;
          top[3 + q] = top[3 + q - 1]!;
          top[6 + q * 2] = top[6 + (q - 1) * 2]!;
          top[7 + q * 2] = top[7 + (q - 1) * 2]!;
        }
        top[r] = score;
        top[3 + r] = a;
        top[6 + r * 2] = ex;
        top[7 + r * 2] = ez;
        break;
      }
    }
    for (let r = 0; r < 3; r++) {
      if (top[r] === Infinity) break;
      if (clearOfEdges(this.nav, this.edgeBuf, ne, top[6 + r * 2]!, top[7 + r * 2]!, sx, sz)) return top[3 + r]!;
    }
    return 0;
  }

  /**
   * How far an NPC at (xi, zi) walking at speed v0 in direction (cx, cz) could go before running
   * into one of the `nn` neighbours collected this tick (or the player), all carrying on at their
   * current velocities; up to `max`. 0 if they're already pressed against someone that way.
   */
  private freeAmong(xi: number, yi: number, zi: number, cx: number, cz: number, v0: number, max: number, nn: number, viewer: Vec3 | null): number {
    const P = this.p;
    const px = this.px;
    const pz = this.pz;
    const vx = this.vx;
    const vz = this.vz;
    const wvx = v0 * cx;
    const wvz = v0 * cz;
    let best = max;
    for (let q = 0; q <= nn; q++) {
      let wx: number, wz: number, ovx: number, ovz: number, rs: number;
      if (q < nn) {
        const j = this.nbr[q]!;
        wx = px[j]! - xi;
        wz = pz[j]! - zi;
        ovx = vx[j]!;
        ovz = vz[j]!;
        rs = 2 * P.radius;
      } else {
        if (!viewer || Math.abs(viewer.y - yi) > 1.6) break;
        wx = viewer.x - xi;
        wz = viewer.z - zi;
        ovx = this.playerVX;
        ovz = this.playerVZ;
        rs = P.radius + this.playerR;
      }
      const rvx = wvx - ovx;
      const rvz = wvz - ovz;
      const b = wx * rvx + wz * rvz;
      if (b <= 0) continue; // not closing in on them
      const c = wx * wx + wz * wz - rs * rs;
      if (c <= 0) return 0; // touching, and pressing on into them
      const a = rvx * rvx + rvz * rvz;
      const disc = b * b - a * c;
      if (disc <= 0) continue;
      const f = (v0 * (b - Math.sqrt(disc))) / a;
      if (f < best) best = f;
    }
    return best;
  }

  /**
   * Works out the gate of NPC i's corner k (see gateMax): from the corner, outward from the
   * turn across free floor to the wall (or gateMax), and no further than the spaces its route
   * may use. Straight-through corners, the last corner and very sharp turns get none.
   */
  private setGate(i: number, k: number): void {
    this.gateK[i] = k;
    const g = i * GATE;
    const gate = this.gate;
    gate[g + 2] = 0;
    const P = this.p;
    const last = this.pathLen[i]! - 1;
    if (P.gateMax <= 0 || k <= 0 || k >= last) return;
    const path = this.path;
    const o = i * MAX_CORNERS * 3 + k * 3;
    const cx = path[o]!, cy = path[o + 1]!, cz = path[o + 2]!;
    let ax = cx - path[o - 3]!;
    let az = cz - path[o - 1]!;
    let bx = path[o + 3]! - cx;
    let bz = path[o + 5]! - cz;
    const la = Math.hypot(ax, az);
    const lb = Math.hypot(bx, bz);
    if (la < 1e-3 || lb < 1e-3) return;
    ax /= la;
    az /= la;
    bx /= lb;
    bz /= lb;
    if (ax * bx + az * bz < -0.85) return; // a hairpin (a switchback landing): its own rules
    let ox = ax - bx;
    let oz = az - bz;
    const lo = Math.hypot(ox, oz);
    if (lo < 0.25) return; // nearly straight
    ox /= lo;
    oz /= lo;
    // Across the incoming leg: how far outward the gate goes for each metre across the way.
    const dot = ox * ax + oz * az;
    let nx = ox - dot * ax;
    let nz = oz - dot * az;
    const nl = Math.hypot(nx, nz);
    if (nl < 0.3) return;
    nx /= nl;
    nz /= nl;
    // The gate's normal towards the next leg.
    const db = bx * ox + bz * oz;
    let mx = bx - db * ox;
    let mz = bz - db * oz;
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-3) return;
    mx /= ml;
    mz /= ml;
    const reach = P.gateMax + P.gateMargin + 0.5;
    const ne = edgesNear(this.nav, cx, cy, cz, reach, this.edgeBuf, this.edgeStamp, ++this.edgeMark);
    let w = Math.min(P.gateMax, rayToEdges(this.nav, this.edgeBuf, ne, cx, cz, ox, oz, reach) - P.gateMargin);
    // Not into a space the route doesn't use (a doorway beside the turn, say), and not through
    // anyone standing across it: a gate is only the floor a person can walk through.
    const sm = this.nav.spaces;
    for (let d = 0.25; d <= w; d += 0.25) {
      const qx = cx + ox * d;
      const qz = cz + oz * d;
      if ((sm && !this.permitted(i, spaceAt(sm, qx, cy + 0.1, qz))) || this.standingAt(i, qx, cy, qz, 0.5)) {
        w = d - 0.45;
        break;
      }
    }
    if (w < 0.3) return;
    // Something solid between this NPC and where it would aim on the gate (a desk, a corner of
    // the room, people standing in the way): take the tight line round the corner this time, as
    // people do.
    {
      const px = this.px[i]!, pz = this.pz[i]!;
      const lat = (px - cx) * nx + (pz - cz) * nz;
      const sg = Math.min(w, Math.max(0, lat / nl));
      const tx = cx + ox * sg;
      const tz = cz + oz * sg;
      const d = Math.hypot(tx - px, tz - pz);
      if (sg > 0.05 && d < 6) {
        const ne2 = edgesNear(this.nav, px, this.py[i]!, pz, d + 0.5, this.edgeBuf, this.edgeStamp, ++this.edgeMark);
        if (!clearOfEdges(this.nav, this.edgeBuf, ne2, px, pz, tx, tz)) return;
        // ...or people standing still on that line (a group stood across the way).
        for (let q = 0.4; q < d; q += 0.3) {
          if (this.standingAt(i, px + ((tx - px) * q) / d, this.py[i]!, pz + ((tz - pz) * q) / d, 0.45)) return;
        }
      }
    }
    gate[g] = ox;
    gate[g + 1] = oz;
    gate[g + 2] = w;
    gate[g + 3] = mx;
    gate[g + 4] = mz;
    gate[g + 5] = nx;
    gate[g + 6] = nz;
    gate[g + 7] = nl;
  }

  /** Whether the straight line from (x, z) to (tx, tz) at about height y stays on the walkable floor. */
  private inSight(x: number, y: number, z: number, tx: number, tz: number): boolean {
    let d = Math.hypot(tx - x, tz - z);
    // Corners sit on the very end of a wall or jamb: a line to one grazes that wall. Look at a
    // point just short of it instead.
    if (d > 1e-3) {
      const cut = Math.min(0.3, d * 0.5) / d;
      tx -= (tx - x) * cut;
      tz -= (tz - z) * cut;
      d -= d * cut;
    }
    const ne = edgesNear(this.nav, x, y, z, d + 0.5, this.edgeBuf, this.edgeStamp, ++this.edgeMark);
    // Off the floor only through an edge it really crosses, to more than a few centimetres
    // beyond: a line running along a wall (a route leg beside a desk, say) grazes it, and that's
    // not out of sight. One that starts on an edge (someone pressed against a door jamb) is out of
    // sight if it runs more than a few centimetres behind that edge while still alongside it (the
    // jamb in the way of a corner round it), not if it only clips its end (heading straight on
    // through the doorway).
    const w = this.nav.walls;
    const eps = 0.05;
    for (let q = 0; q < ne; q++) {
      const o = this.edgeBuf[q]! * 8;
      const ax = w[o]!, az = w[o + 2]!;
      const nx = w[o + 6]!, nz = w[o + 7]!; // towards the floor
      const d0 = (x - ax) * nx + (z - az) * nz;
      const d1 = (tx - ax) * nx + (tz - az) * nz;
      if (d0 < -eps || d1 > -eps) continue;
      const ex = w[o + 3]! - ax, ez = w[o + 5]! - az;
      const ee = ex * ex + ez * ez;
      if (d0 >= eps) {
        const f = d0 / (d0 - d1);
        const sAlong = ((x + (tx - x) * f - ax) * ex + (z + (tz - z) * f - az) * ez) / ee;
        if (sAlong >= 0 && sAlong <= 1) return false;
        continue;
      }
      // On the edge: not at (or past) either end of it, where the line goes round the end, not
      // through it; then how far behind it the line is where it stops being alongside it (the
      // depth grows along the line, so that's the deepest).
      const len = Math.sqrt(ee);
      const s0 = ((x - ax) * ex + (z - az) * ez) / ee;
      if (s0 * len < eps || (1 - s0) * len < eps) continue;
      const s1 = ((tx - ax) * ex + (tz - az) * ez) / ee;
      const u1 = Math.abs(s1 - s0) > 1e-9 ? Math.min(1, ((s1 > s0 ? 1 : 0) - s0) / (s1 - s0)) : 1;
      if (d0 + (d1 - d0) * u1 < -eps) return false;
    }
    return true;
  }

  /** Whether anyone but `self` stands still (pinned and solid, or with nowhere to go) within r of a point. */
  private standingAt(self: number, x: number, y: number, z: number, r: number): boolean {
    const g = this.grid;
    const c0 = g.col(x);
    const r0 = g.row(z);
    const r2 = r * r;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const c = c0 + dc;
        const rr = r0 + dr;
        if (c < 0 || rr < 0 || c >= g.cols || rr >= g.rows) continue;
        const cell = rr * g.cols + c;
        for (let q = g.cellStart[cell]!; q < g.cellStart[cell + 1]!; q++) {
          const j = g.sorted[q]!;
          if (j === self || (this.pinned[j] ? !this.solid[j] : this.state[j] !== State.Idle)) continue;
          const dx = this.px[j]! - x;
          const dz = this.pz[j]! - z;
          if (dx * dx + dz * dz < r2 && Math.abs(this.py[j]! - y) < 1.2) return true;
        }
      }
    }
    return false;
  }

  /** Whether a space the route of NPC `i` may use: open floor, unknown, or on its route. */
  private permitted(i: number, sp: number): boolean {
    if (sp < 0 || !this.exclusive[sp]) return true;
    const n = this.routeN[i]!;
    if (n === 255) return true;
    const base = i * MAX_ROUTE_SPACES;
    for (let k = 0; k < n; k++) if (this.routeSp[base + k] === sp) return true;
    return false;
  }

  /**
   * Records the spaces the route of NPC `i` (its `n` corners) passes through, sampled every
   * 0.25 m, plus the one it stands in. Off-route spaces are then kept off like walls.
   */
  private routeSpaces(i: number, n: number): void {
    const sm = this.nav.spaces;
    if (!sm) return;
    const base = i * MAX_ROUTE_SPACES;
    const path = this.path;
    const pb = i * MAX_CORNERS * 3;
    let count = 0;
    const add = (sp: number): boolean => {
      if (sp < 0) return true;
      for (let k = 0; k < count; k++) if (this.routeSp[base + k] === sp) return true;
      if (count === MAX_ROUTE_SPACES) return false;
      this.routeSp[base + count++] = sp;
      return true;
    };
    let ok = add(spaceAt(sm, this.px[i]!, this.py[i]!, this.pz[i]!));
    for (let c = 0; ok && c < n - 1; c++) {
      const o = pb + c * 3;
      const x0 = path[o]!, y0 = path[o + 1]!, z0 = path[o + 2]!;
      const dx = path[o + 3]! - x0, dy = path[o + 4]! - y0, dz = path[o + 5]! - z0;
      const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / 0.25));
      for (let k = 0; ok && k <= steps; k++) {
        const f = k / steps;
        const x = x0 + dx * f;
        const z = z0 + dz * f;
        if (findFloor(this.nav, x, z, y0 + dy * f, 1, this.tmp) < 0) continue;
        ok = add(spaceAt(sm, x, this.tmp[0]!, z));
      }
    }
    this.routeN[i] = ok ? count : 255;
  }

  /** Whether sloped floor (stairs, a ramp) or a boundary between spaces lies within about `r` of (x, z). */
  private nearFeature(x: number, z: number, r: number): boolean {
    const g = this.nav.triGrid;
    const c0 = Math.max(0, g.col(x - r));
    const c1 = Math.min(g.cols - 1, g.col(x + r));
    const r0 = Math.max(0, g.row(z - r));
    const r1 = Math.min(g.rows - 1, g.row(z + r));
    for (let row = r0; row <= r1; row++) for (let c = c0; c <= c1; c++) if (this.featureCells[row * g.cols + c]) return true;
    return false;
  }

  /**
   * The edge of the floor (see `edgeKeep`): how far to one side (sx, sz) of the route leg
   * through (x0, z0) along (lx, lz), abeam of NPC `i`, the floor stays level with the route
   * there and in spaces the route uses; the distance from the leg line to where a different
   * surface starts (a flight of stairs, a ramp: the floor keeps rising or falling beyond it, not a
   * ripple; on a level leg only) or a space the route doesn't use begins, looking from
   * `ahead` metres further along the leg. Surfaces at the heights of the flights the route comes
   * off or takes next (`edgeLo1`..`edgeHi2`) don't count: only a surface the route doesn't use is
   * an edge. Infinity if a wall or a drop comes first, or nothing within `reach`.
   */
  private surfaceEdge(i: number, x0: number, z0: number, lx: number, lz: number, sx: number, sz: number, reach: number, ahead: number): number {
    const nav = this.nav;
    const tmp = this.tmp;
    const a = (this.px[i]! - x0) * lx + (this.pz[i]! - z0) * lz + ahead;
    const bx = x0 + lx * a;
    const bz = z0 + lz * a;
    if (findFloor(nav, bx, bz, this.py[i]!, 1, tmp) < 0) return Infinity;
    const ref = tmp[0]!;
    const TOL = 0.06;
    let prev = 0;
    const sm = nav.spaces;
    this.edgeWasLevel = false;
    for (let d = 0.15; d <= reach + 1e-6; d += 0.15) {
      if (findFloor(nav, bx + sx * d, bz + sz * d, ref, 0.9, tmp) < 0) return Infinity;
      const h = tmp[0]!;
      // A space the route doesn't use (someone else's room, a doorway, another staircase).
      if (sm && this.p.spaceEdges && !this.permitted(i, spaceAt(sm, bx + sx * d, h, bz + sz * d))) {
        const m = (prev + d) / 2;
        const ok = findFloor(nav, bx + sx * m, bz + sz * m, ref, 0.9, tmp) >= 0 && this.permitted(i, spaceAt(sm, bx + sx * m, tmp[0]!, bz + sz * m));
        return ok ? (m + d) / 2 : (prev + m) / 2;
      }
      if (this.edgeLevel && Math.abs(h - ref) > TOL && !(h >= this.edgeLo1 && h <= this.edgeHi1) && !(h >= this.edgeLo2 && h <= this.edgeHi2)) {
        // A change of level, not a ripple: still further off 0.3 m on.
        if (findFloor(nav, bx + sx * (d + 0.3), bz + sz * (d + 0.3), ref, 1.2, tmp) < 0 || Math.abs(tmp[0]! - ref) < 0.15) {
          prev = d;
          continue;
        }
        // Halve the step once to place the edge within a few centimetres.
        this.edgeWasLevel = true;
        const m = (prev + d) / 2;
        const level = findFloor(nav, bx + sx * m, bz + sz * m, ref, 0.9, tmp) >= 0 && Math.abs(tmp[0]! - ref) <= TOL;
        return level ? (m + d) / 2 : (prev + m) / 2;
      }
      prev = d;
    }
    return Infinity;
  }

  write(out: Float32Array, rows?: Int32Array): number {
    const active = this.active;
    let k = 0;
    for (let i = 0, o = 0; i < this.count; i++) {
      if (!active[i]) continue;
      if (rows) rows[k] = i;
      k++;
      out[o++] = this.px[i]!;
      out[o++] = this.py[i]!;
      out[o++] = this.pz[i]!;
      out[o++] = this.vx[i]!;
      out[o++] = this.vz[i]!;
      out[o++] = this.bump[i]!;
      out[o++] = this.lookYaw[i]!;
      out[o++] = this.pose[i]!;
      // Squeezing past: shoulders turned to the person being passed, walking half sideways.
      const vxi = this.vx[i]!;
      const vzi = this.vz[i]!;
      out[o++] =
        this.narrowT[i]! > 0 && vxi * vxi + vzi * vzi > 0.01 ? Math.atan2(-vxi, -vzi) + this.narrowSide[i]! * 1.1 : this.facing[i]!;
      o += 2; // record id and gesture: filled in by the simulation
    }
    return k;
  }

  dispose(): void {
    this.count = 0;
  }
}
