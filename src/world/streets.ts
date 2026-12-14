/**
 * Streets: roads with lanes, raised pavements, junctions, crossings, parking bays and signals,
 * written in the map format like everything else (see docs/engine/streets.md).
 *
 * A street map is built from paved blocks (a raised slab whose edge is the pavement) and the
 * carriageways between them, at ground level. Each piece adds three things:
 *  - geometry: kerbs, markings, poles (drawn; the kerb steps are real for the player and NPCs);
 *  - navigation areas: carriageways are 'road' (walkable, but costly to route over), crossings
 *    are 'crossing' (as cheap as a pavement), so people keep to the pavements and cross where
 *    they're meant to, unless the crossing is far out of their way (as people do);
 *  - data the traffic systems read: lanes with directions and uses, junctions, crossings,
 *    parking bays, signals.
 *
 * Roads are axis-aligned: a road along 'x' runs east-west, its lanes listed from low z to high z.
 */
import type { Vec3 } from '../core/math';
import type { MapBuilder, Rect } from './builder';

/** What a lane is for. */
export type LaneUse = 'drive' | 'bus' | 'park' | 'cycle';

export interface LaneDef {
  width: number;
  /** Direction of travel along the road's axis: +1 towards the high coordinate, -1 the other way. */
  dir: 1 | -1;
  use: LaneUse;
}

/** A straight stretch of carriageway between two junctions (or a junction and the map's edge). */
export interface RoadDef {
  id: string;
  name: string;
  /** Axis the road runs along. */
  axis: 'x' | 'z';
  /** The carriageway, kerb to kerb, in plan. */
  rect: Rect;
  /** Across the road, from the low cross-axis coordinate to the high one; widths sum to the carriageway's. */
  lanes: LaneDef[];
  /** Speed limit (m/s). */
  limit: number;
  /** Height of the carriageway's surface (default 0). */
  y?: number;
}

/** Where roads meet: the box between their kerb lines. */
export interface JunctionDef {
  id: string;
  rect: Rect;
  roads: string[];
  /** Signals controlling it (SignalDef ids), if any. */
  signals?: string[];
  /** Height of its surface (default 0). */
  y?: number;
  /**
   * Without signals: the roads along this axis have priority, the others give way. Default: the
   * road with the higher speed limit (then the wider carriageway; then the x axis).
   */
  priority?: 'x' | 'z';
  /** With signals: their timings (default: two phases, one per axis; see docs/engine/traffic.md). */
  plan?: SignalPlanDef;
}

/** Which way traffic enters a junction: heading towards +x, -x, +z or -z. */
export type Approach = '+x' | '-x' | '+z' | '-z';

/**
 * A fixed-time signal plan: phases in turn, each giving green to some approaches, then amber,
 * then all-red. The plan repeats every cycle (the sum of its phases); `offset` shifts it (s), to
 * line up green waves along a road.
 */
export interface SignalPlanDef {
  /**
   * In order, each followed by amber and all-red. A phase with `walk` is a pedestrian stage:
   * people cross on every crossing the plan controls while the approaches in `go` (usually
   * none) have green. With no such phase, people walk alongside the traffic that has green.
   */
  phases: Array<{
    go: Approach[];
    green: number;
    walk?: boolean;
    /**
     * A pedestrian stage that runs only when someone has pressed a button (see SignalBank): if
     * nobody has when it comes round, it's skipped; where the traffic before and after it is the
     * same (a crossing on its own), that traffic keeps its green until someone presses.
     */
    demand?: boolean;
  }>;
  /** Amber (s, default 3). */
  amber?: number;
  /** All-red after each amber (s, default 2). */
  allRed?: number;
  offset?: number;
}

export type CrossingKind = 'zebra' | 'signal' | 'plain';

/** A place to cross a road on foot: priority for people (zebra), its own signal, or just a dropped kerb. */
export interface CrossingDef {
  id: string;
  road: string;
  /** The crossing in plan, kerb to kerb. */
  rect: Rect;
  kind: CrossingKind;
  /** The signal that controls it, for kind 'signal'. */
  signal?: string;
  /**
   * For kind 'signal' away from a signalised junction: lights of its own, stopping the traffic
   * on its road (see crossingPlan for the usual one: traffic resting on green, a stage when
   * someone presses the button). Without one, it follows the nearest signalised junction.
   */
  plan?: SignalPlanDef;
}

/**
 * The usual plan for a crossing with lights of its own (a mid-block crossing with a button): the
 * road's traffic rests on green, at least `minGreen` s after the last stage; someone presses,
 * and after the amber and all-red people get `walk` s to cross.
 */
export function crossingPlan(axis: 'x' | 'z', opts: { minGreen?: number; walk?: number } = {}): SignalPlanDef {
  const go: Approach[] = axis === 'x' ? ['+x', '-x'] : ['+z', '-z'];
  return { phases: [{ go, green: opts.minGreen ?? 20 }, { go: [], green: opts.walk ?? 12, walk: true, demand: true }] };
}

/** A parking space: where a vehicle stands, facing `yaw`. */
export interface BayDef {
  id: string;
  road: string;
  position: Vec3;
  yaw: number;
  length: number;
  width: number;
}

/**
 * A stop on a road where vehicles stop for a while (a bus stop): in the lane nearest the kerb
 * going `dir` along the road, `at` along its axis (the front of a stopped vehicle).
 */
export interface StopDef {
  id: string;
  road: string;
  at: number;
  /** Direction of travel of the lane it serves (+1 towards the high coordinate). */
  dir: 1 | -1;
}

/** A traffic signal head on a pole. */
export interface SignalDef {
  id: string;
  /** What it controls: a junction approach or a crossing. */
  junction?: string;
  crossing?: string;
  /** Who it shows to. */
  for: 'vehicles' | 'pedestrians';
  /** Where the pole stands (on the pavement). */
  position: Vec3;
  /** The way the lights face (same convention as body yaw: 0 faces -z). */
  yaw: number;
}

/** A navigation area: routes over 'road' cost more than over pavement; 'crossing' doesn't. */
export interface NavAreaDef {
  kind: 'road' | 'crossing';
  rect: Rect;
  /** Surface height. */
  y: number;
}

/** Standard street dimensions (metres). */
export const STREET = {
  /** Kerb height: pavements stand this far above the carriageway. */
  kerb: 0.15,
  laneWidth: 3.25,
  parkingWidth: 2.2,
  busWidth: 3.5,
  cycleWidth: 1.6,
  /** Painted lines. */
  line: 0.12,
  /** Bays along a parking lane. */
  bayLength: 6,
  /** Zebra stripes and the gaps between them. */
  stripe: 0.6,
  /** Width of a crossing along the road. */
  crossing: 3,
} as const;

const norm = ([x0, z0, x1, z1]: Rect): Rect => [Math.min(x0, x1), Math.min(z0, z1), Math.max(x0, x1), Math.max(z0, z1)];
const paint = { collide: false, nav: false } as const;
/** Paint thickness. */
const MARK = 0.012;

/**
 * A city block: a raised slab (the pavement round its edge and the plot inside), its top at `top`
 * and its kerb `kerb` above the carriageway. Returns the plot: the block inset by the pavement's
 * width, where buildings go.
 */
export function pavedBlock(b: MapBuilder, rect: Rect, pavement: number, top: number = STREET.kerb, kerb: number = STREET.kerb): Rect {
  const [x0, z0, x1, z1] = norm(rect);
  b.box([x0, top - kerb, z0], [x1, top, z1], 'pavement');
  return [x0 + pavement, z0 + pavement, x1 - pavement, z1 - pavement];
}

/**
 * A road: its carriageway as a 'road' area, its lane markings, and parking bays along any
 * parking lane (every STREET.bayLength, leaving `bayGaps` clear: crossings, junction mouths).
 */
export function road(b: MapBuilder, d: RoadDef, opts: { bayGaps?: Array<[number, number]> } = {}): RoadDef {
  const rect = norm(d.rect);
  const def: RoadDef = { ...d, rect };
  const [x0, z0, x1, z1] = rect;
  const along = d.axis === 'x' ? [x0, x1] : [z0, z1];
  const cross0 = d.axis === 'x' ? z0 : x0;
  const width = d.axis === 'x' ? z1 - z0 : x1 - x0;
  const sum = d.lanes.reduce((s, l) => s + l.width, 0);
  if (Math.abs(sum - width) > 0.05) throw new Error(`Road "${d.id}": lanes add up to ${sum.toFixed(2)} m but the carriageway is ${width.toFixed(2)} m wide`);
  const y = d.y ?? 0;
  b.road(def);
  b.navArea({ kind: 'road', rect, y });
  // A painted stripe along the road between cross-axis offsets c0..c1, from a0 to a1.
  const stripe = (c0: number, c1: number, a0: number, a1: number) =>
    d.axis === 'x' ? b.box([a0, y, c0], [a1, y + MARK, c1], 'marking', paint) : b.box([c0, y, a0], [c1, y + MARK, a1], 'marking', paint);
  let c = cross0;
  for (let k = 0; k < d.lanes.length; k++) {
    const lane = d.lanes[k]!;
    const next = d.lanes[k + 1];
    c += lane.width;
    if (!next) break;
    const h = STREET.line / 2;
    if (next.dir !== lane.dir && lane.use !== 'park' && next.use !== 'park') {
      // Between opposite directions: a double centre line.
      stripe(c - 3 * h, c - h, along[0]!, along[1]!);
      stripe(c + h, c + 3 * h, along[0]!, along[1]!);
    } else if (lane.use === 'park' || next.use === 'park' || lane.use !== next.use) {
      // The edge of a parking, bus or cycle lane: one solid line.
      stripe(c - h, c + h, along[0]!, along[1]!);
    } else {
      // Between lanes going the same way: dashes, 3 m on, 6 m off.
      for (let a = along[0]! + 1; a + 3 < along[1]!; a += 9) stripe(c - h, c + h, a, a + 3);
    }
  }
  // Parking bays.
  let cl = cross0;
  for (const lane of d.lanes) {
    if (lane.use === 'park') {
      const mid = cl + lane.width / 2;
      let n = 0;
      for (let a = along[0]! + 1; a + STREET.bayLength <= along[1]! - 1; a += STREET.bayLength) {
        const m = a + STREET.bayLength / 2;
        if ((opts.bayGaps ?? []).some(([g0, g1]) => m + STREET.bayLength / 2 > g0 && m - STREET.bayLength / 2 < g1)) continue;
        const yaw = d.axis === 'x' ? (lane.dir > 0 ? -Math.PI / 2 : Math.PI / 2) : lane.dir > 0 ? Math.PI : 0;
        b.bay({ id: `${d.id}-bay-${n++}`, road: d.id, position: d.axis === 'x' ? { x: m, y, z: mid } : { x: mid, y, z: m }, yaw, length: STREET.bayLength - 0.6, width: lane.width });
        // A short tick between bays.
        const t0 = cl + 0.1;
        const t1 = cl + lane.width - 0.1;
        if (d.axis === 'x') b.box([a - 0.06, y, t0], [a + 0.06, y + MARK, t1], 'marking', paint);
        else b.box([t0, y, a - 0.06], [t1, y + MARK, a + 0.06], 'marking', paint);
      }
    }
    cl += lane.width;
  }
  return def;
}

/** A junction: the box where roads meet, routed over as road. */
export function junction(b: MapBuilder, d: JunctionDef): JunctionDef {
  const def = { ...d, rect: norm(d.rect) };
  b.junction(def);
  b.navArea({ kind: 'road', rect: def.rect, y: d.y ?? 0 });
  return def;
}

/**
 * A crossing over `road` at `at` along its axis: a 'crossing' area people route over as freely
 * as a pavement, painted as a zebra (stripes), or as a signal crossing (two edge lines).
 */
export function crossing(b: MapBuilder, r: RoadDef, d: { id: string; at: number; kind: CrossingKind; width?: number; signal?: string; plan?: SignalPlanDef }): CrossingDef {
  const w = d.width ?? STREET.crossing;
  const [x0, z0, x1, z1] = r.rect;
  const rect: Rect = r.axis === 'x' ? [d.at - w / 2, z0, d.at + w / 2, z1] : [x0, d.at - w / 2, x1, d.at + w / 2];
  const def: CrossingDef = { id: d.id, road: r.id, rect, kind: d.kind, ...(d.signal ? { signal: d.signal } : {}), ...(d.plan ? { plan: d.plan } : {}) };
  const y = r.y ?? 0;
  b.crossing(def);
  b.navArea({ kind: 'crossing', rect, y });
  const c0 = r.axis === 'x' ? z0 : x0;
  const c1 = r.axis === 'x' ? z1 : x1;
  const a0 = d.at - w / 2;
  const a1 = d.at + w / 2;
  const box = (p0: number, p1: number, q0: number, q1: number) =>
    r.axis === 'x' ? b.box([q0, y + 0.001, p0], [q1, y + MARK + 0.003, p1], 'marking', paint) : b.box([p0, y + 0.001, q0], [p1, y + MARK + 0.003, q1], 'marking', paint);
  if (d.kind === 'zebra') {
    // Stripes parallel to the traffic, in a row across the road.
    for (let c = c0 + 0.3; c + STREET.stripe <= c1 - 0.2; c += STREET.stripe * 2) box(c, c + STREET.stripe, a0, a1);
  } else if (d.kind === 'signal') {
    box(c0, c1, a0, a0 + 0.15);
    box(c0, c1, a1 - 0.15, a1);
  }
  return def;
}

/**
 * A signal: a pole on the pavement with a head facing `yaw`. The renderer lights it from the clock
 * (src/render/signals.ts); a vehicle head shows the approach of the drivers it faces.
 */
export function signal(b: MapBuilder, d: SignalDef): SignalDef {
  b.signal(d);
  const { x, y, z } = d.position;
  b.box([x - 0.06, y, z - 0.06], [x + 0.06, y + 3, z + 0.06], 'rail');
  const fx = -Math.sin(d.yaw);
  const fz = -Math.cos(d.yaw);
  const hx = x + fx * 0.15;
  const hz = z + fz * 0.15;
  const h = d.for === 'vehicles' ? 0.9 : 0.6;
  b.box([hx - 0.17, y + 3 - h, hz - 0.17], [hx + 0.17, y + 3, hz + 0.17], 'prop', { collide: false, nav: false });
  return d;
}

/**
 * Street furniture along a pavement edge: lamp posts every `every` m (and a tree between, if
 * asked), set `inset` m in from the kerb at cross-axis coordinate `kerbAt`, on the side `side`
 * (+1: furniture at higher coordinates than the kerb). Skips the stretches in `gaps`.
 */
export function furniture(
  b: MapBuilder,
  s: { axis: 'x' | 'z'; kerbAt: number; side: 1 | -1; from: number; to: number; every: number; inset?: number; trees?: boolean; gaps?: Array<[number, number]>; y?: number },
): void {
  const inset = s.inset ?? 0.6;
  const y = s.y ?? STREET.kerb;
  const c = s.kerbAt + s.side * inset;
  const clear = (a: number) => !(s.gaps ?? []).some(([g0, g1]) => a > g0 - 1 && a < g1 + 1);
  const at = (a: number, cc: number): [number, number] => (s.axis === 'x' ? [a, cc] : [cc, a]);
  for (let a = s.from + s.every / 2; a < s.to; a += s.every) {
    if (clear(a)) {
      const [px, pz] = at(a, c);
      b.box([px - 0.1, y, pz - 0.1], [px + 0.1, y + 6, pz + 0.1], 'rail');
    }
    const t = a + s.every / 2;
    if (s.trees && t < s.to && clear(t)) {
      const [px, pz] = at(t, c + s.side * 0.3);
      b.box([px - 0.18, y, pz - 0.18], [px + 0.18, y + 3, pz + 0.18], 'trim');
      b.box([px - 1.4, y + 3, pz - 1.4], [px + 1.4, y + 6.5, pz + 1.4], 'foliage', { collide: false, nav: false });
    }
  }
}
