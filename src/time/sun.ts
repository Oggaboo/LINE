/**
 * Where the sun is at a time of day, for lighting a map that names its place on Earth (see
 * MapDef.sun). Declination from the day of the year (Spencer's series, a small fraction of a
 * degree out), the hour angle from the time since solar noon; good to well under a degree, which
 * is plenty for light and shadow.
 * Map axes: north is -z, east +x (turned by `north` if the map's north is elsewhere).
 */

export interface SunSettings {
  /** Latitude in degrees (north positive). */
  latitude: number;
  /** Day of the year, 1 to 365. */
  dayOfYear: number;
  /** Clock time of solar noon (s since midnight; default 12:00, about 13:00 in summer time). */
  noon?: number;
  /** Map yaw of north (default 0: north is -z). */
  north?: number;
}

export interface SunPosition {
  /** Degrees above the horizon (negative: night). */
  elevation: number;
  /** Degrees clockwise from north. */
  azimuth: number;
  /** Unit vector towards the sun, in map coordinates. */
  x: number;
  y: number;
  z: number;
}

const RAD = Math.PI / 180;

export function sunPosition(timeOfDay: number, s: SunSettings): SunPosition {
  const g = (2 * Math.PI * (s.dayOfYear - 1)) / 365;
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const lat = s.latitude * RAD;
  const hour = ((timeOfDay - (s.noon ?? 43200)) / 3600) * 15 * RAD;
  const sinEl = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(hour);
  const el = Math.asin(Math.max(-1, Math.min(1, sinEl)));
  // Azimuth from north, clockwise.
  const cosAz = (Math.sin(decl) - Math.sin(el) * Math.sin(lat)) / Math.max(1e-6, Math.cos(el) * Math.cos(lat));
  let az = Math.acos(Math.max(-1, Math.min(1, cosAz)));
  if (hour > 0) az = 2 * Math.PI - az;
  const turn = s.north ?? 0;
  // North (az 0) is -z, east (az 90) is +x, before turning by the map's north.
  const h = Math.cos(el);
  const ex = Math.sin(az) * h;
  const ez = -Math.cos(az) * h;
  const c = Math.cos(turn);
  const sn = Math.sin(turn);
  return { elevation: el / RAD, azimuth: az / RAD, x: ex * c - ez * sn, y: Math.sin(el), z: ex * sn + ez * c };
}

/** The sky's colour and the sun's light (sRGB, 0..1) for a sun elevation (degrees): night, dawn, day. */
export function skyFor(elevation: number): { sky: [number, number, number]; light: [number, number, number]; intensity: number; ambient: number } {
  const mix = (a: [number, number, number], b: [number, number, number], t: number): [number, number, number] => {
    const u = Math.max(0, Math.min(1, t));
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
  };
  const night: [number, number, number] = [0.05, 0.07, 0.13];
  const dawn: [number, number, number] = [0.88, 0.71, 0.6];
  // The engine's fixed daylight sky, #b9c7d6.
  const day: [number, number, number] = [0.725, 0.78, 0.84];
  // Dawn colours only while the sun is within a few degrees of the horizon.
  const sky = elevation < 0 ? mix(night, dawn, (elevation + 8) / 8) : mix(dawn, day, elevation / 7);
  const warm: [number, number, number] = [1, 0.7, 0.45];
  const white: [number, number, number] = [1, 0.96, 0.88];
  return {
    sky,
    light: mix(warm, white, elevation / 25),
    intensity: elevation <= -2 ? 0 : Math.min(2.4, 2.4 * Math.max(0, (elevation + 2) / 22)),
    ambient: 0.35 + 0.9 * Math.max(0, Math.min(1, (elevation + 6) / 20)),
  };
}
