/**
 * Flights: aircraft crossing the sky on a schedule, on straight descending (or climbing) paths,
 * seen from the ground (docs/engine/time.md). Deterministic: where a plane is depends only on the
 * clock, so the simulation and the renderer agree without sending positions.
 *
 * An approach is the usual way to put one over a map: say where and when it should pass overhead,
 * at what height, heading which way, and `approach()` works out the straight 3° glide path through
 * that point (about 52 m of height per kilometre).
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';

export interface FlightDef {
  id: string;
  label?: string;
  /** When it's at `from` (s since midnight). */
  at: number;
  from: Vec3;
  to: Vec3;
  /** Ground speed (m/s). */
  speed: number;
  /** When it passes overhead the point it was planned over (for markers and stimuli). */
  overhead: number;
  /** The point on the ground it passes over then. */
  over: { x: number; z: number };
  kind: 'airliner';
}

/** Typical speeds on final approach (m/s): 140 to 160 knots. */
export const APPROACH_SPEED = 75;

/** Where a flight is at time t (written to out); false if it isn't on its path then. */
export function flightPosition(f: FlightDef, t: number, out: Float64Array): boolean {
  // Distance over the ground (speed is ground speed).
  const len = Math.hypot(f.to.x - f.from.x, f.to.z - f.from.z);
  const s = (t - f.at) * f.speed;
  if (s < 0 || s > len) return false;
  const u = s / len;
  out[0] = f.from.x + (f.to.x - f.from.x) * u;
  out[1] = f.from.y + (f.to.y - f.from.y) * u;
  out[2] = f.from.z + (f.to.z - f.from.z) * u;
  return true;
}

/** Heading of a flight (yaw, the body convention: 0 faces -z) and its climb angle (rad, negative descending). */
export function flightAttitude(f: FlightDef): { yaw: number; pitch: number } {
  const dx = f.to.x - f.from.x;
  const dz = f.to.z - f.from.z;
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(f.to.y - f.from.y, Math.hypot(dx, dz)) };
}

export interface ApproachSpec {
  id: string;
  label?: string;
  /** The point on the ground it passes over, and when. */
  over: { x: number; z: number };
  at: number;
  /** Height above that point (m). */
  height: number;
  /** Which way it flies (yaw: 0 towards -z, the body convention). */
  heading: number;
  /** Glide angle (degrees, default 3). */
  glide?: number;
  /** Path length before and after the point (m). */
  before?: number;
  after?: number;
  speed?: number;
}

/** A straight glide path through a point overhead at a given time. */
export function approach(a: ApproachSpec): FlightDef {
  const g = Math.tan(((a.glide ?? 3) * Math.PI) / 180);
  const before = a.before ?? 5000;
  const after = a.after ?? 4000;
  const speed = a.speed ?? APPROACH_SPEED;
  const dx = -Math.sin(a.heading);
  const dz = -Math.cos(a.heading);
  return {
    id: a.id,
    ...(a.label ? { label: a.label } : {}),
    at: a.at - before / speed,
    from: { x: a.over.x - dx * before, y: a.height + before * g, z: a.over.z - dz * before },
    to: { x: a.over.x + dx * after, y: Math.max(30, a.height - after * g), z: a.over.z + dz * after },
    speed,
    overhead: a.at,
    over: a.over,
    kind: 'airliner',
  };
}

/** Arrivals at a steady rate on one approach: from `first` every `every` s until `until`, give or take `jitter` s. */
export function arrivals(spec: Omit<ApproachSpec, 'id' | 'at'> & { prefix: string; first: number; every: number; until: number; jitter?: number; rng?: Rng }): FlightDef[] {
  const out: FlightDef[] = [];
  let n = 0;
  for (let t = spec.first; t <= spec.until; t += spec.every) {
    const j = spec.jitter && spec.rng ? spec.rng.range(-spec.jitter, spec.jitter) : 0;
    out.push(approach({ ...spec, id: `${spec.prefix}-${n}`, label: spec.label ?? 'Plane overhead', at: t + j }));
    n++;
  }
  return out;
}
