/**
 * Map registry. The engine ships reference maps; a game registers its own with `registerMap`
 * (on the main thread and in its simulation worker: each has its own registry).
 */
import type { MapDef } from '../map';
import { baseplate } from './baseplate';
import { city } from './city';
import { corridor } from './corridor';
import { plaza } from './plaza';
import { stairwell } from './stairwell';

export const MAPS: Record<string, () => MapDef> = {
  baseplate,
  corridor,
  stairwell,
  plaza,
  city,
};

/** Registered map ids, in registration order. */
export const MAP_IDS: string[] = Object.keys(MAPS);

/** Adds (or replaces) a map. */
export function registerMap(id: string, make: () => MapDef): void {
  if (!(id in MAPS)) MAP_IDS.push(id);
  MAPS[id] = make;
}

export function loadMap(id: string): MapDef {
  const make = MAPS[id];
  if (!make) throw new Error(`Unknown map "${id}". Known maps: ${MAP_IDS.join(', ')}`);
  return make();
}
