import type { Vec3 } from '../core/math';

export type CrowdKind = 'crowdline' | 'detour';

export interface CrowdStats {
  /** Path requests answered this tick. */
  paths: number;
  /** Path requests still waiting. */
  queued: number;
  /** Agents that recomputed steering this tick (after simulation LOD). */
  steered: number;
  /** Bumps between NPCs this tick. */
  bumps: number;
}

/**
 * A crowd steering backend. Behaviour code (who goes where) talks to this interface, so the
 * steering can be swapped and compared.
 */
export interface CrowdBackend {
  readonly kind: CrowdKind;
  readonly count: number;
  /** Most agents this backend supports. */
  readonly maxCount: number;
  add(p: Vec3, speed: number): void;
  /** Removes the last `k` agents. */
  removeLast(k: number): void;
  /** Optional: make room for `n` agents up front (one allocation instead of repeated growth). */
  reserve?(n: number): void;
  /** Hold an agent at a slot (facing `yaw`, seated if `sit`). */
  pin(i: number, p: Vec3, yaw: number, sit: boolean): void;
  /** Release a pinned agent (it stands up first if seated). */
  unpin(i: number): void;
  isPinned(i: number): boolean;
  /** Move an agent instantly, standing, with no destination. */
  teleport(i: number, p: Vec3): void;
  /**
   * Optional: take an agent out of the world (not steered, not a neighbour, not in snapshots)
   * or bring it back. Population LOD uses this for NPCs without a physical body. Backends
   * without it keep every agent in the world.
   */
  setActive?(i: number, on: boolean): void;
  isActive?(i: number): boolean;
  /** Optional: the last route request couldn't reach its destination (e.g. a locked door). */
  destinationUnreachable?(i: number): boolean;
  /** Optional: visit every agent within r of a point (same storey). */
  forEachNear?(x: number, y: number, z: number, r: number, fn: (i: number) => void): void;
  /** Optional: turn the head towards a point for a while. */
  lookAt?(i: number, x: number, z: number, seconds: number): void;
  /** Optional: puts an NPC in a friend group (-1: none); it walks with the mates it can see. */
  setGroup?(i: number, g: number): void;
  /** Optional: an NPC standing still turns to face `yaw` (until it moves off again). */
  face?(i: number, yaw: number): void;
  /** Optional: walk (or run) at `factor` times the NPC's pace for a while. */
  hurry?(i: number, factor: number, seconds: number): void;
  /** Optional: knocked off balance: a push of (vx, vz) m/s, a flinch, a moment to recover. */
  stagger?(i: number, vx: number, vz: number): void;
  /** Optional: how readily an NPC pushes through a jam, 0..1 (see CrowdLine's pushAfter). */
  setAssertive?(i: number, a: number): void;
  /** Optional: NPCs who started pushing through a jam since the last call. */
  takePushStarts?(): number[];
  /** Visible bumps since the last call, as pairs (who felt it, whom they touched; -2 the player). */
  takeBumps?(): number[];
  /** The player's body radius as people avoid them (m). */
  setPlayerRadius?(r: number): void;
  /** Optional: a pinned NPC sits down (true) or stands up (false) where it is pinned. */
  setSeated?(i: number, sit: boolean): void;
  /** Optional: 0 standing .. 1 seated. */
  poseOf?(i: number): number;
  /** Optional: a pinned NPC counts as standing still to those behind it (not heading anywhere). */
  standStill?(i: number): void;
  /** Optional: squeeze past someone on purpose for a while (shoulders turned, narrower). */
  squeezePast?(i: number, seconds: number, side?: number): void;
  isSqueezing?(i: number): boolean;
  /** Optional: the person nearest ahead in the way (agent index; -1 nobody; -2 the player). */
  frontOfAgent?(i: number): number;
  /** Optional: how far ahead that person is (m). */
  frontDistance?(i: number): number;
  /** Optional: the NPC's velocity (x, y, z) into `out`. */
  velocity?(i: number, out: Float64Array): void;
  /** Optional: changes the NPC's preferred walking speed (m/s). */
  setSpeed?(i: number, speed: number): void;
  /** Optional: whether NPCs glance at the player on their own (off when something else decides their glances). */
  setGlances?(on: boolean): void;
  /**
   * Optional: something besides the navmesh's walls that hides the player, for glances: true if
   * the line from (ax, ay, az) to (bx, bz) is blocked (a shut door, say).
   */
  setSightBlock?(blocked: ((ax: number, ay: number, az: number, bx: number, bz: number) => boolean) | null): void;
  /** Optional: seconds an NPC with somewhere to go has been held up (walking at under half speed). */
  heldTime?(i: number): number;
  /** Optional: hesitate for a moment (opening a door). */
  pause?(i: number, seconds: number): void;
  /**
   * Optional: true if agent i, on its way somewhere, has a route that still crosses the segment
   * from (ax, az) to (bx, bz) on its storey (about height y): through a doorway, say.
   */
  routeCrosses?(i: number, ax: number, az: number, bx: number, bz: number, y: number): boolean;
  /** Optional: replan moving agents whose route passes near a point; returns how many. */
  replanNear?(x: number, y: number, z: number, radius: number): number;
  /**
   * Optional: vehicles people keep out of and wait at the kerb for (9 floats each: x, y, z,
   * heading x, heading z, half length, half width, vx, vz), `count` of them. Set every tick.
   */
  setMovers?(data: Float32Array, count: number): void;
  /** Optional: carriageways (x0, z0, x1, z1, surface y each), where people look out for vehicles. */
  setRoads?(rects: Float32Array): void;
  /** Optional: crossings with lights (x0, z0, x1, z1 each), where people wait to be told to walk. */
  setCrossings?(rects: Float32Array): void;
  /** Optional: whether people may walk now, per crossing given to setCrossings. Set every tick. */
  setWalk?(walk: ArrayLike<number>): void;
  /** Optional: crossings where people have priority over vehicles (zebras), x0, z0, x1, z1 each. */
  setZebras?(rects: Float32Array): void;
  /** Optional: let someone cross against the lights, accepting this gap (s); 0: they wait again. */
  setCrossOnRed?(i: number, gap: number): void;
  /** Optional: what holds someone at the kerb: a crossing with lights (index), -2 a vehicle, -1 nothing. */
  kerbHold?(i: number): number;
  /** Optional: the crossing with lights someone stepped onto against the lights (index), or -1. */
  crossingOnRed?(i: number): number;
  /** Optional: people who stepped off against the lights since the last call. */
  takeRedSteps?(): Array<{ agent: number; crossing: number; gap: number }>;
  /** Optional: the crossing with lights at or beside (x, z) (index), or -1. */
  crossingAt?(x: number, z: number): number;
  /** Optional: how drivers see someone (1 waiting at the kerb to cross, 2 in the road against the lights). */
  walkerFlags?(i: number): number;
  /** Optional: temporary walls (8 floats each: ax, ay, az, bx, by, bz, nx, nz). */
  setBlockers?(segments: Float64Array): void;
  /** Optional: simulation LOD level (update every Nth tick) of an agent. */
  simLevel?(i: number): number;
  /** Set pose instantly (0 standing .. 1 seated). */
  setPose(i: number, pose: number): void;
  setGoal(i: number, goal: Vec3): void;
  /** Stop where it is: drop the destination and come to rest. */
  stop(i: number): void;
  /** True when the agent has no destination (arrived, or its path failed). */
  isIdle(i: number): boolean;
  position(i: number, out: Float64Array): void;
  step(dt: number, tick: number, viewer: Vec3 | null): CrowdStats;
  /** Agents in the world (all of them, for backends without setActive). */
  readonly activeCount: number;
  /**
   * Writes [x, y, z, vx, vz, bump, lookYaw, pose, facing, (record id), (gesture)] per agent in
   * the world (see AGENT_STRIDE), packed; the last two slots are left for the simulation to fill. `rows`,
   * if given, receives the agent index of each row. Returns the number of rows.
   */
  write(out: Float32Array, rows?: Int32Array): number;
  dispose(): void;
}
