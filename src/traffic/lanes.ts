/**
 * The lane graph (docs/engine/traffic.md): what vehicles drive on, built from a map's roads,
 * junctions, crossings and signals.
 *
 * A link is either a lane (one drive or bus lane of a road, a straight line down its middle) or
 * a connector (a curve across a junction from the end of one lane to the start of another:
 * straight on, left or right). Connectors that cross or merge have conflicts, each with who gives
 * way. A lane that starts at no junction is a source (vehicles come into the map there); one that
 * ends at no junction is a sink (they leave). Put those out of sight.
 */
import type { Rect } from '../world/builder';
import type { MapDef } from '../world/map';
import type { Approach, CrossingDef, JunctionDef, LaneUse, RoadDef } from '../world/streets';
import { defaultPlan, resolvePlan, walkClearance, type SignalPlan } from './signals';

export type Turn = 'straight' | 'left' | 'right';

export interface Conflict {
  /** The other connector. */
  other: number;
  /** Where on each the paths meet (m from their starts). */
  s: number;
  sOther: number;
  /** Paths join (into the same lane) rather than cross. */
  merge: boolean;
  /** This connector gives way to the other. */
  yields: boolean;
  /** Neither has priority: first come, first served. */
  mutual: boolean;
}

export interface Link {
  index: number;
  id: string;
  kind: 'lane' | 'connector';
  /** The path: points and the distance along it at each. */
  x: Float64Array;
  z: Float64Array;
  cum: Float64Array;
  length: number;
  y: number;
  /** Speed limit, or the speed a turn can be taken at (m/s). */
  limit: number;
  use: LaneUse;
  width: number;
  /** Links that follow this one. */
  next: number[];
  /** Links that lead into this one. */
  prev: number[];
  /** Lanes: the road, lane index, neighbouring lanes going the same way (-1: none). */
  road: string;
  lane: number;
  left: number;
  right: number;
  /** Lanes: where to stop before the junction at its end (m from the start): short of any crossing there. */
  stopAt: number;
  /** Lanes: stretches that must be kept clear (crossings), [from, to] m along. */
  keepClear: Array<[number, number]>;
  /** Lanes: zebra crossings (people have priority), [from, to] m along. */
  zebras: Array<[number, number]>;
  /** Lanes: crossings with lights of their own (mid-block): where to stop (m along) and their plan. */
  lights: Array<{ at: number; plan: SignalPlan }>;
  /** Connectors: the junction (index into LaneGraph.junctions), the lanes they join, the turn. */
  junction: number;
  from: number;
  to: number;
  turn: Turn;
  /** Connectors: the heading traffic enters the junction on. */
  approach: Approach;
  /** Connectors: priority of the approach (higher goes first at junctions without signals). */
  rank: number;
  conflicts: Conflict[];
  /** Lanes: vehicles enter the map here / leave it at the end. */
  source: boolean;
  sink: boolean;
}

export interface JunctionInfo {
  index: number;
  id: string;
  rect: Rect;
  y: number;
  /** Signal timings, or null: priority to `major`, the others give way. */
  plan: SignalPlan | null;
  major: 'x' | 'z';
  connectors: number[];
}

/** Lateral acceleration drivers accept in a turn (m/s²): sets a turn's speed. */
const TURN_LATERAL = 2.2;
/** Distance between conflicting paths that counts as meeting (m). */
const MEET = 2.2;

/** A stop on a lane (StopDef): where a vehicle's front comes to rest, m along the lane. */
export interface LaneStop {
  id: string;
  link: number;
  s: number;
}

export class LaneGraph {
  readonly links: Link[] = [];
  readonly junctions: JunctionInfo[] = [];
  readonly sources: number[] = [];
  readonly sinks: number[] = [];
  /** Stops (bus stops) on lanes. */
  readonly stops: LaneStop[] = [];
  private readonly byId = new Map<string, number>();

  constructor(map: Pick<MapDef, 'roads' | 'junctions' | 'crossings' | 'signals' | 'stops'>) {
    const roads = map.roads ?? [];
    const crossings = map.crossings ?? [];
    // Lanes.
    for (const r of roads) {
      const [x0, z0, x1, z1] = r.rect;
      let c = r.axis === 'x' ? z0 : x0;
      r.lanes.forEach((ld, k) => {
        const mid = c + ld.width / 2;
        c += ld.width;
        if (ld.use !== 'drive' && ld.use !== 'bus') return;
        const a0 = r.axis === 'x' ? x0 : z0;
        const a1 = r.axis === 'x' ? x1 : z1;
        const [s0, s1] = ld.dir > 0 ? [a0, a1] : [a1, a0];
        const p = (a: number): [number, number] => (r.axis === 'x' ? [a, mid] : [mid, a]);
        const [ax, az] = p(s0);
        const [bx, bz] = p(s1);
        this.add({
          id: `lane:${r.id}:${k}`, kind: 'lane', x: [ax, bx], z: [az, bz], y: r.y ?? 0, limit: r.limit, use: ld.use, width: ld.width,
          road: r.id, approach: heading(r.axis, ld.dir),
        });
      });
    }
    // Neighbouring lanes going the same way (for lane changes): same road, adjacent, same use.
    for (const L of this.links) {
      const r = roads.find((q) => q.id === L.road)!;
      const dir = r.lanes[L.lane]!.dir;
      const rightStep = rightIsHigher(r.axis, dir) ? 1 : -1;
      const find = (k: number) => this.byId.get(`lane:${r.id}:${k}`) ?? -1;
      const nb = (k: number) => {
        const l = r.lanes[k];
        return l && l.dir === dir && l.use === L.use ? find(k) : -1;
      };
      L.right = nb(L.lane + rightStep);
      L.left = nb(L.lane - rightStep);
    }
    // Junctions.
    const plans = signalPlans(map);
    for (const j of map.junctions ?? []) {
      const major = j.priority ?? majorAxis(j, roads);
      this.junctions.push({ index: this.junctions.length, id: j.id, rect: j.rect, y: j.y ?? 0, plan: plans.get(j.id) ?? null, major, connectors: [] });
    }
    const lanes = this.links.slice();
    const endIn = (L: Link) => this.junctionAt(L.x[1]!, L.z[1]!);
    const startIn = (L: Link) => this.junctionAt(L.x[0]!, L.z[0]!);
    for (const J of this.junctions) {
      const ins = lanes.filter((L) => endIn(L) === J.index);
      const outs = lanes.filter((L) => startIn(L) === J.index);
      // Approaches: lanes into the junction grouped by road and heading; exits likewise.
      const group = (ls: Link[]) => {
        const m = new Map<string, Link[]>();
        for (const L of ls) {
          const k = `${L.road}|${L.approach}|${L.use}`;
          m.set(k, [...(m.get(k) ?? []), L]);
        }
        // Left to right, as the driver sees them.
        for (const g of m.values()) g.sort((a, b) => lateral(a) - lateral(b));
        return [...m.values()];
      };
      for (const inG of group(ins)) {
        for (const outG of group(outs)) {
          const a = inG[0]!;
          const b = outG[0]!;
          // Lanes of the same use join; bus lanes also join general lanes (where a bus lane
          // starts or ends at a junction), for buses only (see route).
          if (a.road === b.road || (a.use !== b.use && a.use !== 'bus' && b.use !== 'bus')) continue;
          const turn = turnOf(a, b);
          if (!turn) continue; // a U-turn
          // Which lanes: straight on lane for lane from the right; turns from the outermost lane.
          const pairs: Array<[Link, Link]> = [];
          if (turn === 'straight') {
            const n = Math.max(inG.length, outG.length);
            for (let k = 0; k < n; k++) {
              const i = inG[Math.max(0, inG.length - 1 - k)]!;
              const o = outG[Math.max(0, outG.length - 1 - k)]!;
              if (!pairs.some(([p, q]) => p === i && q === o)) pairs.push([i, o]);
            }
          } else if (turn === 'left') pairs.push([inG[0]!, outG[0]!]);
          else pairs.push([inG[inG.length - 1]!, outG[outG.length - 1]!]);
          for (const [i, o] of pairs) this.connect(J, i, o, turn, roads);
        }
      }
    }
    // Conflicts between connectors in each junction.
    for (const J of this.junctions) {
      const cs = J.connectors.map((c) => this.links[c]!);
      for (let p = 0; p < cs.length; p++) {
        for (let q = p + 1; q < cs.length; q++) this.conflict(cs[p]!, cs[q]!, J);
      }
    }
    // Stop lines and keep-clear stretches: crossings on each lane.
    const ownPlans = crossingPlans(map);
    for (const L of lanes) {
      const ends = endIn(L) >= 0;
      L.stopAt = L.length - 0.5;
      for (const c of crossings) {
        if (c.road !== L.road) continue;
        const [f, t] = spanAlong(L, c);
        if (t < 0 || f > L.length) continue;
        L.keepClear.push([f, t]);
        if (c.kind === 'zebra') L.zebras.push([f, t]);
        const own = ownPlans.get(c.id);
        if (own) L.lights.push({ at: f - 1, plan: own });
        if (ends && t > L.length - 8) L.stopAt = Math.min(L.stopAt, f - 1);
      }
      L.keepClear.sort((a, b) => a[0] - b[0]);
      L.zebras.sort((a, b) => a[0] - b[0]);
      L.source = L.prev.length === 0 && startIn(L) < 0;
      L.sink = L.next.length === 0 && !ends;
      if (L.source) this.sources.push(L.index);
      if (L.sink) this.sinks.push(L.index);
    }
    // Stops: on the lane nearest the kerb going their way (a bus lane if there is one).
    for (const sd of map.stops ?? []) {
      const r = roads.find((q) => q.id === sd.road);
      if (!r) continue;
      const mine = lanes.filter((L) => L.road === r.id && r.lanes[L.lane]!.dir === sd.dir);
      if (!mine.length) continue;
      // Nearest the kerb: the one with no lane to its right.
      const L = mine.find((q) => q.right < 0 && q.use === 'bus') ?? mine.find((q) => q.right < 0)!;
      const [hx, hz] = dirOf(L);
      const along = r.axis === 'x' ? (sd.at - L.x[0]!) * hx : (sd.at - L.z[0]!) * hz;
      this.stops.push({ id: sd.id, link: L.index, s: Math.max(0, Math.min(L.length, along)) });
    }
  }

  /**
   * A graph of free-form paths (test tracks, a ring road): each a polyline with a limit, joined
   * by `next` (ids). No junctions; paths with no `next` are sinks, those nothing leads into sources.
   */
  static paths(paths: Array<{ id: string; points: Array<[number, number]>; limit: number; next?: string[]; y?: number; width?: number }>): LaneGraph {
    const g = new LaneGraph({});
    for (const d of paths) {
      g.add({ id: d.id, kind: 'lane', x: d.points.map((p) => p[0]), z: d.points.map((p) => p[1]), y: d.y ?? 0, limit: d.limit, use: 'drive', width: d.width ?? 3.5, road: d.id, approach: '+x' });
    }
    for (const d of paths) {
      const L = g.linkById(d.id)!;
      for (const n of d.next ?? []) {
        const N = g.linkById(n)!;
        L.next.push(N.index);
        N.prev.push(L.index);
      }
    }
    for (const L of g.links) {
      L.stopAt = L.length;
      L.source = L.prev.length === 0;
      L.sink = L.next.length === 0;
      if (L.source) g.sources.push(L.index);
      if (L.sink) g.sinks.push(L.index);
    }
    return g;
  }

  linkById(id: string): Link | undefined {
    const i = this.byId.get(id);
    return i === undefined ? undefined : this.links[i];
  }

  /** The junction containing a point (index), or -1. */
  junctionAt(x: number, z: number, tol = 0.3): number {
    for (const J of this.junctions) {
      const [x0, z0, x1, z1] = J.rect;
      if (x >= x0 - tol && x <= x1 + tol && z >= z0 - tol && z <= z1 + tol) return J.index;
    }
    return -1;
  }

  /** Point and heading at distance s along a link, into out: x, z, dx, dz. */
  pointAt(link: number, s: number, out: Float64Array): void {
    const L = this.links[link]!;
    const n = L.cum.length;
    const u = Math.max(0, Math.min(L.length, s));
    let k = 1;
    while (k < n - 1 && L.cum[k]! < u) k++;
    const seg = L.cum[k]! - L.cum[k - 1]!;
    const f = seg > 1e-9 ? (u - L.cum[k - 1]!) / seg : 0;
    const dx = L.x[k]! - L.x[k - 1]!;
    const dz = L.z[k]! - L.z[k - 1]!;
    const len = Math.hypot(dx, dz) || 1;
    out[0] = L.x[k - 1]! + dx * f;
    out[1] = L.z[k - 1]! + dz * f;
    out[2] = dx / len;
    out[3] = dz / len;
    // Beyond the ends: carry on straight.
    if (s > L.length) {
      out[0] = out[0]! + out[2]! * (s - L.length);
      out[1] = out[1]! + out[3]! * (s - L.length);
    } else if (s < 0) {
      out[0] = out[0]! + out[2]! * s;
      out[1] = out[1]! + out[3]! * s;
    }
  }

  /**
   * Shortest route (by free-flow time) from one link to another: the links in order, both
   * included; empty if there's none. Bus lanes (and the connectors into and out of them) are for
   * buses only: with `bus`, a route may use them, and prefers them.
   */
  route(from: number, to: number, bus = false): number[] {
    const n = this.links.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    dist[from] = 0;
    for (;;) {
      let u = -1;
      let best = Infinity;
      for (let i = 0; i < n; i++) if (!done[i] && dist[i]! < best) (best = dist[i]!), (u = i);
      if (u < 0 || u === to) break;
      done[u] = 1;
      for (const v of this.links[u]!.next) {
        const L = this.links[v]!;
        if (L.use === 'bus' && !bus && v !== to) continue;
        const d = best + (L.length / L.limit) * (bus && L.use === 'bus' ? 0.8 : 1);
        if (d < dist[v]!) {
          dist[v] = d;
          prev[v] = u;
        }
      }
    }
    if (dist[to] === Infinity) return [];
    const out: number[] = [];
    for (let v = to; v >= 0; v = prev[v]!) out.push(v);
    return out.reverse();
  }

  private add(d: { id: string; kind: 'lane' | 'connector'; x: number[]; z: number[]; y: number; limit: number; use: LaneUse; width: number; road?: string; approach: Approach }): Link {
    const n = d.x.length;
    const cum = new Float64Array(n);
    for (let k = 1; k < n; k++) cum[k] = cum[k - 1]! + Math.hypot(d.x[k]! - d.x[k - 1]!, d.z[k]! - d.z[k - 1]!);
    const L: Link = {
      index: this.links.length, id: d.id, kind: d.kind, x: Float64Array.from(d.x), z: Float64Array.from(d.z), cum, length: cum[n - 1]!, y: d.y, limit: d.limit,
      use: d.use, width: d.width, next: [], prev: [], road: d.road ?? '', lane: -1, left: -1, right: -1, stopAt: 0, keepClear: [], zebras: [], lights: [],
      junction: -1, from: -1, to: -1, turn: 'straight', approach: d.approach, rank: 0, conflicts: [], source: false, sink: false,
    };
    if (d.kind === 'lane' && d.id.startsWith('lane:')) L.lane = Number(d.id.split(':')[2]);
    this.links.push(L);
    this.byId.set(L.id, L.index);
    return L;
  }

  /** A connector across J from the end of lane a to the start of lane b. */
  private connect(J: JunctionInfo, a: Link, b: Link, turn: Turn, roads: RoadDef[]): void {
    const p0x = a.x[1]!;
    const p0z = a.z[1]!;
    const p3x = b.x[0]!;
    const p3z = b.z[0]!;
    const [hax, haz] = dirOf(a);
    const [hbx, hbz] = dirOf(b);
    let xs: number[];
    let zs: number[];
    let limit: number;
    if (turn === 'straight') {
      xs = [p0x, p3x];
      zs = [p0z, p3z];
      limit = Math.min(a.limit, b.limit);
    } else {
      // A quarter circle (near enough) as a cubic Bézier: handles along each lane's heading.
      const dx = p3x - p0x;
      const dz = p3z - p0z;
      const along = Math.abs(dx * hax + dz * haz);
      const across = Math.abs(dx * hbx + dz * hbz);
      const k0 = 0.5523 * along;
      const k1 = 0.5523 * across;
      const c1x = p0x + hax * k1;
      const c1z = p0z + haz * k1;
      const c2x = p3x - hbx * k0;
      const c2z = p3z - hbz * k0;
      xs = [];
      zs = [];
      const N = 12;
      for (let k = 0; k <= N; k++) {
        const t = k / N;
        const u = 1 - t;
        xs.push(u * u * u * p0x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * p3x);
        zs.push(u * u * u * p0z + 3 * u * u * t * c1z + 3 * u * t * t * c2z + t * t * t * p3z);
      }
      const radius = Math.max(3, Math.min(along, across));
      limit = Math.min(a.limit, b.limit, Math.sqrt(TURN_LATERAL * radius));
    }
    const L = this.add({ id: `conn:${J.id}:${a.index}>${b.index}`, kind: 'connector', x: xs, z: zs, y: J.y, limit, use: a.use === 'bus' || b.use === 'bus' ? 'bus' : a.use, width: Math.min(a.width, b.width), approach: a.approach });
    L.junction = J.index;
    L.from = a.index;
    L.to = b.index;
    L.turn = turn;
    L.road = a.road;
    const road = roads.find((r) => r.id === a.road)!;
    L.rank = J.plan ? 0 : road.axis === J.major ? 1 : 0;
    a.next.push(L.index);
    L.prev.push(a.index);
    L.next.push(b.index);
    b.prev.push(L.index);
    J.connectors.push(L.index);
  }

  /** Records where two connectors in a junction meet, and who gives way. */
  private conflict(A: Link, B: Link, J: JunctionInfo): void {
    if (A.from === B.from) return; // one after the other in the same lane
    let sa = -1;
    let sb = -1;
    const merge = A.to === B.to;
    {
      // The first place their paths come within MEET of each other (for two going into the same
      // lane, where they converge, a little before the lane).
      const step = 0.5;
      const pa = new Float64Array(4);
      const pb = new Float64Array(4);
      outer: for (let u = 0; u <= A.length; u += step) {
        this.pointAt(A.index, u, pa);
        for (let v = 0; v <= B.length; v += step) {
          this.pointAt(B.index, v, pb);
          if (Math.hypot(pa[0]! - pb[0]!, pa[1]! - pb[1]!) < MEET) {
            sa = u;
            sb = v;
            break outer;
          }
        }
      }
      if (sa < 0 && merge) {
        sa = A.length;
        sb = B.length;
      }
      if (sa < 0) return;
    }
    // Who gives way: the lower-ranked approach; on equal rank (and under signals, within a
    // phase), a left turn gives way to traffic straight on or turning right; otherwise first come.
    let aYields = false;
    let bYields = false;
    if (A.rank !== B.rank) {
      aYields = A.rank < B.rank;
      bYields = !aYields;
    } else if ((A.turn === 'left') !== (B.turn === 'left')) {
      aYields = A.turn === 'left';
      bYields = !aYields;
    } else if (merge && A.turn !== B.turn) {
      // Two into the same lane from different directions: the one turning gives way to the one
      // going straight; a right turn gives way to a left turn already across (both turning).
      aYields = A.turn !== 'straight' && (B.turn === 'straight' || A.turn === 'right');
      bYields = !aYields;
    }
    const mutual = !aYields && !bYields;
    void J;
    A.conflicts.push({ other: B.index, s: sa, sOther: sb, merge, yields: aYields, mutual });
    B.conflicts.push({ other: A.index, s: sb, sOther: sa, merge, yields: bYields, mutual });
  }
}

/** Heading of a lane: '+x', '-x', '+z' or '-z'. */
function heading(axis: 'x' | 'z', dir: 1 | -1): Approach {
  return `${dir > 0 ? '+' : '-'}${axis}` as Approach;
}

/** Unit vector along a link's first segment (lanes are straight). */
function dirOf(L: Link): [number, number] {
  const dx = L.x[L.x.length - 1]! - L.x[0]!;
  const dz = L.z[L.z.length - 1]! - L.z[0]!;
  const n = Math.hypot(dx, dz) || 1;
  return [dx / n, dz / n];
}

/**
 * For a driver heading `dir` along `axis`, whether their right is towards higher cross-axis
 * coordinates. Right of heading (hx, hz) is (-hz, hx): heading +x, right is +z; heading +z,
 * right is -x.
 */
function rightIsHigher(axis: 'x' | 'z', dir: 1 | -1): boolean {
  return axis === 'x' ? dir > 0 : dir < 0;
}

/** How far to the right of its own heading a lane lies (to order an approach's lanes left to right). */
function lateral(L: Link): number {
  const [hx, hz] = dirOf(L);
  return L.x[0]! * -hz + L.z[0]! * hx;
}

/** Straight on, left or right from lane a into lane b; null for a U-turn. */
function turnOf(a: Link, b: Link): Turn | null {
  const [ax, az] = dirOf(a);
  const [bx, bz] = dirOf(b);
  const dot = ax * bx + az * bz;
  const cross = ax * bz - az * bx;
  if (dot > 0.7) return 'straight';
  if (dot < -0.7) return null;
  return cross > 0 ? 'right' : 'left';
}

/**
 * The signal plan of each signalised junction (one with a plan, or with vehicle signals): its own
 * plan, or the default (two phases, the major axis first). The renderer lights signal heads from
 * these and the clock, so they agree with what drivers see.
 */
export function signalPlans(map: Pick<MapDef, 'roads' | 'junctions' | 'signals'>): Map<string, SignalPlan> {
  // One set of plans per map, shared by everyone reading it in this thread (plans on demand move
  // their offsets as they run: see SignalBank).
  const cached = PLANS.get(map);
  if (cached) return cached;
  const roads = map.roads ?? [];
  const sigJ = new Set((map.signals ?? []).filter((s) => s.for === 'vehicles' && s.junction).map((s) => s.junction!));
  const out = new Map<string, SignalPlan>();
  for (const j of map.junctions ?? []) {
    const signalised = !!j.plan || (j.signals?.length ?? 0) > 0 || sigJ.has(j.id);
    if (signalised) out.set(j.id, resolvePlan(j.plan ?? defaultPlan(j.priority ?? majorAxis(j, roads))));
  }
  PLANS.set(map, out);
  return out;
}

const PLANS = new WeakMap<object, Map<string, SignalPlan>>();
const OWN = new WeakMap<object, Map<string, SignalPlan>>();

/** The plans of crossings with lights of their own (CrossingDef.plan), by crossing id; shared like signalPlans. */
export function crossingPlans(map: Pick<MapDef, 'crossings'>): Map<string, SignalPlan> {
  const cached = OWN.get(map);
  if (cached) return cached;
  const out = new Map<string, SignalPlan>();
  for (const c of map.crossings ?? []) if (c.kind === 'signal' && c.plan) out.set(c.id, resolvePlan(c.plan));
  OWN.set(map, out);
  return out;
}

/** Every signal plan of a map: its junctions' and its crossings' own (for SignalBank). */
export function allPlans(map: Pick<MapDef, 'roads' | 'junctions' | 'signals' | 'crossings'>): SignalPlan[] {
  return [...signalPlans(map).values(), ...crossingPlans(map).values()];
}

/** A crossing with lights: the plan it follows and the axis of the road it crosses. */
export interface CrossingLight {
  id: string;
  rect: [number, number, number, number];
  axis: 'x' | 'z';
  plan: SignalPlan;
  /** Seconds before the end of the walk that people stop starting out (walkClearance). */
  clearance: number;
}

/**
 * The crossings with lights (kind 'signal'), each following the nearest signalised junction
 * within 25 m: people may walk in its pedestrian stage, or while the traffic alongside them has
 * green (walkAt).
 */
export function crossingLights(map: Pick<MapDef, 'roads' | 'junctions' | 'signals' | 'crossings'>): CrossingLight[] {
  const plans = signalPlans(map);
  const own = crossingPlans(map);
  const out: CrossingLight[] = [];
  if (!plans.size && !own.size) return out;
  const junctions = (map.junctions ?? []).filter((j) => plans.has(j.id));
  for (const c of map.crossings ?? []) {
    if (c.kind !== 'signal') continue;
    const road = (map.roads ?? []).find((r) => r.id === c.road);
    if (!road) continue;
    const mx = (c.rect[0] + c.rect[2]) / 2;
    const mz = (c.rect[1] + c.rect[3]) / 2;
    let best = 25;
    let plan: SignalPlan | undefined = own.get(c.id);
    if (plan) best = -1;
    for (const j of junctions) {
      const d = Math.hypot(mx - (j.rect[0] + j.rect[2]) / 2, mz - (j.rect[1] + j.rect[3]) / 2);
      if (d < best) {
        best = d;
        plan = plans.get(j.id);
      }
    }
    const length = road.axis === 'x' ? Math.abs(c.rect[3] - c.rect[1]) : Math.abs(c.rect[2] - c.rect[0]);
    if (plan) out.push({ id: c.id, rect: [c.rect[0], c.rect[1], c.rect[2], c.rect[3]], axis: road.axis, plan, clearance: walkClearance(plan, length) });
  }
  return out;
}

/** The axis with priority at a junction without signals: higher limit, then wider, then x. */
function majorAxis(j: JunctionDef, roads: RoadDef[]): 'x' | 'z' {
  const [x0, z0, x1, z1] = j.rect;
  const touching = roads.filter((r) => {
    const [a0, b0, a1, b1] = r.rect;
    return a0 <= x1 + 0.3 && a1 >= x0 - 0.3 && b0 <= z1 + 0.3 && b1 >= z0 - 0.3;
  });
  const best = (axis: 'x' | 'z') => touching.filter((r) => r.axis === axis).reduce((m, r) => Math.max(m, r.limit * 100 + (axis === 'x' ? r.rect[3] - r.rect[1] : r.rect[2] - r.rect[0])), -1);
  return best('z') > best('x') ? 'z' : 'x';
}

/** Where a crossing lies along a lane: [from, to] in m from the lane's start. */
function spanAlong(L: Link, c: CrossingDef): [number, number] {
  const [x0, z0, x1, z1] = c.rect;
  const [hx, hz] = dirOf(L);
  const proj = (x: number, z: number) => (x - L.x[0]!) * hx + (z - L.z[0]!) * hz;
  const a = proj(x0, z0);
  const b = proj(x1, z1);
  return [Math.min(a, b), Math.max(a, b)];
}
