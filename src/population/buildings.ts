/**
 * Who lives or works in a building, from its size and use (see BuildingDef). A scenario uses
 * these numbers to make its records; nothing here decides anyone's day.
 *
 * Floor area: footprint × storeys of that use, times the share that's flats or office floor
 * rather than walls, stairs, lifts and corridors (`efficiency`). Then:
 *
 *  - Flats: area ÷ the average flat's floor area = flats; a few stand empty; each occupied one
 *    gets a household whose size is drawn from census shares for flats.
 *  - Offices: area ÷ floor area per desk = desks; on a given day only a share of the people who
 *    have one come in (hybrid working).
 *
 * The defaults are in OCCUPANCY with their sources; a scenario can pass its own.
 */
import type { Rng } from '../core/rng';
import type { BuildingDef } from '../world/map';

export interface FlatParams {
  /** Share of the gross floor area that is inside the flats (the rest: walls, stairs, lifts, corridors). */
  efficiency: number;
  /** Average floor area of a flat (m²). */
  flatArea: number;
  /** Share of flats lived in. */
  occupied: number;
  /** Shares of households of 1, 2, 3, ... people. */
  sizes: number[];
}

export interface OfficeParams {
  /** Share of the gross floor area that is office floor (net internal area). */
  efficiency: number;
  /** Office floor per desk (m², net internal area). */
  deskArea: number;
  /** Share of desks whose people come in on the day. */
  present: number;
}

export const OCCUPANCY: { flats: FlatParams; offices: OfficeParams } = {
  flats: {
    // Residential blocks are commonly 70 to 85% efficient (net to gross); 80% is the middle.
    efficiency: 0.8,
    // England's average flat: 60.3 m² (2023, English Housing Survey via Nationwide).
    flatArea: 60.3,
    // About 3% of England's homes stand empty.
    occupied: 0.97,
    // Households in flats, England, Census 2021 (ONS, accommodation type by household size):
    // 51.7% one person, 28.8% two, 10.7% three, 5.7% four, 2.0% five, then 0.7, 0.2, 0.2. Mean 1.81.
    sizes: [0.517, 0.288, 0.107, 0.057, 0.02, 0.007, 0.002, 0.002],
  },
  offices: {
    // Offices' net internal area is about 80 to 85% of gross; 80% leaves room for cores.
    efficiency: 0.8,
    // British Council for Offices: 9.6 m² NIA per desk on average (2018 occupier density study).
    deskArea: 9.6,
    // A mid-week day: Kastle's ten busiest US buildings average 61% on Tuesdays (51 to 71%), as
    // cited by the BCO's 2025 review of post-pandemic utilisation; UK mid-week desk use is ~40%
    // (people in at some point in the day are more than at any one hour).
    present: 0.61,
  },
};

/** Gross floor area of a building's storeys of `use` (m²): all of them, or all but the ground floor. */
export function grossArea(b: BuildingDef, use: string = b.use): number {
  const [x0, z0, x1, z1] = b.rect;
  const footprint = Math.abs(x1 - x0) * Math.abs(z1 - z0);
  let floors = 0;
  if (b.ground !== undefined) {
    if (b.ground === use) floors += 1;
    if (b.use === use) floors += Math.max(0, b.floors - 1);
  } else if (b.use === use) floors = b.floors;
  return footprint * floors;
}

/** Number of flats in a building (0 if it has none). */
export function flatsIn(b: BuildingDef, p: FlatParams = OCCUPANCY.flats): number {
  return Math.round((grossArea(b, 'flats') * p.efficiency) / p.flatArea);
}

/** The households living in a building's flats today: one size per occupied flat. */
export function households(b: BuildingDef, rng: Rng, p: FlatParams = OCCUPANCY.flats): number[] {
  const out: number[] = [];
  const n = flatsIn(b, p);
  const total = p.sizes.reduce((a, c) => a + c, 0);
  for (let k = 0; k < n; k++) {
    if (rng.next() >= p.occupied) continue;
    let u = rng.next() * total;
    let size = 1;
    for (let s = 0; s < p.sizes.length; s++) {
      u -= p.sizes[s]!;
      if (u < 0) {
        size = s + 1;
        break;
      }
      size = s + 1;
    }
    out.push(size);
  }
  return out;
}

/** Desks in a building's offices (0 if it has none). */
export function desksIn(b: BuildingDef, p: OfficeParams = OCCUPANCY.offices): number {
  return Math.round((grossArea(b, 'offices') * p.efficiency) / p.deskArea);
}

/** How many of those desks' people come in today. */
export function officeWorkersToday(b: BuildingDef, rng: Rng, p: OfficeParams = OCCUPANCY.offices): number {
  let n = 0;
  const desks = desksIn(b, p);
  for (let k = 0; k < desks; k++) if (rng.next() < p.present) n++;
  return n;
}

/**
 * A lift's trips down to the street, for `PlanStep.departs`: people leaving a building with a
 * lift come out together, a car at a time, every `every` seconds (a car's round trip; the first
 * offset per building so a street's lifts don't arrive in step).
 */
export function liftTrips(b: BuildingDef, rng: Rng, from: number, every?: number): { first: number; every: number; spread: [number, number] } {
  // A small lift's round trip in a block of 5 to 12 storeys: about 40 to 90 s.
  const e = every ?? Math.round(40 + Math.min(1, Math.max(0, (b.floors - 5) / 7)) * 50);
  return { first: from + rng.next() * e, every: e, spread: [1, 4] };
}
