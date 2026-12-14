/**
 * Traffic (docs/engine/traffic.md): vehicles on the lane graph. Each driver follows the car in
 * front by the Intelligent Driver Model with their own parameters, moves off a moment after it
 * does, slows for turns, stops at red and amber (unless too close to stop), gives way at junctions
 * by accepting gaps, keeps junctions and crossings clear, changes lane by MOBIL, and stops for
 * people in the road. Vehicles come in at sources and leave at sinks (out of sight).
 */
import type { Rng } from '../core/rng';
import { idm, MAX_BRAKE, sampleDriver, type Driver } from './idm';
import type { LaneGraph, Link } from './lanes';
import { lightAt } from './signals';

export type VehicleKind = 'car' | 'van' | 'taxi' | 'bus';

export const VEHICLE_SIZES: Record<VehicleKind, { length: number; width: number; height: number }> = {
  car: { length: 4.4, width: 1.8, height: 1.45 },
  van: { length: 5.4, width: 2.0, height: 2.3 },
  taxi: { length: 4.7, width: 1.85, height: 1.55 },
  bus: { length: 12, width: 2.55, height: 3.1 },
};

/** A vehicle's record: who drives it, where from and to. */
export interface VehicleRecord {
  id: number;
  kind: VehicleKind;
  /** Paint (an index the renderer turns into a colour). */
  paint: number;
  driver: Driver;
  from: number;
  to: number;
  /** When it came into the map (s since midnight). */
  entered: number;
}

/** Walker flags (Walkers.forEachNear): waiting at the kerb to cross. */
export const WALKER_WAITING = 1;
/** Walker flags: in the road against the lights, or away from any crossing. */
export const WALKER_AGAINST = 2;

/** People on foot, as traffic sees them. */
export interface Walkers {
  /** Visit everyone within r of (x, z), near height y: position, velocity and flags (WALKER_*). */
  forEachNear(x: number, y: number, z: number, r: number, fn: (px: number, py: number, pz: number, vx: number, vz: number, flags?: number) => void): void;
}

/** Why a horn sounded. */
export type HornCause = 'stalled' | 'person';

/** A horn sounding (TrafficSystem.horns, for the tick just stepped). */
export interface HornEvent {
  /** The vehicle's record id. */
  vehicle: number;
  x: number;
  y: number;
  z: number;
  cause: HornCause;
  /** Where whatever it's sounded at is (the person, or the car in front). */
  tx: number;
  tz: number;
}

/** Traffic coming in at one source: so many an hour, going to sinks in proportion to their weights. */
export interface TrafficFlow {
  source: number;
  perHour: number | ((t: number) => number);
  to: Array<{ sink: number; weight: number }>;
  /** Share of vans and taxis (the rest are cars). */
  vans?: number;
  taxis?: number;
  /** Every vehicle of this flow is of this kind (buses, say); overrides vans and taxis. */
  kind?: VehicleKind;
  /** Stops (LaneGraph.stops ids) its vehicles stop at, if on their route, and for how long (s; drawn each time). */
  stops?: string[];
  dwell?: (rng: Rng) => number;
  /**
   * A share of its vans stop in the lane nearest the kerb to deliver (double-parked), somewhere
   * along their route on a road with another lane their way (so others can get by), for a time
   * drawn by `dwell` (s).
   */
  deliveries?: { share: number; dwell: (rng: Rng) => number };
  /** Arrivals at a steady headway (1 / perHour, give or take 15%: a timetable) instead of at random. */
  timetabled?: boolean;
  /** Share of its drivers slow to notice the light turn green (TRAFFIC.distractedDelay; default TrafficSystem.distracted). */
  distracted?: number;
}

/** A stop a vehicle makes on its route: on a link, at s m along, for dwell s; delivery: double-parked. */
interface VehicleStop {
  link: number;
  s: number;
  dwell: number;
  delivery: boolean;
}

export const TRAFFIC = {
  /** Seconds a driver takes to turn a wish to change speed into one (a first-order lag). */
  lag: 0.35,
  /** Driver noise: SD of a slowly wandering acceleration (m/s²), and how slowly (s). */
  noise: 0.2,
  noiseTime: 2,
  /** Lane changes take this long, start to end (s). */
  laneChange: 3,
  /** MOBIL: advantage needed to change lane (m/s²), and the most a new follower may have to brake. */
  mobilThreshold: 0.25,
  mobilSafe: 3,
  /** How far ahead drivers look for people in the road (beyond their stopping distance, m). */
  lookPeople: 12,
  /** Stop this far short of someone in the road (m). */
  peopleMargin: 2.5,
  /** Room needed beyond a junction or crossing before entering it, beyond the car itself (m). */
  clearRoom: 1.5,
  /** Distance a conflict point is held by a vehicle near it (m). */
  conflictZone: 2.5,
  /** A discretionary lane change may lengthen the route by this much at most (s of free flow). */
  detourSlack: 3,
  /**
   * Someone waiting in a junction to turn across the oncoming traffic clears it once that
   * traffic stops: through the amber and all-red, and up to this long (s) into the next green
   * if the traffic on it hasn't set off first.
   */
  boxClear: 5,
  /**
   * Room beyond its half width a driver leaves someone walking out of its path (m), against 0.45
   * for anyone else in it; more than the backstop's 0.25.
   */
  leavingMargin: 0.4,
  /** Standing this long (s), a driver looks only edgeForwardLook s ahead for people about to be in its path. */
  edgeForwardAfter: 5,
  edgeForwardLook: 1.5,
  /**
   * The car in front standing still with nothing stopping it (stalled on green, double-parked):
   * this share of drivers never honk; the rest honk after a wait drawn from a lognormal
   * (median `hornWait` s, spread `hornSpread`), scaled by how readily they honk, and again
   * after another (median `hornRepeat` s) while it goes on. Calibrated to Doob and Gross 1968 (see
   * docs/engine/traffic.md).
   */
  hornNever: 0.3,
  hornWait: 5,
  hornSpread: 0.6,
  hornRepeat: 10,
  /** A driver who has to brake (harder than this, m/s²) for someone in the road against the lights honks, this share of the time. */
  hornBrake: 1.5,
  hornAtPerson: 0.25,
  /** How long a honk lasts (s). */
  hornLength: 0.5,
  /** How long a driver slow to notice the green takes (s, uniform; see TrafficSystem.distracted). */
  distractedDelay: [3, 12] as readonly [number, number],
  /** Share of drivers who give way to people waiting at a zebra (the rest stop only for someone already on it). */
  zebraYield: 0.75,
  /**
   * At a junction without lights, a driver on the main road crawling towards it (under
   * `letInSpeed` m/s, still able to stop) lets in someone who has waited at a side road's line
   * this long (s): a queue that never quite reaches back through the junction otherwise starves
   * the side road.
   */
  letIn: 15,
  letInSpeed: 6,
  /** Drivers look ahead for people on the carriageway and where they'll be, up to this far ahead in time (s). */
  foresee: 8,
} as const;

/** Floats per vehicle in a snapshot: x, y, z, yaw, length, width, height, paint, lights, id. */
export const VEHICLE_STRIDE = 10;
/** Light bits in a snapshot. */
export const LIGHT_BRAKE = 1;
export const LIGHT_LEFT = 2;
export const LIGHT_RIGHT = 4;
/** The horn is sounding. */
export const LIGHT_HORN = 8;
/** Hazard lights (stopped to deliver, or at a stop). */
export const LIGHT_HAZARD = 16;

/** Floats per vehicle for people to avoid: x, y, z, heading x, heading z, half length, half width, vx, vz. */
export const MOVER_STRIDE = 9;

export interface TrafficStats {
  vehicles: number;
  entered: number;
  left: number;
  /** Waiting to come in at sources (no room). */
  backlog: number;
  /** Longest any vehicle in the map has stood still (s), not counting buses at their stops and vans delivering. */
  longestStill: number;
  /** Vehicles standing still now. */
  still: number;
  meanSpeed: number;
  /** Honks so far, by cause. */
  horns: Record<HornCause, number>;
  /** Times a vehicle had to stop dead short of someone (the backstop: drivers should have stopped already). */
  emergencies: number;
}

export class TrafficSystem {
  /** Records of the vehicles in the map, by id. */
  readonly records = new Map<number, VehicleRecord>();
  flows: TrafficFlow[] = [];
  /** Vehicles in the map: indices into the arrays below. */
  private alive: number[] = [];
  private free: number[] = [];
  private cap = 0;
  private rec = new Int32Array(0);
  private link = new Int32Array(0);
  private rp = new Int32Array(0);
  private s = new Float64Array(0);
  private v = new Float64Array(0);
  private acc = new Float64Array(0);
  private len = new Float64Array(0);
  private wid = new Float64Array(0);
  private hgt = new Float64Array(0);
  private committed = new Int32Array(0);
  private holding = new Uint8Array(0);
  /** Waiting at the line of a signalised junction to turn across oncoming traffic: as good as in the box, so it may still go as the lights change. */
  private boxed = new Uint8Array(0);
  private startT = new Float64Array(0);
  private noise = new Float64Array(0);
  private stillT = new Float64Array(0);
  private lcLat = new Float64Array(0);
  /** The lane a vehicle is changing out of (-1: none). */
  private lcFrom = new Int32Array(0);
  private lights = new Uint8Array(0);
  private leaderOf = new Int32Array(0);
  /** Horn: seconds left sounding; seconds before the next honk is allowed; how long the car in front has stood with nothing stopping it; when this driver will honk at it (s, Infinity never). */
  private hornT = new Float64Array(0);
  private hornCool = new Float64Array(0);
  private frust = new Float64Array(0);
  private hornNext = new Float64Array(0);
  /** Standing at a stop or double-parked: 1 at a stop, 2 delivering; and seconds left there. */
  private parked = new Uint8Array(0);
  private dwellT = new Float64Array(0);
  /** Stops to make, in route order. */
  private stopsOf: VehicleStop[][] = [];
  /** Waiting at a red light at the head of the queue (for being slow to notice the green). */
  private atRed = new Uint8Array(0);
  /** Extra seconds before moving off next time (stall, distracted). */
  private extraStart = new Float64Array(0);
  /** Per vehicle: the chance its driver is slow to notice a green, each red (TrafficFlow.distracted). */
  private slow = new Float64Array(0);
  /** Horns sounded in the last step. */
  readonly horns: HornEvent[] = [];
  private hornCount: Record<HornCause, number> = { stalled: 0, person: 0 };
  private emergencies = 0;
  /** Scratch: the most a driver had to brake for someone against the lights this tick, and where they were. */
  private personBrake = 0;
  private readonly personAt = new Float64Array(2);
  private routes: number[][] = [];
  private drivers: Driver[] = [];
  /** Vehicles on each link, front first. */
  private onLink: number[][];
  private pending: Array<{ flow: number; at: number }> = [];
  private nextAt: number[] = [];
  private readonly routeCache = new Map<number, number[]>();
  private entered = 0;
  private leftCount = 0;
  private nextId = 0;
  private readonly p = new Float64Array(4);
  private readonly q = new Float64Array(4);
  private readonly fa = new Float64Array(4);
  private readonly ra = new Float64Array(4);
  private readonly light = { light: 'red' as 'green' | 'amber' | 'red', left: 0 };
  /** Set by stopDistance: the stop line driver i must stop at (stopping a little short of it, not s0 short). */
  private lineStop = Infinity;
  /** Clock time of the step under way. */
  private now = 0;
  /**
   * Share of drivers at the head of a queue at a red light who are slow to notice it turn green
   * (on their phone, say): 0 unless set (an estimate; it adds to the start-up lost time).
   */
  distracted = 0;
  /** Vehicles near the viewer do everything; the rest skip lane changes and looking for people. */
  near: ((x: number, z: number) => boolean) | null = null;

  /** Draws for what C3 added (horns, stalls, stops), apart from the rest so they don't change it. */
  private readonly traits: Rng;

  constructor(
    readonly graph: LaneGraph,
    private readonly rng: Rng,
  ) {
    this.onLink = graph.links.map(() => []);
    this.traits = rng.fork('traits');
  }

  get count(): number {
    return this.alive.length;
  }

  /** Sets the traffic coming in (replaces any before) from time t. */
  setFlows(flows: TrafficFlow[], t: number): void {
    this.flows = flows;
    this.pending = [];
    this.nextAt = flows.map((f) => t + this.gapAfter(f, t));
  }

  /** Puts a vehicle at distance s along the first link of `route` at speed v. Returns its index, or -1 if there's no room. */
  add(route: number[], s: number, v: number, opts: { kind?: VehicleKind; driver?: Driver; paint?: number; t?: number } = {}): number {
    const kind = opts.kind ?? 'car';
    const size = VEHICLE_SIZES[kind];
    const i = this.alloc();
    const driver = opts.driver ?? sampleDriver(this.rng, undefined, this.traits);
    const id = this.nextId++;
    this.records.set(id, { id, kind, paint: opts.paint ?? this.rng.int(12), driver, from: route[0]!, to: route[route.length - 1]!, entered: opts.t ?? 0 });
    this.rec[i] = id;
    this.link[i] = route[0]!;
    this.rp[i] = 0;
    this.s[i] = s;
    this.v[i] = v;
    this.acc[i] = 0;
    this.len[i] = size.length;
    this.wid[i] = size.width;
    this.hgt[i] = size.height;
    this.committed[i] = -1;
    this.holding[i] = 0;
    this.boxed[i] = 0;
    this.startT[i] = NaN;
    this.noise[i] = 0;
    this.stillT[i] = 0;
    this.lcLat[i] = 0;
    this.lcFrom[i] = -1;
    this.lights[i] = 0;
    this.routes[i] = route.slice();
    this.drivers[i] = driver;
    this.hornT[i] = this.hornCool[i] = this.frust[i] = this.dwellT[i] = 0;
    this.hornNext[i] = Infinity;
    this.parked[i] = this.atRed[i] = 0;
    this.extraStart[i] = 0;
    this.slow[i] = this.distracted;
    this.stopsOf[i] = [];
    this.alive.push(i);
    return i;
  }

  /**
   * Has vehicle i stop at s m along link `link` (on its route) for `dwell` seconds; `delivery`:
   * double-parked with its hazard lights on (those behind may honk), else at a stop.
   */
  addStop(i: number, link: number, s: number, dwell: number, delivery = false): void {
    const st = this.stopsOf[i]!;
    st.push({ link, s, dwell, delivery });
    const route = this.routes[i]!;
    st.sort((a, b) => route.indexOf(a.link) - route.indexOf(b.link) || a.s - b.s);
  }

  /** Makes vehicle i slow to move off for the next `seconds` (stalled; on its phone at a green light). */
  stall(i: number, seconds: number): void {
    this.extraStart[i] = seconds;
  }

  /** Takes every vehicle out (before a jump in time). */
  clear(): void {
    for (const i of this.alive) this.free.push(i);
    this.alive = [];
    this.records.clear();
    this.pending = [];
    for (const l of this.onLink) l.length = 0;
  }

  /**
   * Fills the roads as they'd be after a while of the current flows: clears them, then runs
   * traffic alone for `seconds` (coarse steps).
   */
  warm(t: number, seconds: number): void {
    this.clear();
    this.setFlows(this.flows, t - seconds);
    const dt = 0.1;
    for (let u = t - seconds; u < t; u += dt) this.step(dt, u, null);
  }

  /** Whether vehicle `i` (an index from add) is still in the map. */
  isAlive(i: number): boolean {
    return this.alive.includes(i);
  }

  /** Index of a vehicle by record id, or -1. */
  indexOf(id: number): number {
    for (const i of this.alive) if (this.rec[i] === id) return i;
    return -1;
  }

  state(i: number): { link: number; s: number; v: number; acc: number; id: number; length: number } {
    return { link: this.link[i]!, s: this.s[i]!, v: this.v[i]!, acc: this.acc[i]!, id: this.rec[i]!, length: this.len[i]! };
  }

  /** Every vehicle in the map (indices). */
  get indices(): readonly number[] {
    return this.alive;
  }

  stats(): TrafficStats {
    let longest = 0;
    let still = 0;
    let sum = 0;
    for (const i of this.alive) {
      // (Not a bus at its stop or a van delivering: they're standing on purpose.)
      if (!this.parked[i]) longest = Math.max(longest, this.stillT[i]!);
      if (this.v[i]! < 0.1) still++;
      sum += this.v[i]!;
    }
    return { vehicles: this.alive.length, entered: this.entered, left: this.leftCount, backlog: this.pending.length, longestStill: longest, still, meanSpeed: this.alive.length ? sum / this.alive.length : 0, horns: { ...this.hornCount }, emergencies: this.emergencies };
  }

  /** One step of dt seconds at clock time t; `walkers` are people the drivers watch for (and avoid). */
  step(dt: number, t: number, walkers: Walkers | null): void {
    this.now = t;
    this.horns.length = 0;
    this.arrive(t);
    this.sortLinks();
    const n = this.alive.length;
    const want = new Float64Array(n);
    const prevS = new Float64Array(n);
    for (let k = 0; k < n; k++) prevS[k] = this.s[this.alive[k]!]!;
    for (let k = 0; k < n; k++) want[k] = this.decide(this.alive[k]!, t, walkers);
    // Move.
    for (let k = 0; k < n; k++) {
      const i = this.alive[k]!;
      const d = this.drivers[i]!;
      let a = want[k]!;
      // Moving off from standing: a moment's delay first (the start wave down a queue).
      if (this.v[i]! < 0.3 && a > 0.15) {
        if (Number.isNaN(this.startT[i]!)) {
          this.startT[i] = d.startDelay * this.rng.range(0.75, 1.25) + this.extraStart[i]!;
          this.extraStart[i] = 0;
        }
        if (this.startT[i]! > 0) {
          this.startT[i] = this.startT[i]! - dt;
          if (this.startT[i]! > 0) a = Math.min(a, 0);
        }
      } else this.startT[i] = NaN;
      // A human lag; braking harder than is comfortable is done at once.
      const cur = this.acc[i]!;
      const lagged = a < -d.b * 1.3 && a < cur ? a : cur + (a - cur) * Math.min(1, dt / TRAFFIC.lag);
      this.acc[i] = Math.max(-MAX_BRAKE, lagged);
      // A little wandering in how hard they press (not while standing or braking hard).
      const nz = this.noise[i]!;
      this.noise[i] = nz - (nz * dt) / TRAFFIC.noiseTime + TRAFFIC.noise * Math.sqrt((2 * dt) / TRAFFIC.noiseTime) * this.rng.normal(0, 1);
      let next = this.acc[i]!;
      if (this.v[i]! > 1 && a > -d.b) next = Math.min(next + this.noise[i]!, a + 0.3);
      next = Math.max(-MAX_BRAKE, next);
      const v0 = this.v[i]!;
      let v1 = v0 + next * dt;
      let ds: number;
      if (v1 < 0) {
        ds = next < 0 ? (v0 * v0) / (-2 * next) : 0;
        v1 = 0;
      } else ds = ((v0 + v1) / 2) * dt;
      this.v[i] = v1;
      this.s[i] = this.s[i]! + ds;
      this.stillT[i] = v1 < 0.1 ? this.stillT[i]! + dt : 0;
      if (this.lcLat[i] !== 0) {
        const step = (3.4 / TRAFFIC.laneChange) * dt;
        this.lcLat[i] = Math.abs(this.lcLat[i]!) <= step ? 0 : this.lcLat[i]! - Math.sign(this.lcLat[i]!) * step;
      }
    }
    // Never into the car in front (a backstop: the model shouldn't need it).
    for (let k = 0; k < n; k++) {
      const i = this.alive[k]!;
      const j = this.leaderOf[i]!;
      if (j < 0) continue;
      const g = this.gapTo(i, j);
      if (g < 0.3) {
        this.s[i] = this.s[i]! - (0.3 - g);
        this.v[i] = Math.min(this.v[i]!, this.v[j]!);
      }
    }
    // Never into a person: a backstop, as for the car in front (drivers should have stopped
    // already; each time this acts is counted in stats().emergencies).
    if (walkers) for (let k = 0; k < n; k++) this.backstop(this.alive[k]!, walkers, prevS[k]!);
    this.hornsAndStops(dt, t);
    // Along the route: onto the next link, or out of the map.
    const gone: number[] = [];
    for (const i of this.alive) {
      for (;;) {
        const L = this.graph.links[this.link[i]!]!;
        if (this.s[i]! < L.length) break;
        const route = this.routes[i]!;
        if (this.rp[i]! >= route.length - 1) {
          if (L.sink || L.next.length === 0) {
            gone.push(i);
            break;
          }
          this.s[i] = L.length - 0.01; // nowhere to go: wait at the end
          this.v[i] = 0;
          break;
        }
        this.s[i] = this.s[i]! - L.length;
        this.rp[i] = this.rp[i]! + 1;
        this.link[i] = route[this.rp[i]!]!;
        const N = this.graph.links[this.link[i]!]!;
        this.committed[i] = N.kind === 'lane' ? -1 : N.index;
        this.boxed[i] = 0;
      }
    }
    if (gone.length) {
      for (const i of gone) {
        this.alive.splice(this.alive.indexOf(i), 1);
        this.records.delete(this.rec[i]!);
        this.free.push(i);
        this.leftCount++;
      }
    }
    // Lane changes (MOBIL), now and then.
    for (const i of this.alive) if (((i + Math.floor(t * 4)) & 3) === 0) this.changeLane(i, t);
  }

  /** Writes vehicles for the renderer (VEHICLE_STRIDE floats each). */
  write(out?: Float32Array): Float32Array {
    const n = this.alive.length;
    const buf = out && out.length === n * VEHICLE_STRIDE ? out : new Float32Array(n * VEHICLE_STRIDE);
    const p = this.p;
    const q = this.q;
    for (let k = 0; k < n; k++) {
      const i = this.alive[k]!;
      this.frontAndRear(i, p, q);
      const fx = p[0]!;
      const fz = p[1]!;
      const rx = q[0]!;
      const rz = q[1]!;
      const hx = fx - rx;
      const hz = fz - rz;
      const hl = Math.hypot(hx, hz) || 1;
      const ux = hx / hl;
      const uz = hz / hl;
      // Sideways while changing lane: right of heading is (-uz, ux).
      const lat = this.lcLat[i]!;
      const o = k * VEHICLE_STRIDE;
      const L = this.graph.links[this.link[i]!]!;
      buf[o] = (fx + rx) / 2 - uz * lat;
      buf[o + 1] = L.y;
      buf[o + 2] = (fz + rz) / 2 + ux * lat;
      buf[o + 3] = Math.atan2(-ux, -uz);
      buf[o + 4] = this.len[i]!;
      buf[o + 5] = this.wid[i]!;
      buf[o + 6] = this.hgt[i]!;
      const r = this.records.get(this.rec[i]!)!;
      buf[o + 7] = r.paint + (r.kind === 'van' ? 100 : r.kind === 'taxi' ? 200 : r.kind === 'bus' ? 300 : 0);
      buf[o + 8] = this.lights[i]!;
      buf[o + 9] = this.rec[i]!;
    }
    return buf;
  }

  /** Writes vehicles for people to avoid (MOVER_STRIDE floats each); returns how many. */
  writeMovers(out: Float32Array): number {
    const p = this.p;
    const q = this.q;
    let k = 0;
    for (const i of this.alive) {
      if ((k + 1) * MOVER_STRIDE > out.length) break;
      this.frontAndRear(i, p, q);
      const hx = p[0]! - q[0]!;
      const hz = p[1]! - q[1]!;
      const hl = Math.hypot(hx, hz) || 1;
      const o = k * MOVER_STRIDE;
      out[o] = (p[0]! + q[0]!) / 2;
      out[o + 1] = this.graph.links[this.link[i]!]!.y;
      out[o + 2] = (p[1]! + q[1]!) / 2;
      out[o + 3] = hx / hl;
      out[o + 4] = hz / hl;
      out[o + 5] = this.len[i]! / 2;
      out[o + 6] = this.wid[i]! / 2;
      out[o + 7] = (hx / hl) * this.v[i]!;
      out[o + 8] = (hz / hl) * this.v[i]!;
      k++;
    }
    return k;
  }

  // ---- inside ----

  private alloc(): number {
    if (this.free.length) return this.free.pop()!;
    const i = this.cap;
    if (i >= this.rec.length) this.grow(Math.max(64, this.rec.length * 2));
    this.cap++;
    return i;
  }

  private grow(n: number): void {
    const g = <T extends Float64Array | Int32Array | Uint8Array>(a: T): T => {
      const b = new (a.constructor as new (n: number) => T)(n);
      b.set(a);
      return b;
    };
    this.rec = g(this.rec);
    this.link = g(this.link);
    this.rp = g(this.rp);
    this.s = g(this.s);
    this.v = g(this.v);
    this.acc = g(this.acc);
    this.len = g(this.len);
    this.wid = g(this.wid);
    this.hgt = g(this.hgt);
    this.committed = g(this.committed);
    this.holding = g(this.holding);
    this.boxed = g(this.boxed);
    this.startT = g(this.startT);
    this.noise = g(this.noise);
    this.stillT = g(this.stillT);
    this.lcLat = g(this.lcLat);
    this.lcFrom = g(this.lcFrom);
    this.lights = g(this.lights);
    this.leaderOf = g(this.leaderOf);
    this.hornT = g(this.hornT);
    this.hornCool = g(this.hornCool);
    this.frust = g(this.frust);
    this.hornNext = g(this.hornNext);
    this.parked = g(this.parked);
    this.dwellT = g(this.dwellT);
    this.atRed = g(this.atRed);
    this.extraStart = g(this.extraStart);
    this.slow = g(this.slow);
  }

  private perHour(f: TrafficFlow, t: number): number {
    return typeof f.perHour === 'number' ? f.perHour : f.perHour(t);
  }

  /** Time to the next arrival in a flow (a Poisson stream). */
  private gapAfter(f: TrafficFlow, t: number): number {
    const rate = this.perHour(f, t) / 3600;
    if (rate <= 0) return 60;
    // A timetable: the headway, give or take 15%.
    if (f.timetabled) return this.traits.range(0.85, 1.15) / rate;
    return -Math.log(1 - this.rng.next()) / rate;
  }

  /** New arrivals at the sources, in when there's room. */
  private arrive(t: number): void {
    this.flows.forEach((f, k) => {
      while (this.nextAt[k]! <= t) {
        if (this.perHour(f, this.nextAt[k]!) > 0) this.pending.push({ flow: k, at: this.nextAt[k]! });
        this.nextAt[k] = this.nextAt[k]! + this.gapAfter(f, this.nextAt[k]!);
      }
    });
    if (!this.pending.length) return;
    const waiting = this.pending;
    this.pending = [];
    const blocked = new Set<number>();
    for (const w of waiting) {
      const f = this.flows[w.flow]!;
      if (blocked.has(f.source)) {
        this.pending.push(w);
        continue;
      }
      const L = this.graph.links[f.source]!;
      // The last vehicle on the source lane.
      let rear = Infinity;
      let vLast = L.limit;
      for (const i of this.alive) {
        if (this.link[i] !== f.source) continue;
        const r = this.s[i]! - this.len[i]!;
        if (r < rear) {
          rear = r;
          vLast = this.v[i]!;
        }
      }
      const kind: VehicleKind = f.kind ?? (this.rng.next() < (f.vans ?? 0.1) ? 'van' : this.rng.next() < (f.taxis ?? 0.05) ? 'taxi' : 'car');
      const len = VEHICLE_SIZES[kind].length;
      const gap = rear - len;
      if (gap < 4) {
        blocked.add(f.source);
        this.pending.push(w);
        continue;
      }
      const sink = pickWeighted(f.to, this.rng);
      const route = this.routeFor(f.source, sink, kind === 'bus');
      if (route.length === 0) continue;
      const v = Math.min(L.limit, vLast + 2, Math.sqrt(Math.max(0, 2 * 1.5 * (gap - 3))));
      const i = this.add(route, len, v, { kind, t });
      this.entered++;
      this.slow[i] = f.distracted ?? this.distracted;
      for (const id of f.stops ?? []) {
        const st = this.graph.stops.find((q) => q.id === id);
        if (st && route.includes(st.link)) this.addStop(i, st.link, st.s, f.dwell ? f.dwell(this.traits) : 20);
      }
      if (kind === 'van' && f.deliveries && this.traits.next() < f.deliveries.share) this.planDelivery(i, f.deliveries.dwell(this.traits));
    }
  }

  /**
   * A delivery stop for vehicle i: in the lane nearest the kerb on a road where another lane goes
   * the same way (so others can get by), clear of junctions and crossings, somewhere on its route.
   */
  private planDelivery(i: number, dwell: number): void {
    const route = this.routes[i]!;
    const options: Array<[number, number]> = [];
    for (let r = 1; r < route.length; r++) {
      const L = this.graph.links[route[r]!]!;
      if (L.kind !== 'lane' || L.right >= 0 || L.left < 0 || L.use !== 'drive' || L.sink || L.length < 45) continue;
      // Not on the way into a junction with lights: the queue there needs both lanes, and someone
      // stuck behind the van couldn't get back into the queue for their turn.
      if (L.next.some((c) => this.graph.junctions[this.graph.links[c]!.junction]?.plan)) continue;
      // Clear of the ends and of crossings (by 8 m).
      const lo = 15;
      const hi = Math.min(L.stopAt, L.length) - 15;
      for (let s = lo; s <= hi; s += 4) if (!L.keepClear.some(([f, t]) => s > f - 8 && s - 6 < t + 8)) options.push([L.index, s]);
    }
    if (!options.length) return;
    const [link, s] = options[this.traits.int(options.length)]!;
    this.addStop(i, link, s, dwell, true);
  }

  private routeFor(from: number, to: number, bus = false): number[] {
    const key = (from * 100003 + to) * 2 + (bus ? 1 : 0);
    let r = this.routeCache.get(key);
    if (!r) {
      r = this.graph.route(from, to, bus);
      this.routeCache.set(key, r);
    }
    return r;
  }

  private sortLinks(): void {
    for (const l of this.onLink) l.length = 0;
    for (const i of this.alive) this.onLink[this.link[i]!]!.push(i);
    const s = this.s;
    for (const l of this.onLink) if (l.length > 1) l.sort((a, b) => s[b]! - s[a]!);
  }

  /** Bumper-to-bumper gap from i's front to j's rear along i's route (j must be ahead). */
  private gapTo(i: number, j: number): number {
    if (this.link[i] === this.link[j] && this.s[j]! >= this.s[i]!) return this.s[j]! - this.len[j]! - this.s[i]!;
    const route = this.routes[i]!;
    let dist = this.graph.links[this.link[i]!]!.length - this.s[i]!;
    for (let k = this.rp[i]! + 1; k < route.length && k < this.rp[i]! + 6; k++) {
      if (route[k] === this.link[j]) return dist + this.s[j]! - this.len[j]!;
      dist += this.graph.links[route[k]!]!.length;
    }
    // On a link that leaves ours (a different connector from the same lane end).
    const L = this.graph.links[this.link[i]!]!;
    if (L.next.includes(this.link[j]!)) return L.length - this.s[i]! + this.s[j]! - this.len[j]!;
    return Infinity;
  }

  /**
   * The car ahead: on the same link, or further along the route; also anyone whose back is still
   * in this lane after turning off it. Sets leaderOf[i]; returns [gap, speed of the leader].
   */
  private leader(i: number, out: Float64Array): number {
    const li = this.link[i]!;
    const here = this.onLink[li]!;
    const k = here.indexOf(i);
    this.leaderOf[i] = -1;
    if (k > 0) {
      const j = here[k - 1]!;
      this.leaderOf[i] = j;
      out[0] = this.s[j]! - this.len[j]! - this.s[i]!;
      out[1] = this.v[j]!;
      return j;
    }
    const L = this.graph.links[li]!;
    let dist = L.length - this.s[i]!;
    let best = Infinity;
    let bestV = 0;
    let bestJ = -1;
    // Someone just gone onto any link from the end of this one, still partly in it.
    for (const nx of L.next) {
      const on = this.onLink[nx]!;
      if (!on.length) continue;
      const j = on[on.length - 1]!;
      if (j === i) continue;
      const g = dist + this.s[j]! - this.len[j]!;
      if (g < best && (this.s[j]! - this.len[j]! < 0 || this.routes[i]![this.rp[i]! + 1] === nx)) {
        best = g;
        bestV = this.v[j]!;
        bestJ = j;
      }
    }
    if (bestJ < 0) {
      const route = this.routes[i]!;
      const look = Math.max(60, this.v[i]! * 5);
      for (let r = this.rp[i]! + 1; r < route.length && dist < look; r++) {
        const on = this.onLink[route[r]!]!;
        if (on.length && on[on.length - 1] !== i) {
          const j = on[on.length - 1]!;
          best = dist + this.s[j]! - this.len[j]!;
          bestV = this.v[j]!;
          bestJ = j;
          break;
        }
        dist += this.graph.links[route[r]!]!.length;
      }
    }
    // Someone on another connector into the same lane, past where the paths meet, ahead of us.
    const route = this.routes[i]!;
    const nx = route[this.rp[i]! + 1];
    const C = L.kind === 'connector' ? L : nx !== undefined && this.committed[i] === nx ? this.graph.links[nx]! : null;
    if (C) {
      const toEnd = C === L ? L.length - this.s[i]! : L.length - this.s[i]! + C.length;
      for (const c of C.conflicts) {
        if (!c.merge) continue;
        const O = this.graph.links[c.other]!;
        for (const j of this.onLink[c.other]!) {
          if (this.s[j]! < c.sOther) continue;
          const theirs = O.length - this.s[j]!;
          if (theirs > toEnd || (theirs === toEnd && this.rec[j]! > this.rec[i]!)) continue;
          const g = toEnd - theirs - this.len[j]!;
          if (g < best) {
            best = g;
            bestV = this.v[j]!;
            bestJ = j;
          }
        }
      }
    }
    this.leaderOf[i] = bestJ;
    out[0] = best;
    out[1] = bestV;
    return bestJ;
  }

  /** The acceleration driver i wants now. */
  private decide(i: number, t: number, walkers: Walkers | null): number {
    const d = this.drivers[i]!;
    const v = this.v[i]!;
    const L = this.graph.links[this.link[i]!]!;
    const route = this.routes[i]!;
    const v0 = L.limit * d.v0f;
    const lead = this.q;
    this.leader(i, lead);
    let a = idm(d, v, v0, lead[0]!, v - lead[1]!);
    // Half in the old lane while changing: still mind the car ahead there.
    if (this.lcFrom[i]! >= 0 && Math.abs(this.lcLat[i]!) > 1.2) {
      for (const j of this.onLink[this.lcFrom[i]!]!) {
        if (j === i || this.s[j]! < this.s[i]!) continue;
        const g = this.s[j]! - this.len[j]! - this.s[i]!;
        a = Math.min(a, idm(d, v, v0, g, v - this.v[j]!));
      }
    } else this.lcFrom[i] = -1;
    // A slower stretch ahead (a turn): be down to its speed by the time we get there.
    let dist = L.length - this.s[i]!;
    for (let r = this.rp[i]! + 1; r < route.length && dist < 80; r++) {
      const N = this.graph.links[route[r]!]!;
      const vt = N.limit * d.v0f;
      if (vt < v) {
        const need = (vt * vt - v * v) / (2 * Math.max(1, dist - 1));
        if (need < -0.2) a = Math.min(a, Math.max(-d.b * 1.5, need * 1.2));
      }
      dist += N.length;
    }
    // Stop lines and other reasons to stop short: as a car standing there.
    this.personBrake = 0;
    const stopAt = this.stopDistance(i, t, walkers);
    if (stopAt < Infinity) a = Math.min(a, idm(d, v, v0, Math.max(0.01, stopAt), v));
    if (this.lineStop < Infinity) a = Math.min(a, idm(d, v, v0, Math.max(0.01, this.lineStop + d.s0 - 1), v));
    // A stop to make (a bus stop, a delivery): come to rest with the front there.
    const st = this.stopsOf[i]![0];
    let stopHere = Infinity;
    if (this.parked[i]) a = Math.min(a, -MAX_BRAKE);
    else if (st) {
      let dist = -this.s[i]!;
      for (let r = this.rp[i]!; r < route.length && dist < 120; r++) {
        if (route[r] === st.link) {
          stopHere = dist + st.s;
          break;
        }
        dist += this.graph.links[route[r]!]!.length;
      }
      if (stopHere < -1.5) this.stopsOf[i]!.shift(); // missed it (came in past it): skip
      else if (stopHere < Infinity) a = Math.min(a, idm(d, v, v0, Math.max(0.01, stopHere + d.s0 - 0.3), v));
    }
    const nearest = Math.min(stopAt, this.lineStop);
    this.holding[i] = nearest < Infinity && nearest < 3 + (v * v) / (2 * d.b) ? 1 : 0;
    // Braking for someone in the road against the lights: sometimes a honk too.
    if (this.personBrake > TRAFFIC.hornBrake && d.horn > 1 - TRAFFIC.hornAtPerson && this.hornCool[i] === 0) this.honk(i, 'person', this.personAt[0]!, this.personAt[1]!);
    // Lights: brake lights when slowing, indicators before a turn or during a lane change.
    let lights = a < -0.6 || (v < 0.5 && a <= 0) ? LIGHT_BRAKE : 0;
    let ahead = L.length - this.s[i]!;
    for (let r = this.rp[i]! + 1; r < route.length && ahead < 45; r++) {
      const N = this.graph.links[route[r]!]!;
      if (N.kind === 'connector' && N.turn !== 'straight') {
        lights |= N.turn === 'left' ? LIGHT_LEFT : LIGHT_RIGHT;
        break;
      }
      ahead += N.length;
    }
    if (L.kind === 'connector' && L.turn !== 'straight') lights |= L.turn === 'left' ? LIGHT_LEFT : LIGHT_RIGHT;
    if (this.lcLat[i] !== 0) lights |= this.lcLat[i]! > 0 ? LIGHT_LEFT : LIGHT_RIGHT;
    if (this.hornT[i]! > 0) lights |= LIGHT_HORN;
    if (this.parked[i] === 2 || (this.parked[i] === 1 && this.records.get(this.rec[i]!)?.kind !== 'bus')) lights = (lights & ~(LIGHT_LEFT | LIGHT_RIGHT)) | LIGHT_HAZARD;
    else if (this.parked[i] === 1 || (stopHere < 40 && stopHere > 1)) lights |= LIGHT_RIGHT; // pulling in, or about to pull out
    this.lights[i] = lights;
    return a;
  }

  /**
   * Distance (front bumper) to the nearest place driver i has to stop short of: a red or amber
   * light, a junction they may not enter yet, a crossing to keep clear, a conflict point someone
   * is in, a person in the road. Infinity: none.
   */
  private stopDistance(i: number, t: number, walkers: Walkers | null): number {
    const L = this.graph.links[this.link[i]!]!;
    const route = this.routes[i]!;
    const d = this.drivers[i]!;
    const v = this.v[i]!;
    const s = this.s[i]!;
    let stop = Infinity;
    this.lineStop = Infinity;
    const braking = (v * v) / (2 * d.b);
    if (L.kind === 'lane') {
      const nx = route[this.rp[i]! + 1];
      const C = nx !== undefined && this.graph.links[nx]!.kind === 'connector' ? nx : undefined;
      const toLine = L.stopAt - s;
      // Crossings with lights of their own along the lane: stop at red, and at amber if we can.
      for (const lt of L.lights) {
        const to = lt.at - s;
        if (to < -0.5 || to > Math.max(40, braking + 15)) continue;
        const l = lightAt(lt.plan, L.approach, t, this.light);
        if (l.light === 'red' || (l.light === 'amber' && to > braking + 1)) {
          this.lineStop = Math.min(this.lineStop, Math.max(0.01, to));
          this.noteRed(i, to);
        }
      }
      if (C !== undefined && this.committed[i] !== C && toLine > -1) {
        const window = Math.max(30, braking + 15);
        if (toLine < window) {
          const ok = this.mayEnter(i, C, t, toLine);
          // Committed once too close to stop comfortably, or right at the line.
          if (ok && (toLine <= braking + 2 || toLine < 4)) this.committed[i] = C;
          else if (!ok) {
            this.lineStop = Math.min(this.lineStop, Math.max(0.01, toLine));
            const J = this.graph.junctions[this.graph.links[C]!.junction]!;
            if (J.plan && lightAt(J.plan, this.graph.links[C]!.approach, t, this.light).light === 'red') this.noteRed(i, toLine);
          }
        }
      }
      // Keep crossings clear: don't stop on one in a queue.
      const lead = this.leaderOf[i]!;
      if (lead >= 0 && this.v[lead]! < 3) {
        const leadRear = s + this.gapTo(i, lead);
        for (const [f, e] of L.keepClear) {
          if (f < s + 0.5 || f - s > 40) continue;
          if (leadRear < e + this.len[i]! + d.s0) stop = Math.min(stop, Math.max(0.01, f - 1 - s));
          break;
        }
      }
    }
    // Conflict points someone is standing in, on the connector we're on or about to take.
    const conn = L.kind === 'connector' ? L : null;
    const after = route[this.rp[i]! + 1];
    const nextC = L.kind === 'lane' && after !== undefined && this.graph.links[after]!.kind === 'connector' ? after : undefined;
    const checks: Array<[Link, number]> = [];
    if (conn) checks.push([conn, -s]);
    else if (nextC !== undefined && (this.committed[i] === nextC || L.length - s < 25)) checks.push([this.graph.links[nextC]!, L.length - s]);
    for (const [C, offset] of checks) {
      for (const c of C.conflicts) {
        const at = offset + c.s; // distance from our front to the conflict point
        if (at <= 0) continue; // across it already: stopping now would only block it
        if (this.blocks(c.other, c.sOther, i, at, c.yields, c.mutual, c.merge)) stop = Math.min(stop, Math.max(0.01, at - TRAFFIC.conflictZone));
      }
    }
    // People in the road ahead (or about to step into it).
    if (walkers && (!this.near || this.isNear(i))) stop = Math.min(stop, this.peopleAhead(i, walkers, braking + TRAFFIC.lookPeople));
    return stop;
  }

  /**
   * Driver i is waiting at a red light `to` m ahead: at the head of the queue, now and then
   * someone will be slow to notice it turn green (TRAFFIC.distracted).
   */
  private noteRed(i: number, to: number): void {
    if (to > 4 || this.v[i]! > 0.3 || this.atRed[i]) return;
    this.atRed[i] = 1;
    if (this.slow[i]! > 0 && this.traits.next() < this.slow[i]!) this.extraStart[i] = this.traits.range(TRAFFIC.distractedDelay[0], TRAFFIC.distractedDelay[1]);
  }

  private isNear(i: number): boolean {
    this.frontAndRear(i, this.p, this.q);
    return this.near!(this.p[0]!, this.p[1]!);
  }

  /**
   * Whether someone on link `other` is in i's way at its conflict point (sOther on theirs, `mine`
   * m ahead of i's front): across it already; or near it and with priority over i; or, where
   * neither has priority, near it and nearer than i (ties by id). Settles who goes when two are
   * in a junction at once.
   */
  private blocks(other: number, sOther: number, i: number, mine: number, yields: boolean, mutual: boolean, merge: boolean): boolean {
    const z = TRAFFIC.conflictZone;
    const near = (j: number, front: number): boolean => {
      if (front - this.len[j]! > sOther + z || front < sOther - z) return false;
      // Past where two merging paths meet, they're simply the car in front (see leader()).
      if (front >= sOther) return !merge;
      if (yields) return true;
      if (!mutual) return false;
      const theirs = sOther - front;
      return theirs < mine - 0.2 || (Math.abs(theirs - mine) <= 0.2 && this.rec[j]! < this.rec[i]!);
    };
    for (const j of this.onLink[other]!) if (j !== i && near(j, this.s[j]!)) return true;
    // Someone on the lane before it, committed to it and already nosing in.
    const O = this.graph.links[other]!;
    if (O.from >= 0) {
      const j = this.onLink[O.from]![0];
      if (j !== undefined && j !== i && this.committed[j] === other && near(j, this.s[j]! - this.graph.links[O.from]!.length)) return true;
    }
    return false;
  }

  /**
   * May driver i, `toLine` m short of the stop line, go into connector C now? Signals, room on
   * the far side, and gaps in the traffic they give way to.
   */
  private mayEnter(i: number, C: number, t: number, toLine: number): boolean {
    const Cn = this.graph.links[C]!;
    const J = this.graph.junctions[Cn.junction]!;
    const d = this.drivers[i]!;
    const v = this.v[i]!;
    let green = true;
    if (J.plan) {
      const l = lightAt(J.plan, Cn.approach, t, this.light);
      green = l.light === 'green';
      if (this.boxed[i] && !green && !this.sneaking(i, t)) this.boxed[i] = 0;
      if (this.boxed[i]) {
        // Waited at the line on green to turn across the oncoming traffic: as good as in the
        // junction already, so it goes once that traffic stops (see TRAFFIC.boxClear).
      } else if (l.light === 'red') return false;
      else if (l.light === 'amber') {
        // Stop if it can be done without braking hard; go if not (the dilemma zone).
        if (toLine > (v * v) / (2 * d.b) + 1) return false;
      }
    }
    // Room on the far side for the whole car.
    if (!this.roomAfter(i, Cn)) return false;
    // Crawling in a queue on the main road: let in someone who's waited long at a side road.
    if (!J.plan && v > 0.3 && v < TRAFFIC.letInSpeed && toLine > (v * v) / (2 * d.b) + 0.5) {
      for (const c of Cn.conflicts) {
        if (c.yields || c.mutual) continue;
        const O = this.graph.links[c.other]!;
        const j = O.from >= 0 ? this.onLink[O.from]![0] : undefined;
        if (j === undefined || j === i || !this.holding[j] || this.stillT[j]! < TRAFFIC.letIn) continue;
        if (this.graph.links[O.from]!.stopAt - this.s[j]! > 3 || this.routes[j]![this.rp[j]! + 1] !== c.other) continue;
        if (this.roomAfter(j, O)) return false;
      }
    }
    // Traffic we give way to, and first come first served where nobody has priority.
    const L = this.graph.links[this.link[i]!]!;
    const toJunction = L.length - this.s[i]!;
    // Clearing the junction after the green: only those already on their way are in the way.
    const clearing = !green && this.boxed[i] === 1;
    for (const c of Cn.conflicts) {
      // Nobody drives into a junction across someone already crossing their path in it.
      for (const j of this.onLink[c.other]!) if (j !== i && this.s[j]! - this.len[j]! < c.sOther + TRAFFIC.conflictZone) return false;
      const standing = v < 0.3 ? d.startDelay : 0;
      const myArrive = standing + travelTime(toJunction + c.s - TRAFFIC.conflictZone, v, d.a, Cn.limit);
      const myClear = travelTime(toJunction + c.s + this.len[i]! + TRAFFIC.conflictZone, v, d.a, Cn.limit);
      const foe = this.foeArrival(c.other, c.sOther, i);
      if (foe.inside) return false;
      if (foe.t === Infinity || (clearing && !foe.committed)) continue;
      // With priority, but someone who should give way has pulled out already: let them go.
      if (!c.yields && !c.mutual) {
        if (foe.committed && foe.t < myClear + 0.5) return false;
        continue;
      }
      if (c.yields) {
        const need = Math.max(d.gap * (c.merge ? 0.85 : 1), myClear + 1);
        if (foe.t < need) {
          // At the line on green, waiting for a gap: pulled forward into the junction.
          if (J.plan && green && toLine < 2.5 && Cn.turn === 'left') this.boxed[i] = 1;
          return false;
        }
      } else {
        // First come: a foe already committed goes first; otherwise whoever gets there first.
        if (foe.committed) return false;
        if (foe.t < myArrive - 0.3 || (Math.abs(foe.t - myArrive) <= 0.3 && foe.id < this.rec[i]!)) return false;
        if (foe.t < myClear + 0.5 && foe.t <= myArrive + 1) return false;
      }
    }
    return true;
  }

  /**
   * Whether boxed driver i may still clear the junction: up to TRAFFIC.boxClear s after the
   * amber and all-red that end their green.
   */
  private sneaking(i: number, t: number): boolean {
    const route = this.routes[i]!;
    const C = route[this.rp[i]! + 1];
    if (C === undefined) return false;
    const Cn = this.graph.links[C]!;
    const plan = this.graph.junctions[Cn.junction]?.plan;
    return !!plan && lightAt(plan, Cn.approach, t - plan.allRed - TRAFFIC.boxClear).light !== 'red';
  }

  /** Whether vehicle i is in a junction with lights, or pulled forward to turn in one, and its green is over. */
  private clearingAfterGreen(i: number): boolean {
    const L = this.graph.links[this.link[i]!]!;
    const C = L.kind === 'connector' ? L : this.boxed[i] === 1 ? this.graph.links[this.routes[i]![this.rp[i]! + 1]!] : undefined;
    const plan = C ? this.graph.junctions[C.junction]?.plan : undefined;
    return !!plan && lightAt(plan, C!.approach, this.now).light !== 'green';
  }

  /** Free-flow time along links (s). */
  private timeOf(links: number[]): number {
    let t = 0;
    for (const k of links) {
      const L = this.graph.links[k]!;
      t += L.length / L.limit;
    }
    return t;
  }

  /** Whether there's room for vehicle i beyond connector Cn, counting others already headed there. */
  private roomAfter(i: number, Cn: Link): boolean {
    const out = this.graph.links[Cn.to]!;
    let room = out.length;
    let speed = out.limit;
    const on = this.onLink[Cn.to]!;
    if (on.length) {
      const j = on[on.length - 1]!;
      room = this.s[j]! - this.len[j]!;
      speed = this.v[j]!;
    } else if (out.next.length === 0) room = Infinity; // a sink: they're gone
    // Others in the junction, or committed to it, going the same way.
    for (const c of this.graph.junctions[Cn.junction]!.connectors) {
      const C2 = this.graph.links[c]!;
      if (C2.to !== Cn.to) continue;
      for (const j of this.onLink[c]!) if (j !== i) room -= this.len[j]! + 2;
      const before = this.onLink[C2.from]!;
      const j = before[0];
      if (j !== undefined && j !== i && this.committed[j] === c) room -= this.len[j]! + 2;
    }
    // A moving queue makes room as we go.
    if (speed > 2) room += speed * 1.5;
    return room >= this.len[i]! + this.drivers[i]!.s0 + TRAFFIC.clearRoom;
  }

  /**
   * When the first vehicle on (or heading for) connector `other` will reach the point sOther on
   * it: in seconds, Infinity if nobody's coming; `inside` if someone's at it already.
   */
  private foeArrival(other: number, sOther: number, i: number): { t: number; inside: boolean; committed: boolean; id: number } {
    const z = TRAFFIC.conflictZone;
    let best = Infinity;
    let committed = false;
    let id = -1;
    for (const j of this.onLink[other]!) {
      if (j === i) continue;
      const front = this.s[j]!;
      if (front - this.len[j]! > sOther + z) continue; // past it
      if (front >= sOther - z) return { t: 0, inside: true, committed: true, id: this.rec[j]! };
      const tt = travelTime(sOther - z - front, this.v[j]!, this.drivers[j]!.a, this.graph.links[other]!.limit);
      if (tt < best) {
        best = tt;
        committed = true;
        id = this.rec[j]!;
      }
    }
    // Coming down the lane before it (and the links before that), going this way.
    const O = this.graph.links[other]!;
    let frontier: Array<[number, number]> = [[O.from, 0]];
    for (let depth = 0; depth < 3 && frontier.length; depth++) {
      const nextF: Array<[number, number]> = [];
      for (const [lk, beyond] of frontier) {
        const Lk = this.graph.links[lk]!;
        let blocked = false;
        // Front to back: nobody gets there before the one in front of them.
        for (const j of this.onLink[lk]!) {
          if (j === i) continue;
          const r = this.routes[j]!;
          const goes = r.indexOf(other, this.rp[j]!);
          const dist = Lk.length - this.s[j]! + beyond + sOther - z;
          if (this.holding[j] && this.committed[j] !== other) {
            // Waiting at a line (a red light, or giving way themselves): those behind wait too.
            // Someone waiting to go our way could go any moment (unless at a red light): from standing.
            // At amber they've stopped for it; only someone waiting in the box still goes (once
            // they've set off, they're committed, and those with priority wait for them too).
            const plan = this.graph.junctions[O.junction]?.plan;
            const notGreen = !!plan && lightAt(plan, O.approach, this.now).light !== 'green';
            const clearing = notGreen && this.boxed[j] === 1 && this.sneaking(j, this.now);
            // ...but otherwise whoever has waited longer goes first.
            const sooner = this.stillT[i]! > this.stillT[j]! + 1 || (Math.abs(this.stillT[i]! - this.stillT[j]!) <= 1 && this.rec[i]! < this.rec[j]!);
            if (goes >= 0 && goes <= this.rp[j]! + 4 && (clearing || (!notGreen && !sooner))) {
              const tt = this.drivers[j]!.startDelay + travelTime(dist, 0, this.drivers[j]!.a, Lk.limit);
              if (tt < best) {
                best = tt;
                committed = false;
                id = this.rec[j]!;
              }
            }
            blocked = true;
            break;
          }
          if (goes < 0 || goes > this.rp[j]! + 4 || dist > 150) continue;
          const tt = travelTime(dist, this.v[j]!, this.drivers[j]!.a, Lk.limit * this.drivers[j]!.v0f);
          if (tt < best) {
            best = tt;
            committed = this.committed[j] === other;
            id = this.rec[j]!;
          }
          break;
        }
        if (!blocked && !this.onLink[lk]!.length) for (const pv of Lk.prev) nextF.push([pv, beyond + Lk.length]);
      }
      frontier = nextF;
    }
    return { t: best, inside: false, committed, id };
  }

  /**
   * Distance to stop short of the nearest person in vehicle i's path within `look` m; Infinity if
   * none. In the path: on the carriageway in it now; stepping into it from the kerb; on the
   * carriageway and walking so as to be in it before the car is by (up to TRAFFIC.foresee s
   * ahead); or, for drivers who give way there (TRAFFIC.zebraYield), waiting at a zebra on the
   * way, if they can stop comfortably. Notes in personBrake how hard they must brake for anyone
   * in the road against the lights.
   */
  private peopleAhead(i: number, walkers: Walkers, look: number): number {
    const route = this.routes[i]!;
    const p = this.p;
    const d = this.drivers[i]!;
    const v = this.v[i]!;
    const halfW = this.wid[i]! / 2 + 0.45;
    const halfLeaving = this.wid[i]! / 2 + TRAFFIC.leavingMargin;
    // Waited a while for people stepping out one after another: look only a moment ahead, so the
    // driver edges forward into the next gap (and those at the kerb then wait for a moving car).
    // So too clearing a junction with lights after its green: not stopping in it as people step
    // off for the next stage.
    const clearing = this.clearingAfterGreen(i);
    const horizon = clearing || this.stillT[i]! > TRAFFIC.edgeForwardAfter ? TRAFFIC.edgeForwardLook : TRAFFIC.foresee;
    // Sample points along the path ahead, every 2 m; and zebras on the way (from, to, m ahead).
    const pts: number[] = [];
    const zebras: number[] = [];
    let lk = this.rp[i]!;
    let s = this.s[i]!;
    let along = 0;
    let L = this.graph.links[route[lk]!]!;
    const roadY = L.y;
    const addZebras = (Lk: Link, from: number, base: number) => {
      for (const [f, t] of Lk.zebras) if (t > from) zebras.push(base + f - from, base + t - from);
    };
    addZebras(L, s, 0);
    while (along <= look) {
      while (s > L.length && lk < route.length - 1) {
        s -= L.length;
        lk++;
        L = this.graph.links[route[lk]!]!;
        addZebras(L, 0, along - s);
      }
      this.graph.pointAt(route[lk]!, s, p);
      pts.push(p[0]!, p[1]!, along);
      s += 2;
      along += 2;
    }
    if (pts.length < 3) return Infinity;
    const mid = Math.floor(pts.length / 6) * 3;
    const cx = pts[mid]!;
    const cz = pts[mid + 1]!;
    const r = look / 2 + 6;
    let best = Infinity;
    let against = false;
    let ax0 = 0;
    let az0 = 0;
    // Heading at the front: someone beside the car, not ahead of it, isn't in its way.
    this.frontAndRear(i, this.fa, this.ra);
    const fx0 = this.fa[0]!;
    const fz0 = this.fa[1]!;
    const hdx = fx0 - this.ra[0]!;
    const hdz = fz0 - this.ra[1]!;
    const hn = Math.hypot(hdx, hdz) || 1;
    const vc = Math.max(v, 1.5);
    const yields = d.courtesy < TRAFFIC.zebraYield;
    const comfy = (v * v) / (2 * d.b * 1.2);
    walkers.forEachNear(cx, roadY, cz, r, (px, py, pz, vx, vz, flags = 0) => {
      if (((px - fx0) * hdx + (pz - fz0) * hdz) / hn < -0.3) return;
      const onRoad = py < roadY + 0.08;
      const speed = Math.hypot(vx, vz);
      let found = Infinity;
      for (let k = 0; k < pts.length; k += 3) {
        const ax = pts[k]!;
        const az = pts[k + 1]!;
        const dist = pts[k + 2]!;
        if (dist >= best || dist >= found) break;
        // In the path now (within its width: their height can't tell, as a navmesh smooths over
        // a kerb; someone walking out of it is given less room once they're past the car's side,
        // so drivers move off behind them, not when the whole path is clear), or about to be
        // (walking into it from the kerb, or across the carriageway).
        const leaving = speed > 0.3 && (px - ax) * vx + (pz - az) * vz > 0;
        let hit = leaving ? segDist(px, pz, ax, az, pts[k + 3] ?? ax, pts[k + 4] ?? az) < halfLeaving : Math.hypot(px - ax, pz - az) < halfW;
        if (!hit && speed > 0.3) {
          if (onRoad) {
            // Where they'll be: closest to this point of the path, before the car is past it.
            const tStar = ((ax - px) * vx + (az - pz) * vz) / (speed * speed);
            if (tStar > 0 && tStar < horizon && tStar < dist / vc + 2) {
              hit = Math.hypot(px + vx * tStar - ax, pz + vz * tStar - az) < halfW;
            }
          } else if (speed > 0.5) {
            const fx = px + vx * 1.5;
            const fz = pz + vz * 1.5;
            const now = Math.hypot(px - ax, pz - az);
            const soon = Math.hypot(fx - ax, fz - az);
            hit = soon < halfW && soon < now - 0.4;
          }
        }
        if (hit) {
          found = dist;
          break;
        }
      }
      // Waiting at a zebra on the way: give way, if they can stop comfortably.
      if (found === Infinity && yields && flags & WALKER_WAITING && zebras.length) {
        for (let z = 0; z < zebras.length; z += 2) {
          const f = zebras[z]!;
          if (f - 1 - TRAFFIC.peopleMargin < comfy) continue;
          if (f >= best) break;
          // At either end of it: near the path's point there, within the road's width and a step.
          const k = Math.min(pts.length - 3, Math.max(0, Math.round((f + zebras[z + 1]!) / 4) * 3));
          const ax = pts[k]!;
          const az = pts[k + 1]!;
          const alongP = ((px - ax) * hdx + (pz - az) * hdz) / hn;
          if (Math.abs(alongP) < (zebras[z + 1]! - f) / 2 + 1.2 && Math.hypot(px - ax, pz - az) < 9) {
            found = f;
            break;
          }
        }
      }
      if (found < best) {
        best = found;
        against = (flags & WALKER_AGAINST) !== 0;
        ax0 = px;
        az0 = pz;
      }
    });
    if (best === Infinity) return Infinity;
    const stop = Math.max(0.01, best - TRAFFIC.peopleMargin);
    if (against) {
      this.personBrake = (v * v) / (2 * stop);
      this.personAt[0] = ax0;
      this.personAt[1] = az0;
    }
    return stop;
  }

  /** MOBIL: change lane if it's worth it and safe, or if the route needs it. */
  private changeLane(i: number, t: number): void {
    if (this.lcLat[i] !== 0) return;
    const L = this.graph.links[this.link[i]!]!;
    if (L.kind !== 'lane' || (L.left < 0 && L.right < 0)) return;
    if (this.near && !this.isNear(i)) return;
    const route = this.routes[i]!;
    const nextLink = route[this.rp[i]! + 1];
    const toEnd = L.length - this.s[i]!;
    // Where the route needs us to be: the lane its next connector starts from.
    const need = nextLink !== undefined ? this.graph.links[nextLink]!.from : -1;
    const mandatory = need >= 0 && need !== L.index ? (L.left === need ? L.left : L.right === need ? L.right : -1) : -1;
    const d = this.drivers[i]!;
    const v = this.v[i]!;
    const lead = this.q;
    this.leader(i, lead);
    const aNow = idm(d, v, L.limit * d.v0f, lead[0]!, v - lead[1]!);
    // Stuck behind someone double-parked: get round them, and back into this lane after if the
    // route needs it (the change back is then a mandatory one).
    const j0 = this.leaderOf[i]!;
    const round = j0 >= 0 && this.parked[j0] === 2 && this.link[j0] === L.index && this.gapTo(i, j0) < 15;
    for (const target of [L.left, L.right]) {
      if (target < 0) continue;
      const T = this.graph.links[target]!;
      // The new leader and follower in the target lane.
      let nl = -1;
      let nf = -1;
      for (const j of this.onLink[target]!) {
        if (this.s[j]! >= this.s[i]!) nl = j;
        else {
          nf = j;
          break;
        }
      }
      const gapAhead = nl >= 0 ? this.s[nl]! - this.len[nl]! - this.s[i]! : Infinity;
      const gapBehind = nf >= 0 ? this.s[i]! - this.len[i]! - this.s[nf]! : Infinity;
      if (gapAhead < 1 || gapBehind < 1) continue;
      const aNew = idm(d, v, T.limit * d.v0f, gapAhead, v - (nl >= 0 ? this.v[nl]! : v));
      let followerCost = 0;
      if (nf >= 0) {
        const df = this.drivers[nf]!;
        const vf = this.v[nf]!;
        const aF = idm(df, vf, T.limit * df.v0f, gapBehind, vf - v);
        if (aF < -TRAFFIC.mobilSafe) continue; // unsafe
        const aFbefore = idm(df, vf, T.limit * df.v0f, nl >= 0 ? this.s[nl]! - this.len[nl]! - this.s[nf]! : Infinity, vf - (nl >= 0 ? this.v[nl]! : vf));
        followerCost = aFbefore - aF;
      }
      if (aNew < -TRAFFIC.mobilSafe) continue;
      const isMandatory = target === mandatory;
      const urgency = isMandatory ? Math.max(0, 1 - toEnd / 120) * 3 : 0;
      const gain = aNew - aNow - d.politeness * followerCost + urgency;
      // Discretionary changes only where the route can carry on from the new lane.
      if (!isMandatory && !round && (mandatory >= 0 || toEnd < 30)) continue;
      if (gain <= TRAFFIC.mobilThreshold && !(isMandatory && gain > -0.5)) continue;
      // A discretionary change carries on from the new lane, re-planned to the same destination,
      // but not if that means going the long way round (out of the lane for a turn, say).
      let replanned: number[] | null = null;
      if (!isMandatory && !round && nextLink !== undefined) {
        const rest = this.graph.route(target, route[route.length - 1]!);
        if (!rest.length || this.timeOf(rest) > this.timeOf(route.slice(this.rp[i]!)) + TRAFFIC.detourSlack) continue;
        replanned = [...route.slice(0, this.rp[i]!), ...rest];
      }
      this.link[i] = target;
      route[this.rp[i]!] = target;
      if (replanned) this.routes[i] = replanned;
      // Drawn sliding across from the old lane (an offset to the right of the new one when moving left).
      const w = (L.width + T.width) / 2;
      this.lcLat[i] = target === L.left ? w : -w;
      this.lcFrom[i] = L.index;
      void t;
      return;
    }
  }

  /**
   * If anyone is in the stretch vehicle i's front swept this tick (from s0 to its front now, and
   * a little ahead), puts it back short of them and stops it dead.
   */
  private backstop(i: number, walkers: Walkers, s0: number): void {
    const s1 = this.s[i]!;
    if (s1 <= s0 + 1e-6 && this.v[i]! < 0.05) return;
    const L = this.graph.links[this.link[i]!]!;
    const p = this.p;
    this.graph.pointAt(L.index, s1, p);
    const fx = p[0]!;
    const fz = p[1]!;
    const hx = p[2]!;
    const hz = p[3]!;
    const halfW = this.wid[i]! / 2 + 0.25;
    const swept = s1 - s0;
    let hitAt = Infinity;
    walkers.forEachNear(fx, L.y, fz, swept + halfW + 1, (px, py, pz) => {
      if (Math.abs(py - L.y) > 1.2) return;
      const a = (px - fx) * hx + (pz - fz) * hz; // ahead of the front (+)
      const l = Math.abs((px - fx) * -hz + (pz - fz) * hx);
      if (l > halfW || a > 0.25 + 0.25 || a < -swept - 0.25) return;
      hitAt = Math.min(hitAt, a);
    });
    if (hitAt === Infinity) return;
    // Back to 0.3 m short of them (never behind where it was).
    this.s[i] = Math.max(s0, s1 + hitAt - 0.55);
    this.v[i] = 0;
    this.acc[i] = 0;
    this.emergencies++;
  }

  /** Horns (frustration with the car in front, braking for someone against the lights) and stops (dwelling, then on). */
  private hornsAndStops(dt: number, t: number): void {
    const P = TRAFFIC;
    for (const i of this.alive) {
      this.hornT[i] = Math.max(0, this.hornT[i]! - dt);
      if (this.v[i]! > 1) this.atRed[i] = 0;
      this.hornCool[i] = Math.max(0, this.hornCool[i]! - dt);
      const d = this.drivers[i]!;
      // Dwelling at a stop.
      if (this.parked[i]) {
        this.dwellT[i] = this.dwellT[i]! - dt;
        if (this.dwellT[i]! <= 0) {
          this.parked[i] = 0;
          this.stillT[i] = 0;
          this.stopsOf[i]!.shift();
        }
      } else {
        const st = this.stopsOf[i]![0];
        if (st && st.link === this.link[i] && this.v[i]! < 0.1 && Math.abs(st.s - this.s[i]!) < 1.5) {
          this.parked[i] = st.delivery ? 2 : 1;
          this.dwellT[i] = st.dwell;
        }
      }
      // The car in front standing with nothing stopping it.
      const j = this.leaderOf[i]!;
      let stuck = false;
      if (j >= 0 && this.v[i]! < 0.5 && this.v[j]! < 0.1 && this.parked[j] !== 1 && this.gapTo(i, j) < 8) {
        const jj = this.leaderOf[j]!;
        const free = jj < 0 || this.gapTo(j, jj) > 8;
        stuck = this.parked[j] === 2 || (free && !this.holding[j]);
      }
      if (stuck) {
        if (this.frust[i] === 0) this.hornNext[i] = this.hornDelay(d);
        this.frust[i] = this.frust[i]! + dt;
        if (this.frust[i]! >= this.hornNext[i]!) {
          this.p[0] = this.p[1] = 0;
          this.frontAndRear(j, this.fa, this.ra);
          this.honk(i, 'stalled', (this.fa[0]! + this.ra[0]!) / 2, (this.fa[1]! + this.ra[1]!) / 2);
          // Again, a while later, while it goes on.
          this.hornNext[i] = this.frust[i]! + P.hornRepeat * Math.exp(P.hornSpread * this.traits.normal(0, 1));
        }
      } else {
        this.frust[i] = 0;
        this.hornNext[i] = Infinity;
      }
    }
    void t;
  }

  /** How long driver d waits before honking at a car standing in front of them for no reason (s; Infinity: they won't). */
  private hornDelay(d: Driver): number {
    const P = TRAFFIC;
    if (d.horn < P.hornNever) return Infinity;
    // The readier (higher horn), the sooner: a lognormal around the median, shifted by the trait.
    const z = this.traits.normal(0, 1);
    return P.hornWait * Math.exp(P.hornSpread * z) * (1.6 - (d.horn - P.hornNever) / (1 - P.hornNever));
  }

  /** Vehicle i sounds its horn, at something at (tx, tz). */
  private honk(i: number, cause: HornCause, tx: number, tz: number): void {
    if (this.hornCool[i]! > 0) return;
    this.hornT[i] = TRAFFIC.hornLength * this.traits.range(0.6, 1.6);
    this.hornCool[i] = this.hornT[i]! + 0.8;
    this.frontAndRear(i, this.fa, this.ra);
    this.horns.push({ vehicle: this.rec[i]!, x: this.fa[0]!, y: this.graph.links[this.link[i]!]!.y, z: this.fa[1]!, cause, tx, tz });
    this.hornCount[cause]++;
  }

  /** Front and rear bumper positions (x, z) of vehicle i into f and r. */
  private frontAndRear(i: number, f: Float64Array, r: Float64Array): void {
    const li = this.link[i]!;
    const s = this.s[i]!;
    this.graph.pointAt(li, s, f);
    const back = s - this.len[i]!;
    if (back >= 0 || this.rp[i] === 0) this.graph.pointAt(li, back, r);
    else {
      const prev = this.routes[i]![this.rp[i]! - 1]!;
      this.graph.pointAt(prev, this.graph.links[prev]!.length + back, r);
    }
  }
}

/** Seconds to cover `dist` m from speed v, accelerating at a up to vmax. */
export function travelTime(dist: number, v: number, a: number, vmax: number): number {
  if (dist <= 0) return 0;
  const vm = Math.max(vmax, v, 0.5);
  const tAcc = (vm - v) / a;
  const dAcc = ((v + vm) / 2) * tAcc;
  if (dist <= dAcc) return (-v + Math.sqrt(v * v + 2 * a * dist)) / a;
  return tAcc + (dist - dAcc) / vm;
}

function pickWeighted(items: Array<{ sink: number; weight: number }>, rng: Rng): number {
  const total = items.reduce((s, x) => s + x.weight, 0);
  let u = rng.next() * total;
  for (const x of items) {
    u -= x.weight;
    if (u <= 0) return x.sink;
  }
  return items[items.length - 1]!.sink;
}

/** Distance from (px, pz) to the segment from (ax, az) to (bx, bz). */
function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  const u = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0;
  return Math.hypot(px - ax - u * dx, pz - az - u * dz);
}
