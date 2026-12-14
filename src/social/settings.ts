/**
 * Settings: the kind of place someone is in, and the norms that come with it (Barker's behaviour
 * settings: people slip into a place's standing patterns of behaviour as they arrive). Quiet in a
 * lift, chatty at a counter, heads down at desks, unhurried on a leisure street.
 *
 * A place names its setting (`PlaceDef.setting`); open ground has the map's (`MapDef.setting`,
 * default 'street'). The 'street' norms are all neutral (1), so a map that names no settings
 * behaves as if settings didn't exist. Systems read the norms they care about: speech reads
 * `voice`; walking pace, glances and greetings read theirs (docs/engine/settings.md says which
 * are read so far).
 */
import type { MapDef, PlaceDef } from '../world/map';

export interface SettingNorms {
  /** How loudly people talk (multiplies a line's loudness; shouting stays shouting). */
  voice: number;
  /** How readily people speak to, greet or nod at strangers (multiplies those chances). */
  strangers: number;
  /** How much people look at each other (multiplies glance chances and lengths). */
  gaze: number;
  /** Personal space kept from strangers when standing (m). */
  personal: number;
  /** Walking pace, against a person's own. */
  pace: number;
  /** People waiting here form a line, rather than a cluster. */
  queue: boolean;
  /** Where people who stop prefer to stand: at the edges (walls, doorways, shop fronts) or anywhere. */
  stand: 'edge' | 'any';
  /** Under the open sky: people here see and hear what's overhead (a plane, fireworks). */
  outdoors: boolean;
  /** What it is, in words. */
  note: string;
}

const NEUTRAL: SettingNorms = { voice: 1, strangers: 1, gaze: 1, personal: 0.8, pace: 1, queue: false, stand: 'edge', outdoors: true, note: 'a street: people with somewhere to be' };

/** The engine's settings. `defineSetting` adds or changes one. */
export const SETTINGS: Record<string, SettingNorms> = {
  street: NEUTRAL,
  leisure: { ...NEUTRAL, pace: 0.75, gaze: 1.3, strangers: 1.2, note: 'a street people stroll: slower, more in groups, more looking about' },
  service: { ...NEUTRAL, voice: 0.8, strangers: 1.5, queue: true, personal: 0.6, outdoors: false, note: 'a counter: queue, order, talk to the staff' },
  workplace: { ...NEUTRAL, voice: 0.6, strangers: 0.7, gaze: 0.8, pace: 0.9, outdoors: false, note: 'desks: quiet, greet the people you know' },
  lift: { ...NEUTRAL, voice: 0.4, strangers: 0.3, gaze: 0.3, personal: 0.4, stand: 'any', outdoors: false, note: 'a lift: silence, eyes front, one glance at most' },
  home: { ...NEUTRAL, voice: 0.8, strangers: 0.5, pace: 0.8, stand: 'any', outdoors: false, note: 'home: the people here are family' },
  transit: { ...NEUTRAL, voice: 0.8, strangers: 0.5, gaze: 0.6, pace: 1.1, queue: true, outdoors: false, note: 'a station: hurrying, phones, little talk' },
  gathering: { ...NEUTRAL, voice: 1.3, strangers: 1.6, gaze: 1.4, personal: 0.5, pace: 0.8, stand: 'any', note: 'a crowd with a shared purpose: loud, close, talking to strangers' },
};

/** Adds a setting, or changes one: missing norms come from `base` (default 'street'). */
export function defineSetting(id: string, norms: Partial<SettingNorms> & { base?: string }): SettingNorms {
  const { base, ...rest } = norms;
  const from = SETTINGS[base ?? 'street'];
  if (!from) throw new Error(`Unknown base setting '${base}' (known: ${Object.keys(SETTINGS).join(', ')})`);
  const s = { ...from, ...rest };
  SETTINGS[id] = s;
  return s;
}

/** The setting id of a place (or of open ground, for null), on this map. */
export function settingIdOf(map: Pick<MapDef, 'setting'>, place: PlaceDef | null): string {
  return place?.setting ?? map.setting ?? 'street';
}

/** The norms of a setting id (the street's, if it's unknown). */
export function normsOf(id: string): SettingNorms {
  return SETTINGS[id] ?? NEUTRAL;
}
