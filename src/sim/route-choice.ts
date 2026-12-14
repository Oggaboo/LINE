/**
 * Route choice between stair cores.
 *
 * Shortest-path routing sends everyone to the nearest staircase, so one core takes a queue
 * down the corridor while another stands empty. People don't do that: they trade walking
 * distance against the queue they expect or can see, so in a busy building the load spreads
 * over the alternatives (Haghani and Sarvi's exit-choice experiments; Wagoum et al.'s
 * quickest-path route choice). Some stick with the stairs they were heading for, some switch.
 *
 * For a trip between storeys with more than one core to choose from, each candidate core gets
 * a cost in seconds:
 *
 *   walk  = (distance to the core + distance from it to the destination) / walking speed
 *   wait  = people ahead of you for that core / its flow, minus the time it takes you to get
 *           there (they may have gone through by then); never negative
 *   cost  = walk + wait, less `switchCost` for the core you're already heading for
 *
 * and the choice is a logit draw: P(core) ∝ exp(-cost / logitScale). People heading for a core
 * reconsider every few seconds while they are still on their starting storey and within sight
 * of it (`seeRadius`), so a queue that builds up sheds some of its tail to the other stairs.
 * Each person switches at most once per trip: few people change their mind twice.
 *
 * A core's flow is also watched: once it has had a queue for a few seconds (`queueNear` people
 * within `queueRadius` of it, waiting to use it, for `queueSettle` s), the people actually
 * stepping onto its stairs each second are counted. When that falls below `stallFlow` and
 * people can see why (someone standing in the way with a queue behind them, from the
 * reaction system: `setObstructed`), the flow used for its wait is what is seen. An ordinary
 * jam keeps the map's figure: people judge a queue they can see moving by its length. A
 * staircase someone is blocking, with a queue that isn't moving, then looks as slow as it is,
 * and people in sight of it go another way.
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { StairDef } from '../world/map';

export const ROUTE_PARAMS = {
  /** Walking speed used to compare routes (m/s). */
  walkSpeed: 1.3,
  /** People per second a stair core passes when busy, unless the map says (StairDef.flow). */
  stairFlow: 1.0,
  /** Logit scale (s): a core this much quicker is e (2.7) times as likely to be chosen. */
  logitScale: 8,
  /** Reluctance to abandon the core you're heading for (s). */
  switchCost: 12,
  /** People reconsider while within this distance (horizontal, m) of their core... */
  seeRadius: 25,
  /** ...every this many seconds. */
  reconsiderEvery: 5,
  /** A core has a queue when at least this many people heading for it are within... */
  queueNear: 3,
  /** ...this distance of it (m). */
  queueRadius: 10,
  /** ...for this long (s) before what is seen counts (people take a moment to reach the stairs). */
  queueSettle: 6,
  /** How fast the observed flow follows what is seen each second (0..1 per second). */
  flowFollow: 0.15,
  /** The least flow a core is ever expected to have (people per second). */
  flowFloor: 0.05,
  /**
   * Only a stall counts: below this flow (people per second) the core is taken to be blocked
   * and its seen flow used. A slow jam (people still getting on) keeps the map's figure, as
   * people judge a moving queue by its length, not its speed.
   */
  stallFlow: 0.35,
};

interface Core {
  x: number;
  z: number;
  y0: number;
  y1: number;
  flow: number;
}

/** Positions of crowd agents (index -> x, y, z). */
export type PositionOf = (agent: number, out: Float64Array) => void;

export class RouteChoice {
  private readonly cores: Core[];
  private readonly ids: string[];
  /** Per agent: 1 once it has switched core on this trip (people rarely change their mind twice). */
  private switched: Int32Array = new Int32Array(0);
  /** Per agent: the core it is heading for (-1: none), its trip, and when to reconsider. */
  private core: Int32Array = new Int32Array(0);
  private trip: Float64Array = new Float64Array(0); // fromY, to x, y, z
  private nextLook: Float64Array = new Float64Array(0);
  /** Per agent: a core chosen on reconsidering, to be used by its next route request. */
  private forced: Int32Array = new Int32Array(0);
  /** Agents that may hold a choice (each listed once; `listed` marks membership). */
  private committed: number[] = [];
  private listed: Int32Array = new Int32Array(0);
  private readonly pos = new Float64Array(3);
  private readonly costs: number[] = [];
  /** Switches made on reconsidering (for statistics), and per core, switches away from it. */
  switches = 0;
  readonly switchesFrom: number[];
  /** Per core: people who came off it since the last flow update, the flow seen, people queueing. */
  private readonly done: Float64Array;
  private readonly seen: Float64Array;
  private readonly queue: Int32Array;
  private readonly queueSince: Float64Array;
  private readonly obstructed: Uint8Array;
  private lastFlowT = NaN;
  /** Per agent: near its core on the starting storey last tick (stepping off it = onto the stairs). */
  private near: Uint8Array = new Uint8Array(0);

  constructor(
    stairs: readonly StairDef[],
    private readonly rng: Rng,
  ) {
    this.ids = stairs.map((s) => s.id);
    this.cores = stairs.map((s) => ({
      x: (s.rect[0] + s.rect[2]) / 2,
      z: (s.rect[1] + s.rect[3]) / 2,
      y0: s.y0,
      y1: s.y1,
      flow: s.flow ?? ROUTE_PARAMS.stairFlow,
    }));
    this.done = new Float64Array(this.cores.length);
    this.seen = new Float64Array(this.cores.map((c) => c.flow));
    this.queue = new Int32Array(this.cores.length);
    this.queueSince = new Float64Array(this.cores.length).fill(NaN);
    this.obstructed = new Uint8Array(this.cores.length);
    this.switchesFrom = this.cores.map(() => 0);
  }

  /** The flow (people per second) expected through core k: the map's, or less if less is seen. */
  flowOf(k: number): number {
    const seen = this.seen[k]!;
    return this.obstructed[k] && seen < ROUTE_PARAMS.stallFlow ? Math.max(ROUTE_PARAMS.flowFloor, seen) : this.cores[k]!.flow;
  }

  /**
   * Whether people can see what holds core k up: someone standing in the way with a queue
   * behind them (from the reaction system). Only then does a stalled flow count; an ordinary
   * jam on the stairs keeps the map's figure.
   */
  setObstructed(k: number, on: boolean): void {
    this.obstructed[k] = on ? 1 : 0;
  }

  /** Where core k is (its middle), for matching obstructions to it. */
  centreOf(k: number): { x: number; z: number; y0: number; y1: number } {
    const c = this.cores[k]!;
    return { x: c.x, z: c.z, y0: c.y0, y1: c.y1 };
  }

  /** Number of stair cores. */
  get coreCount(): number {
    return this.cores.length;
  }

  /** True when the map has stair cores (choices are recorded even with only one, for stair gates). */
  get enabled(): boolean {
    return this.cores.length > 0;
  }

  /** The id of stair core k. */
  idOf(k: number): string {
    return this.ids[k]!;
  }

  private ensure(agent: number): void {
    if (agent < this.core.length) return;
    const n = Math.max(agent + 1, this.core.length * 2, 64);
    const growI = (a: Int32Array, fill: number): Int32Array => {
      const b = new Int32Array(n).fill(fill);
      b.set(a);
      return b;
    };
    const growF = (a: Float64Array, k: number): Float64Array => {
      const b = new Float64Array(n * k);
      b.set(a);
      return b;
    };
    this.core = growI(this.core, -1);
    this.forced = growI(this.forced, -1);
    this.listed = growI(this.listed, 0);
    const near = new Uint8Array(n);
    near.set(this.near);
    this.near = near;
    this.switched = growI(this.switched, 0);
    this.trip = growF(this.trip, 4);
    this.nextLook = growF(this.nextLook, 1);
  }

  /** The cores that serve a trip from `from` to `to` (both heights within the core). */
  private candidates(from: Vec3, to: Vec3): number[] {
    if (Math.abs(to.y - from.y) < 1.5) return [];
    const lo = Math.min(from.y, to.y);
    const hi = Math.max(from.y, to.y);
    const out: number[] = [];
    this.cores.forEach((c, k) => {
      if (c.y0 - 0.5 <= lo && c.y1 + 0.5 >= hi) out.push(k);
    });
    return out;
  }

  /** Expected cost (s) of going via core k for someone at `from`, excluding `self` from the queue. */
  private cost(k: number, from: Vec3, to: Vec3, self: number, positionOf: PositionOf): number {
    const c = this.cores[k]!;
    const P = ROUTE_PARAMS;
    const dIn = Math.hypot(from.x - c.x, from.z - c.z);
    const walk = (dIn + Math.hypot(to.x - c.x, to.z - c.z)) / P.walkSpeed;
    let ahead = 0;
    for (const a of this.committed) {
      if (a === self || this.core[a] !== k) continue;
      positionOf(a, this.pos);
      if (Math.hypot(this.pos[0]! - c.x, this.pos[2]! - c.z) < dIn) ahead++;
    }
    const wait = Math.max(0, ahead / this.flowOf(k) - dIn / P.walkSpeed);
    return walk + wait - (this.core[self] === k ? P.switchCost : 0);
  }

  private draw(ks: number[]): number {
    let min = Infinity;
    for (const c of this.costs) min = Math.min(min, c);
    let sum = 0;
    const w = this.costs.map((c) => {
      const e = Math.exp(-(c - min) / ROUTE_PARAMS.logitScale);
      sum += e;
      return e;
    });
    let u = this.rng.next() * sum;
    for (let i = 0; i < ks.length; i++) {
      u -= w[i]!;
      if (u <= 0) return ks[i]!;
    }
    return ks[ks.length - 1]!;
  }

  /**
   * The stair core a route from `from` to `to` for `agent` should take, or -1 to let the route
   * planner decide (same storey, or only one core serves the trip). Records the choice.
   */
  choose(agent: number, from: Vec3, to: Vec3, positionOf: PositionOf): number {
    const ks = this.candidates(from, to);
    this.ensure(agent);
    if (!ks.length) {
      this.core[agent] = -1;
      return -1;
    }
    let k = this.forced[agent]!;
    this.forced[agent] = -1;
    const sameTrip =
      Math.abs(this.trip[agent * 4 + 2]! - to.y) < 0.5 && Math.hypot(this.trip[agent * 4 + 1]! - to.x, this.trip[agent * 4 + 3]! - to.z) < 0.5;
    if (k < 0 && sameTrip && ks.includes(this.core[agent]!)) {
      k = this.core[agent]!; // re-planning the same trip (stuck, long route): same stairs
    } else if (k < 0 || !ks.includes(k)) {
      // A new trip: a fresh choice.
      this.switched[agent] = 0;
      this.costs.length = 0;
      for (const kk of ks) this.costs.push(this.cost(kk, from, to, agent, positionOf));
      k = ks.length > 1 ? this.draw(ks) : ks[0]!;
    }
    if (!this.listed[agent]) {
      this.listed[agent] = 1;
      this.committed.push(agent);
    }
    this.core[agent] = k;
    this.trip[agent * 4] = from.y;
    this.trip[agent * 4 + 1] = to.x;
    this.trip[agent * 4 + 2] = to.y;
    this.trip[agent * 4 + 3] = to.z;
    this.nextLook[agent] = 0;
    return ks.length > 1 ? k : -1;
  }

  /** The core an agent is heading for, or -1. */
  coreOf(agent: number): number {
    return agent < this.core.length ? this.core[agent]! : -1;
  }

  /** Forgets an agent's choice (it was removed, or stopped). */
  release(agent: number): void {
    if (agent < this.core.length) this.core[agent] = -1;
  }

  /**
   * Once per tick: drops choices of people who have reached their destination storey (or lost
   * their body), and lets people still waiting to use a core reconsider. Returns the agents
   * that switched core; they need a new route to the same destination.
   */
  update(t: number, positionOf: PositionOf, active: (agent: number) => boolean, out: number[]): void {
    out.length = 0;
    const P = ROUTE_PARAMS;
    let w = 0;
    this.queue.fill(0);
    for (let i = 0; i < this.committed.length; i++) {
      const a = this.committed[i]!;
      const k = this.core[a]!;
      if (k < 0 || !active(a)) {
        this.core[a] = -1;
        this.listed[a] = 0;
        continue;
      }
      positionOf(a, this.pos);
      const toY = this.trip[a * 4 + 2]!;
      if (Math.abs(this.pos[1]! - toY) < 1.2) {
        this.core[a] = -1; // arrived on the destination storey
        this.listed[a] = 0;
        this.near[a] = 0;
        continue;
      }
      this.committed[w++] = a;
      {
        const c = this.cores[k]!;
        const onStart = Math.abs(this.pos[1]! - this.trip[a * 4]!) < 1.0;
        const nearNow = onStart && Math.hypot(this.pos[0]! - c.x, this.pos[2]! - c.z) < P.queueRadius;
        if (nearNow) this.queue[k] = this.queue[k]! + 1;
        else if (this.near[a] && !onStart) this.done[k] = this.done[k]! + 1; // onto the stairs
        this.near[a] = nearNow ? 1 : 0;
      }
      if (t < this.nextLook[a]! || this.switched[a]) continue;
      // Stagger the looks so everyone doesn't reconsider on the same tick.
      this.nextLook[a] = t + P.reconsiderEvery * (0.75 + 0.5 * this.rng.next());
      const c = this.cores[k]!;
      const onStart = Math.abs(this.pos[1]! - this.trip[a * 4]!) < 1.0;
      if (!onStart || Math.hypot(this.pos[0]! - c.x, this.pos[2]! - c.z) > P.seeRadius) continue;
      const from = { x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! };
      const to = { x: this.trip[a * 4 + 1]!, y: toY, z: this.trip[a * 4 + 3]! };
      const ks = this.candidates(from, to);
      if (ks.length < 2) continue;
      this.costs.length = 0;
      for (const kk of ks) this.costs.push(this.cost(kk, from, to, a, positionOf));
      const pick = this.draw(ks);
      if (pick !== k) {
        this.forced[a] = pick;
        this.switched[a] = 1;
        this.switches++;
        this.switchesFrom[k]!++;
        out.push(a);
      }
    }
    this.committed.length = w;
    // The flow seen through each core, once a second, while it has a queue (counted this tick).
    if (Number.isNaN(this.lastFlowT)) this.lastFlowT = t;
    if (t - this.lastFlowT >= 1) {
      const dt = t - this.lastFlowT;
      this.lastFlowT = t;
      const a = 1 - Math.pow(1 - P.flowFollow, dt);
      for (let k = 0; k < this.cores.length; k++) {
        const queued = this.queue[k]! >= P.queueNear;
        if (!queued) this.queueSince[k] = NaN;
        else if (Number.isNaN(this.queueSince[k]!)) this.queueSince[k] = t;
        const settled = queued && t - this.queueSince[k]! >= P.queueSettle;
        const target = settled ? this.done[k]! / dt : this.cores[k]!.flow;
        this.seen[k] = this.seen[k]! + (target - this.seen[k]!) * a;
        this.done[k] = 0;
      }
    }
  }

  /**
   * Reconsider now (someone held up who decides to look for another way): true if the agent
   * switched core, and then needs a new route to `destinationOf`. Only on the starting storey,
   * and once per trip, like reconsidering in `update`.
   */
  reconsiderNow(agent: number, positionOf: PositionOf): boolean {
    if (!this.canSwitch(agent, positionOf)) return false;
    const k = this.core[agent]!;
    const from = { x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! };
    const to = { x: this.trip[agent * 4 + 1]!, y: this.trip[agent * 4 + 2]!, z: this.trip[agent * 4 + 3]! };
    const ks = this.candidates(from, to);
    this.costs.length = 0;
    // Deciding to go another way: the core they're stuck at is out unless it's the only sense.
    for (const kk of ks) this.costs.push(this.cost(kk, from, to, agent, positionOf) + (kk === k ? ROUTE_PARAMS.switchCost * 2 : 0));
    const pick = this.draw(ks);
    if (pick === k) return false;
    this.forced[agent] = pick;
    this.switched[agent] = 1;
    this.switches++;
    this.switchesFrom[k]!++;
    return true;
  }

  /** True if the agent could still switch core on this trip (and leaves its position in `pos`). */
  canSwitch(agent: number, positionOf: PositionOf): boolean {
    if (agent >= this.core.length || this.core[agent]! < 0 || this.switched[agent]) return false;
    positionOf(agent, this.pos);
    if (Math.abs(this.pos[1]! - this.trip[agent * 4]!) >= 1.0) return false;
    const from = { x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! };
    const to = { x: this.trip[agent * 4 + 1]!, y: this.trip[agent * 4 + 2]!, z: this.trip[agent * 4 + 3]! };
    return this.candidates(from, to).length >= 2;
  }

  /** Where an agent that switched was going. */
  destinationOf(agent: number): Vec3 {
    return { x: this.trip[agent * 4 + 1]!, y: this.trip[agent * 4 + 2]!, z: this.trip[agent * 4 + 3]! };
  }

  /** How many people are heading for each core (for statistics and tests). */
  load(): number[] {
    const n = this.cores.map(() => 0);
    for (const a of this.committed) if (this.core[a]! >= 0) n[this.core[a]!]!++;
    return n;
  }
}
