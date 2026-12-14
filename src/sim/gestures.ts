/**
 * Gestures and custom animations: what people's arms, knees, back and head do, as keyframed data.
 *
 * A gesture is a short loop or a one-off, given as poses on a timeline. Each pose sets any of
 * eight channels, in radians (crouch 0..1), added on top of walking, standing or sitting:
 *
 * | Channel | What | + means |
 * |---|---|---|
 * | `rShoulder`, `lShoulder` | raise the arm at the shoulder | forward and up (1.5 straight out, 2.8 overhead) |
 * | `rElbow`, `lElbow` | bend the forearm | forward and up (1.5 a right angle) |
 * | `crouch` | bend the knees and lower the body | 0 standing .. 1 squatting |
 * | `lean` | tip the upper body at the hips | backwards (forward is negative) |
 * | `head` | tilt the head | up (down is negative) |
 * | `fold` | turn both arms in at the shoulder, so bent forearms cross in front | inwards (1 crosses them) |
 *
 * The simulation sets someone's gesture by name (`sim.gesture(agent, 'wave', 3)`, an event's
 * `w.gesture`, a behaviour's `gesture` step); the renderer plays it from the moment it started,
 * eased in and out. Define your own once, at start-up, in code every thread loads (the map or
 * scenario module), so the names mean the same everywhere:
 *
 * ```ts
 * defineGesture({ name: 'salute', seconds: 2, loop: false, keys: [
 *   { at: 0, rShoulder: 0 }, { at: 0.2, rShoulder: 2.5, rElbow: 2.2 }, { at: 0.8, rShoulder: 2.5, rElbow: 2.2 }, { at: 1, rShoulder: 0 },
 * ] });
 * ```
 *
 * No three.js here: the simulation (any thread) and the renderer both use this module.
 */

export interface PoseKey {
  /** Where on the timeline (0 start .. 1 end of a cycle). */
  at: number;
  rShoulder?: number;
  rElbow?: number;
  lShoulder?: number;
  lElbow?: number;
  /** 0 standing .. 1 squatting. */
  crouch?: number;
  lean?: number;
  head?: number;
  /** Both arms turned in at the shoulder: bent forearms come across the body (1: crossed). */
  fold?: number;
}

export interface GestureDef {
  name: string;
  /** Length of one cycle (s). Default 1. */
  seconds?: number;
  /** Repeats (true, default) or plays once and holds its last pose. */
  loop?: boolean;
  /** Poses in order of `at`; channels left out are 0. One key: a held pose. */
  keys: readonly PoseKey[];
  /** Loops start at a different point for each person (so a crowd doesn't move in step). Default true. */
  desync?: boolean;
}

/** The channels, in the order the renderer writes them. */
export const POSE_CHANNELS = ['rShoulder', 'rElbow', 'lShoulder', 'lElbow', 'crouch', 'lean', 'head', 'fold'] as const;
export type PoseChannel = (typeof POSE_CHANNELS)[number];

/** The gestures every world has. */
export const BUILTIN_GESTURES = [
  'none',
  'argue',
  'point',
  'phone',
  'shrug',
  'handUp',
  'punch',
  'shove',
  'cheer',
  'restrain',
  'cower',
  'coverFace',
  'wave',
  'callPhone',
  'flinch',
  'beckon',
  'lookUp',
  'pointUp',
  'filmUp',
  'text',
  'eyesDown',
  'nod',
  'chat',
  'offer',
  'handsUp',
  'palmsOut',
  'armsCrossed',
  'pockets',
  'watch',
  'pickUp',
  'stumble',
  'holdDoor',
  'photo',
] as const;
export type BuiltinGesture = (typeof BUILTIN_GESTURES)[number];
/** A gesture's name: a built-in one, or one added with defineGesture. */
export type Gesture = BuiltinGesture | (string & {});

const both = (s: number, e: number) => ({ rShoulder: s, rElbow: e, lShoulder: s, lElbow: e });

const DEFS: GestureDef[] = [
  { name: 'none', keys: [{ at: 0 }] },
  // Gesticulating: both forearms up, the right one beating.
  {
    name: 'argue',
    seconds: 1.14,
    keys: [0, 0.25, 0.5, 0.75, 1].map((at, k) => {
      const beat = 0.25 * [0, 1, 0, -1, 0][k]!;
      return { at, rShoulder: 0.85 + beat, rElbow: 1.0 - beat, lShoulder: 0.45, lElbow: 0.9 };
    }),
  },
  { name: 'point', keys: [{ at: 0, rShoulder: 1.45, rElbow: -0.2 }] },
  { name: 'phone', keys: [{ at: 0, rShoulder: 0.95, rElbow: 1.35 }] },
  { name: 'shrug', keys: [{ at: 0, ...both(0.3, 1.35) }] },
  { name: 'handUp', keys: [{ at: 0, rShoulder: 2.7, rElbow: -0.15 }] },
  // Punching: the right arm jabbing out, the left up guarding.
  {
    name: 'punch',
    seconds: 0.9,
    keys: [
      { at: 0, rShoulder: 0.9, rElbow: 1.3, lShoulder: 0.7, lElbow: 1.4 },
      { at: 0.25, rShoulder: 1.6, rElbow: 0.2, lShoulder: 0.7, lElbow: 1.4 },
      { at: 0.5, rShoulder: 0.9, rElbow: 1.3, lShoulder: 0.7, lElbow: 1.4 },
      { at: 1, rShoulder: 0.9, rElbow: 1.3, lShoulder: 0.7, lElbow: 1.4 },
    ],
  },
  { name: 'shove', keys: [{ at: 0, ...both(1.45, 0.1) }] },
  // Cheering: a fist pumping overhead.
  {
    name: 'cheer',
    seconds: 1.14,
    keys: [0, 0.25, 0.5, 0.75, 1].map((at, k) => {
      const beat = 0.25 * [0, 1, 0, -1, 0][k]!;
      return { at, rShoulder: 2.5 + beat, rElbow: 0.5 - beat };
    }),
  },
  { name: 'restrain', keys: [{ at: 0, ...both(1.15, 0.7) }] },
  // Scared: down low, arms over the head.
  { name: 'cower', keys: [{ at: 0, ...both(2.3, 2.0), crouch: 0.55, lean: -0.2, head: -0.35 }] },
  { name: 'coverFace', keys: [{ at: 0, ...both(1.6, 2.2), head: -0.2 }] },
  {
    name: 'wave',
    seconds: 0.8,
    keys: [
      { at: 0, rShoulder: 2.6, rElbow: 0.2 },
      { at: 0.5, rShoulder: 2.6, rElbow: 0.8 },
      { at: 1, rShoulder: 2.6, rElbow: 0.2 },
    ],
  },
  { name: 'callPhone', keys: [{ at: 0, rShoulder: 1.0, rElbow: 2.5, head: -0.1 }] },
  // A start: ducking a little, arms up, then easing off.
  {
    name: 'flinch',
    seconds: 0.9,
    loop: false,
    keys: [
      { at: 0, ...both(0, 0) },
      { at: 0.2, ...both(1.3, 1.7), crouch: 0.25, lean: 0.15, head: -0.15 },
      { at: 1, ...both(0.6, 1.0), crouch: 0.1 },
    ],
  },
  // "Come here": arm out, beckoning.
  {
    name: 'beckon',
    seconds: 0.9,
    keys: [
      { at: 0, rShoulder: 1.2, rElbow: 0.3 },
      { at: 0.5, rShoulder: 1.2, rElbow: 1.6 },
      { at: 1, rShoulder: 1.2, rElbow: 0.3 },
    ],
  },
  // Something overhead: head back, a little lean back.
  { name: 'lookUp', keys: [{ at: 0, head: 0.6, lean: 0.06 }] },
  { name: 'pointUp', keys: [{ at: 0, rShoulder: 2.45, rElbow: -0.1, head: 0.55, lean: 0.05 }] },
  // Filming something overhead: phone up in front of the face.
  { name: 'filmUp', keys: [{ at: 0, rShoulder: 2.0, rElbow: 1.15, lShoulder: 1.7, lElbow: 1.5, head: 0.5, lean: 0.05 }] },
  // Texting as they walk: both hands in front, head down about 30 degrees (Schabrun et al. 2014).
  { name: 'text', keys: [{ at: 0, rShoulder: 0.55, rElbow: 1.5, lShoulder: 0.5, lElbow: 1.45, head: -0.52 }] },
  // Eyes down as a stranger passes (Goffman's "dimming of lights").
  { name: 'eyesDown', keys: [{ at: 0, head: -0.22 }] },
  // A nod: down and back up, once.
  {
    name: 'nod',
    seconds: 0.9,
    keys: [
      { at: 0, head: 0 },
      { at: 0.3, head: -0.3 },
      { at: 0.65, head: 0.05 },
      { at: 1, head: 0 },
    ],
  },
  // Talking with someone: a hand moving a little now and then.
  {
    name: 'chat',
    seconds: 1.6,
    keys: [0, 0.3, 0.6, 1].map((at, k) => ({ at, rShoulder: 0.35 + 0.12 * [0, 1, 0, 0][k]!, rElbow: 1.2 + 0.25 * [0, 1, -0.5, 0][k]!, head: 0.04 })),
  },
  // Holding out a leaflet.
  { name: 'offer', keys: [{ at: 0, rShoulder: 1.15, rElbow: 0.35 }] },
  // Hands up, palms out: "don't hurt me" (someone with a weapon).
  { name: 'handsUp', keys: [{ at: 0, ...both(2.4, 1.3), lean: 0.08 }] },
  // Palms out at chest height: "back off", "easy".
  { name: 'palmsOut', keys: [{ at: 0, ...both(1.25, 0.55), lean: 0.05 }] },
  // Standing with arms folded: waiting it out, or backing a friend up.
  { name: 'armsCrossed', keys: [{ at: 0, ...both(0.35, 1.75), fold: 1.15 }] },
  // Hands in pockets: arms a little back, forearms bent in to the hips.
  { name: 'pockets', keys: [{ at: 0, ...both(-0.1, 0.4), fold: 0.35 }] },
  // A look at a watch on the left wrist: forearm up, head down, and back.
  {
    name: 'watch',
    seconds: 2.4,
    loop: false,
    keys: [
      { at: 0 },
      { at: 0.25, lShoulder: 0.75, lElbow: 1.75, head: -0.35 },
      { at: 0.75, lShoulder: 0.75, lElbow: 1.75, head: -0.35 },
      { at: 1 },
    ],
  },
  // Crouched, picking things up off the ground: reaching down, one hand then the other.
  {
    name: 'pickUp',
    seconds: 1.6,
    keys: [
      { at: 0, crouch: 0.85, lean: 0.5, head: -0.5, rShoulder: 0.55, rElbow: 0.2, lShoulder: 0.85, lElbow: 0.3 },
      { at: 0.5, crouch: 0.85, lean: 0.5, head: -0.5, rShoulder: 0.85, rElbow: 0.3, lShoulder: 0.55, lElbow: 0.2 },
      { at: 1, crouch: 0.85, lean: 0.5, head: -0.5, rShoulder: 0.55, rElbow: 0.2, lShoulder: 0.85, lElbow: 0.3 },
    ],
  },
  // A trip: lurching forward, arms out, and catching themselves.
  {
    name: 'stumble',
    seconds: 1.3,
    loop: false,
    keys: [
      { at: 0 },
      { at: 0.2, lean: 0.45, crouch: 0.2, head: -0.2, ...both(1.3, 0.3) },
      { at: 0.55, lean: 0.2, crouch: 0.1, ...both(0.8, 0.4) },
      { at: 1 },
    ],
  },
  // Holding a door open behind them for someone: an arm out, the hand on the door.
  { name: 'holdDoor', keys: [{ at: 0, rShoulder: 1.1, rElbow: 0.3, lean: -0.03 }] },
  // Taking a photo with a phone held up in both hands at eye level.
  { name: 'photo', keys: [{ at: 0, rShoulder: 1.45, rElbow: 1.25, lShoulder: 1.4, lElbow: 1.35, head: -0.05 }] },
];

/** Every gesture's name, by index (the snapshot carries the index). */
export const GESTURES: string[] = DEFS.map((d) => d.name);
/** Each gesture's keys as numbers (channel values, key after key), made when first sampled. */
const PACKED: Array<Float32Array | undefined> = [];

/**
 * Adds a gesture (or replaces one of that name); returns its index. Call it in code every thread
 * runs (the map or scenario module), before the world starts, so indexes agree everywhere.
 */
export function defineGesture(def: GestureDef): number {
  const problems = checkGesture(def);
  if (problems.length) throw new Error(`defineGesture('${def.name}'): ${problems.join('; ')}`);
  const sorted = { ...def, keys: [...def.keys].sort((a, b) => a.at - b.at) };
  const k = GESTURES.indexOf(def.name);
  if (k >= 0) {
    DEFS[k] = sorted;
    PACKED[k] = undefined;
    return k;
  }
  if (DEFS.length >= 255) throw new Error('defineGesture: at most 255 gestures');
  DEFS.push(sorted);
  GESTURES.push(def.name);
  return DEFS.length - 1;
}

/** What's wrong with a gesture definition, if anything (empty: fine). */
export function checkGesture(def: GestureDef): string[] {
  const out: string[] = [];
  if (!def || typeof def.name !== 'string' || !def.name) out.push('needs a name');
  if (!Array.isArray(def?.keys) || def.keys.length === 0) out.push('needs at least one key, e.g. { at: 0, rShoulder: 1.5 }');
  for (const k of def?.keys ?? []) {
    if (typeof k.at !== 'number' || k.at < 0 || k.at > 1) out.push(`key at ${k.at}: 'at' must be 0..1`);
    for (const c of Object.keys(k)) if (c !== 'at' && !(POSE_CHANNELS as readonly string[]).includes(c)) out.push(`unknown channel '${c}' (channels: ${POSE_CHANNELS.join(', ')})`);
  }
  if (def?.seconds !== undefined && !(def.seconds > 0)) out.push("'seconds' must be more than 0");
  return out;
}

/** A gesture's index by name, or -1. */
export function gestureIndex(name: string): number {
  return GESTURES.indexOf(name);
}

/** A gesture's definition by index. */
export function gestureDef(index: number): GestureDef | undefined {
  return DEFS[index];
}

function packedKeys(index: number, def: GestureDef): Float32Array {
  let v = PACKED[index];
  if (!v) {
    const nc = POSE_CHANNELS.length;
    v = new Float32Array(def.keys.length * nc);
    def.keys.forEach((key, k) => POSE_CHANNELS.forEach((ch, c) => (v![k * nc + c] = key[ch] ?? 0)));
    PACKED[index] = v;
  }
  return v;
}

/**
 * The pose `t` seconds into gesture `index`, scaled by `amount` (0..1, for easing in and out),
 * into out[0..7] (POSE_CHANNELS order). `seed` (0..1) desyncs loops between people.
 */
export function samplePose(index: number, t: number, seed: number, amount: number, out: Float32Array | number[], at = 0): void {
  const def = DEFS[index];
  const nc = POSE_CHANNELS.length;
  if (!def || index === 0 || amount <= 0) {
    for (let c = 0; c < nc; c++) out[at + c] = 0;
    return;
  }
  const vals = packedKeys(index, def);
  const keys = def.keys;
  // One key: a held pose.
  if (keys.length === 1) {
    for (let c = 0; c < nc; c++) out[at + c] = vals[c]! * amount;
    return;
  }
  const len = def.seconds ?? 1;
  let u = t / len;
  if (def.loop === false) u = Math.min(1, Math.max(0, u));
  else u = (u + (def.desync === false ? 0 : seed)) % 1;
  // The two keys either side of u.
  let k = 0;
  while (k + 1 < keys.length && keys[k + 1]!.at <= u) k++;
  const a = keys[k]!;
  const b = keys[Math.min(k + 1, keys.length - 1)]!;
  const span = b.at - a.at;
  const f = span > 1e-6 ? Math.min(1, Math.max(0, (u - a.at) / span)) : 0;
  // Smoothstep between keys: no sudden starts.
  const s = f * f * (3 - 2 * f);
  const ia = k * nc;
  const ib = Math.min(k + 1, keys.length - 1) * nc;
  for (let c = 0; c < nc; c++) {
    const va = vals[ia + c]!;
    out[at + c] = (va + (vals[ib + c]! - va) * s) * amount;
  }
}
