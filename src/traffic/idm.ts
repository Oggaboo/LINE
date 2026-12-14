/**
 * How drivers follow: the Intelligent Driver Model (Treiber, Hennecke and Helbing 2000), with
 * each driver's own parameters and a human start-up delay (docs/engine/traffic.md).
 */
import type { Rng } from '../core/rng';

export interface Driver {
  /** Desired speed as a share of the limit. */
  v0f: number;
  /** Time headway they keep (s). */
  T: number;
  /** Gap they keep standing still (m). */
  s0: number;
  /** Acceleration they use (m/s²). */
  a: number;
  /** Comfortable braking (m/s²). */
  b: number;
  /** Seconds before moving off once the car in front goes (or the light turns green). */
  startDelay: number;
  /** The smallest gap in priority traffic they'll pull into (s). */
  gap: number;
  /** MOBIL politeness: how much others' braking counts against changing lane (0..1). */
  politeness: number;
  /**
   * How readily they sound the horn, 0..1 (a uniform draw: see TRAFFIC.hornNever and
   * hornWait, which turn it into whether and when they honk).
   */
  horn: number;
  /** A uniform draw, 0..1: they give way to people waiting at a zebra if under TRAFFIC.zebraYield. */
  courtesy: number;
}

/**
 * Mean and spread of each parameter. Starting from Treiber and Kesting's city-traffic values
 * (Traffic Flow Dynamics, 2013, table 11.2: T 1 s, s0 2 m, a 1 m/s², b 1.5 m/s²), with `a`, the
 * start-up delay and the lag (TRAFFIC.lag) set so that both a queue at a green light (headways
 * about 2.1 s, start-up lost time 2 to 4 s; HCM) and the ring road of Tadaki et al. 2013 (free at
 * 25 cars, jammed at 32, waves back at 15 to 25 km/h) come out right (tests/traffic.test.ts).
 * Accepted gaps about 4 to 5 s (HCM critical gaps for turns from a minor road: 4.1 to 7.1 s).
 */
export const DRIVER_MEANS = { v0f: [1.0, 0.07], T: [1.0, 0.18], s0: [2.0, 0.3], a: [1.6, 0.25], b: [1.8, 0.3], startDelay: [0.4, 0.15], gap: [4.6, 0.8], politeness: [0.25, 0.15] } as const;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Draws a driver; `traits` draws horn and courtesy (its own stream, so they don't change the rest). */
export function sampleDriver(rng: Rng, m = DRIVER_MEANS, traits: Rng = rng): Driver {
  const n = (k: keyof typeof DRIVER_MEANS) => rng.normal(m[k][0], m[k][1]);
  return {
    v0f: clamp(n('v0f'), 0.82, 1.18),
    T: clamp(n('T'), 0.7, 1.8),
    s0: clamp(n('s0'), 1.4, 3),
    a: clamp(n('a'), 0.7, 2.2),
    b: clamp(n('b'), 1.2, 2.8),
    startDelay: clamp(n('startDelay'), 0.1, 1.2),
    gap: clamp(n('gap'), 3, 7.5),
    politeness: clamp(n('politeness'), 0, 0.7),
    horn: traits.next(),
    courtesy: traits.next(),
  };
}

/** The most a car can brake (m/s²). */
export const MAX_BRAKE = 8;

/**
 * IDM acceleration for a driver at speed v wanting v0, with a leader `gap` m ahead (bumper to
 * bumper) closing at dv = v - vLeader. With no leader, pass gap = Infinity.
 */
export function idm(d: Driver, v: number, v0: number, gap: number, dv: number): number {
  const w0 = Math.max(0.1, v0);
  const vr = Math.max(0, v) / w0;
  // Over the desired speed (a slower limit ahead, say), ease off at up to the comfortable
  // braking rate (as in Treiber and Kesting's improved IDM) rather than slamming on the brakes.
  const free = v <= w0 ? d.a * (1 - vr * vr * vr * vr) : -d.b * (1 - Math.pow(w0 / v, (4 * d.a) / d.b));
  if (gap === Infinity) return free;
  if (gap <= 0.01) return -MAX_BRAKE;
  const sStar = d.s0 + Math.max(0, v * d.T + (v * dv) / (2 * Math.sqrt(d.a * d.b)));
  const z = sStar / gap;
  const acc = v <= w0 ? d.a * (1 - vr * vr * vr * vr - z * z) : free - d.a * z * z;
  return Math.max(-MAX_BRAKE, acc);
}
