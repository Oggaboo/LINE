/**
 * How each person walks and stands (docs/engine/characters.md#gait): their own way of walking,
 * from who they are, and how they feel and what they carry right now.
 *
 *  - **Traits** (fixed, per person): from their age, height, build and personality, and their id
 *    for the rest (the same every run): their walk ratio, how much they swing their arms, how much
 *    they bounce, how wide they step, a stoop, a shuffle, a limp for a few, their spirits today
 *    (down to cheerful), whether they're irritable anyway, and how they like to stand. A record's
 *    `gait` sets any of them. Packed into one number in the roster.
 *  - **State** (each tick): how angry, scared and excited they are, what's in their hands and
 *    whether they're hurrying. Packed into 16 bits a person, sent with each snapshot.
 *  - **The walk** (`gaitFrame`): step length and cadence from their speed and walk ratio (people
 *    lengthen their steps and quicken their cadence together, keeping step length over cadence
 *    about the same at any speed), how far the legs swing, each arm's swing, the bounce, the
 *    step width, a limp, how high the knees lift, and a lean and head angle added to any gesture.
 *
 * No three.js here: the simulation fills the traits and state, the renderer turns them into the
 * walk, and tests check the numbers.
 */
import { personalityOf, type NpcRecord } from '../population/records';
import type { Appearance } from '../population/appearance';
import { ageOf, hash01 } from './pace';

export interface GaitParams {
  /**
   * Walk ratio (step length in m over cadence in steps/min) of a 1.75 m adult. It stays about the
   * same from slow to fast walking (Sekiya and Nagasaki 1998): 0.0063 at their own pace in young
   * adults (Murakami and Otaka 2017).
   */
  walkRatio: number;
  /**
   * How the walk ratio grows with height (a power of height): people of different leg length walk
   * alike at the same Froude number, so at one speed a taller person's step grows as leg length
   * to the 0.71 (Donelan and Kram 1997's table), and the walk ratio as its square.
   */
  heightPower: number;
  /**
   * Below this speed (m/min) the walk ratio stops being constant: people keep a longer step and
   * drop the cadence (Murakami and Otaka 2017: about 62 m/min). It rises by `slowRise` at a stop.
   */
  slowBelow: number;
  slowRise: number;
  /** How much the walk ratio varies between people (± this share, uniform). */
  ratioSpread: number;
  /** The walk ratio by age: [age, factor], interpolated (older people take shorter steps). */
  ratioByAge: Array<[number, number]>;
  /**
   * Share of people with a limp or uneven walk, by age: [age, share], interpolated. From the
   * non-neurological gait disorders (mostly arthritis) in Verghese et al. 2006 and Mahlknecht
   * et al. 2013; three in four of them mild.
   */
  limpByAge: Array<[number, number]>;
  /** Age from which people start to slow and stiffen a little, and the age by which they're at their most. */
  stoopAges: [number, number];
  /** Share with a pronounced stoop, by age (hyperkyphosis in about a fifth of 70-79s: Katzman et al. 2012). */
  stoopByAge: Array<[number, number]>;
  /**
   * Share who shuffle, by age. Healthy ageing doesn't lower the feet (Barrett et al. 2010); a
   * shuffle comes with particular disorders, in about 2-7% of over-70s (Verghese et al. 2006).
   */
  shuffleByAge: Array<[number, number]>;
  /** Shares of people down today and cheerful today (the rest middling). A design choice: no source. */
  spiritsShares: [number, number];
  /**
   * How much slower someone down today walks, at their lowest (the simulation's pace): sad walkers
   * are slower in every study, about 11% when the sadness is felt rather than acted (Homagain 2022).
   */
  sadSlower: number;
  /** Shares of the ways of standing (STANDING_STYLES order). Phones: 62% of people waiting used theirs (Kruger et al. 2017); the rest a guess. */
  standShares: number[];
  /**
   * How much anger lengthens the step at full anger, at the same speed. Small: angry walkers take
   * longer strides but also a quicker cadence, mostly by walking faster (Halovic and Kroos 2018).
   */
  angerStride: number;
  /** How much fear shortens the step (and quickens the cadence) at full fear: scurrying (Halovic and Kroos 2018). */
  fearStride: number;
  /**
   * Arm swing with something in one hand, as a share of their own: the loaded arm, and the free
   * one (it swings less too). Yu 2026: shoulder range 28% and 63% of unloaded.
   */
  oneHandSwing: [number, number];
}

export const GAIT_PARAMS: GaitParams = {
  walkRatio: 0.0063,
  heightPower: 1.42,
  slowBelow: 62,
  slowRise: 0.5,
  ratioSpread: 0.1,
  // Over 70, from Hollman et al. 2011's step lengths and cadences, men and women each against
  // their height: about the young adults' ratio into the late 70s, 10% less by 85.
  ratioByAge: [
    [20, 1],
    [65, 1],
    [77, 0.97],
    [87, 0.89],
  ],
  limpByAge: [
    [20, 0.02],
    [60, 0.06],
    [70, 0.15],
    [85, 0.3],
  ],
  stoopAges: [60, 90],
  stoopByAge: [
    [60, 0],
    [70, 0.15],
    [80, 0.25],
    [90, 0.35],
  ],
  shuffleByAge: [
    [65, 0],
    [75, 0.03],
    [90, 0.08],
  ],
  spiritsShares: [0.15, 0.15],
  sadSlower: 0.1,
  standShares: [0.25, 0.12, 0.12, 0.06, 0.45],
  angerStride: 0.05,
  fearStride: 0.12,
  oneHandSwing: [0.28, 0.63],
};

/** How someone likes to stand when they're waiting with nothing else to do. */
export const STANDING_STYLES = ['shift', 'armsCrossed', 'pockets', 'watch', 'phone'] as const;
export type StandingStyle = (typeof STANDING_STYLES)[number];

/** A person's own way of walking (fixed). Each value 0..1 unless said. */
export interface GaitTraits {
  /** Their walk ratio as a multiple of the average (about 0.75..1.15). */
  ratio: number;
  /** Arm swing (0.5 small .. 1.5 big). */
  arms: number;
  /** Bounce (0.5 smooth .. 1.5 springy). */
  bounce: number;
  /** Step width (0 narrow .. 1 wide). */
  width: number;
  /** Stoop (0 upright .. 1 bent). */
  stoop: number;
  /** A shuffle: how much less the knees lift (0 none .. 1 a lot). */
  shuffle: number;
  /** A limp: -1 (left) .. 1 (right), 0 none. */
  limp: number;
  /** Spirits today: -1 down .. 0 .. 1 cheerful. */
  spirits: number;
  /** Irritable anyway (0..1): they walk as if that angry whatever happens (nobody, unless a record says so). */
  irritable: number;
  /** How they stand while waiting (an index into STANDING_STYLES). */
  stand: number;
}

const lerpTable = (table: Array<[number, number]>, x: number): number => {
  if (x <= table[0]![0]) return table[0]![1];
  for (let k = 1; k < table.length; k++) {
    const [x1, y1] = table[k]!;
    const [x0, y0] = table[k - 1]!;
    if (x <= x1) return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return table[table.length - 1]![1];
};

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/**
 * A person's gait traits: from their age, build and personality, and their id for the rest (no
 * random counter: the same person walks the same way every run, and nobody else's draws change).
 */
export function gaitTraitsFor(
  rec: Pick<NpcRecord, 'id' | 'age' | 'personality'> & { appearance?: Pick<Appearance, 'width'>; gait?: Partial<GaitTraits> },
  p = GAIT_PARAMS,
): GaitTraits {
  const id = rec.id;
  const h = (salt: number) => hash01(id * 31 + 17, salt);
  const age = ageOf(rec);
  const pers = personalityOf(rec);
  const [s0, s1] = p.stoopAges;
  const old = clamp((age - s0) / (s1 - s0), 0, 1);
  const limping = h(1) < lerpTable(p.limpByAge, age);
  const build = rec.appearance ? clamp((rec.appearance.width - 0.94) / 0.14, 0, 1) : h(2);
  const [down, up] = p.spiritsShares;
  const sp = h(12);
  let stand = 0;
  for (let k = 0, u = h(14), acc = 0; k < STANDING_STYLES.length; k++) {
    acc += p.standShares[k] ?? 0;
    stand = k;
    if (u < acc) break;
  }
  const t: GaitTraits = {
    ratio: lerpTable(p.ratioByAge, age) * (1 + (h(3) * 2 - 1) * p.ratioSpread),
    // Bold people swing their arms more; older people less.
    arms: clamp(0.6 + h(4) * 0.6 + (pers.boldness - 0.5) * 0.5 - old * 0.35, 0.4, 1.5),
    bounce: clamp(0.6 + h(5) * 0.7 + (pers.boldness - 0.5) * 0.3 - old * 0.5, 0.3, 1.5),
    // Step width hardly changes with age (Hollman et al. 2011).
    width: clamp(h(6) * 0.5 + build * 0.35 + old * 0.15, 0, 1),
    // A little forward with age for everyone; a pronounced stoop for some.
    stoop: h(15) < lerpTable(p.stoopByAge, age) ? 0.5 + h(7) * 0.5 : old * 0.3 * h(7),
    shuffle: h(8) < lerpTable(p.shuffleByAge, age) ? 0.5 + h(9) * 0.5 : 0,
    // Most limps are mild: a slightly uneven step, not a hobble.
    limp: limping ? (h(10) < 0.5 ? -1 : 1) * (h(11) < 0.75 ? 0.35 : 0.7 + h(16) * 0.3) : 0,
    // Most people are middling today; a few down, a few cheerful.
    spirits: sp < down ? -(0.4 + h(13) * 0.6) : sp > 1 - up ? 0.4 + h(13) * 0.6 : 0,
    irritable: 0,
    stand,
  };
  return rec.gait ? Object.assign(t, rec.gait) : t;
}

/** The factor on someone's own walking speed from their traits (down today: slower). */
export function moodPace(t: GaitTraits, p = GAIT_PARAMS): number {
  return 1 - p.sadSlower * Math.max(0, -t.spirits);
}

// Packed: ten values, each to a few levels, in one whole number under 2^24 (exact in a float32).
// Signed values have an odd number of levels, so 0 is exact (no limp is no limp).
const T_LEVELS: Array<[keyof GaitTraits, number, number, number]> = [
  // [field, levels, lo, hi]
  ['ratio', 8, 0.7, 1.2],
  ['arms', 8, 0.4, 1.5],
  ['bounce', 5, 0.3, 1.5],
  ['width', 4, 0, 1],
  ['stoop', 4, 0, 1],
  ['shuffle', 4, 0, 1],
  ['limp', 7, -1, 1],
  ['spirits', 7, -1, 1],
  ['stand', 5, 0, 4],
  ['irritable', 3, 0, 1],
];

/** Packs gait traits into one number (for the roster; never 0, which unpacks as an average walker). */
export function packGaitTraits(t: GaitTraits): number {
  let v = 1;
  let mul = 1;
  for (const [k, levels, lo, hi] of T_LEVELS) {
    const q = Math.round(((clamp(t[k], lo, hi) - lo) / (hi - lo)) * (levels - 1));
    v += q * mul;
    mul *= levels;
  }
  return v;
}

/** Unpacks gait traits (into `out`, reused). */
export function unpackGaitTraits(v: number, out: GaitTraits = neutralTraits()): GaitTraits {
  if (!(v >= 1)) return Object.assign(out, neutralTraits());
  let rest = Math.floor(v) - 1;
  for (const [k, levels, lo, hi] of T_LEVELS) {
    const q = rest % levels;
    rest = Math.floor(rest / levels);
    out[k] = lo + (q / (levels - 1)) * (hi - lo);
  }
  out.stand = Math.round(out.stand);
  return out;
}

/** An average walker. */
export function neutralTraits(): GaitTraits {
  return { ratio: 1, arms: 1, bounce: 1, width: 0.3, stoop: 0, shuffle: 0, limp: 0, spirits: 0, irritable: 0, stand: 0 };
}

/** What's in someone's hands, for their walk: nothing, something in one hand, or both arms full. */
export const HANDS_NONE = 0;
export const HANDS_ONE = 1;
export const HANDS_BOTH = 2;

/** How someone feels and what they carry right now (each 0..1, hands 0..2). */
export interface GaitState {
  anger: number;
  fear: number;
  excitement: number;
  hands: number;
  /** Hurrying (walking faster than their own pace to be on time). */
  hurry: number;
}

/** Packs gait state into 16 bits: anger 4, fear 3, excitement 3, hands 2, hurry 2. */
export function packGaitState(anger: number, fear: number, excitement: number, hands: number, hurry: number): number {
  const q = (v: number, top: number) => Math.round(clamp(v, 0, 1) * top);
  return q(anger, 15) | (q(fear, 7) << 4) | (q(excitement, 7) << 7) | (clamp(hands | 0, 0, 3) << 10) | (q(hurry, 3) << 12);
}

/** Unpacks gait state (into `out`, reused). */
export function unpackGaitState(v: number, out: GaitState = { anger: 0, fear: 0, excitement: 0, hands: 0, hurry: 0 }): GaitState {
  out.anger = (v & 15) / 15;
  out.fear = ((v >> 4) & 7) / 7;
  out.excitement = ((v >> 7) & 7) / 7;
  out.hands = (v >> 10) & 3;
  out.hurry = ((v >> 12) & 3) / 3;
  return out;
}

const irritated: GaitState = { anger: 0, fear: 0, excitement: 0, hands: 0, hurry: 0 };
const IRRITABLE_STATE = (s: GaitState, anger: number): GaitState => Object.assign(irritated, s, { anger });

/** One frame of someone's walk (what the renderer draws). */
export interface GaitFrame {
  /** Steps a minute. */
  cadence: number;
  /** Step length (m). */
  step: number;
  /** How far the legs swing (1: an average adult at 1.34 m/s). */
  amp: number;
  /** Each arm's swing, as a multiple of the usual (0: held still). */
  armR: number;
  armL: number;
  /** Arms held for what's carried (added to the shoulders and elbows, rad). */
  holdShoulder: number;
  holdElbow: number;
  /** Bounce (1: the usual). */
  bounce: number;
  /** Step width (0..1). */
  width: number;
  /** Limp (-1 left .. 1 right). */
  limp: number;
  /** How high the knees lift (1: the usual). */
  knee: number;
  /** Side-to-side sway of the hips (1: the usual). */
  sway: number;
  /** Upper body lean (rad; forward is negative) and head tilt (rad; down is negative), added to any gesture's. */
  lean: number;
  head: number;
}

export function emptyFrame(): GaitFrame {
  return { cadence: 0, step: 0, amp: 0, armR: 1, armL: 1, holdShoulder: 0, holdElbow: 0, bounce: 1, width: 0.3, limp: 0, knee: 1, sway: 1, lean: 0, head: 0 };
}

/** How a person's walk ratio scales with their height (a multiple of 1.75 m): worth keeping per person (a pow is slow). */
export function legFactor(height: number, p = GAIT_PARAMS): number {
  return Math.pow(height, p.heightPower);
}

/**
 * Someone's walk at `speed` (m/s), from their traits, their state and their height (as a multiple
 * of 1.75 m). Writes into `out` and returns it. `leg` is `legFactor(height)`, if kept. The same as
 * `gaitStep` then `gaitShape`: only the step depends on the speed, so a renderer can keep each
 * person's shape until their state changes.
 */
export function gaitFrame(
  t: GaitTraits,
  st: GaitState,
  speed: number,
  height: number,
  out: GaitFrame = emptyFrame(),
  p = GAIT_PARAMS,
  leg = legFactor(height, p),
): GaitFrame {
  gaitStep(t, st, speed, height, out, p, leg);
  return gaitShape(t, st, out);
}

/** The steps: cadence, step length and how far the legs swing, at `speed` (see `gaitFrame`). */
export function gaitStep(t: GaitTraits, st: GaitState, speed: number, height: number, out: GaitFrame, p = GAIT_PARAMS, leg = legFactor(height, p)): GaitFrame {
  return gaitStepBy(t.ratio * strideMood(t, st, p), speed, height, out, p, leg);
}

/** How their mood changes their walk ratio: anger (or being irritable anyway) lengthens the step, fear shortens it. */
export function strideMood(t: GaitTraits, st: GaitState, p = GAIT_PARAMS): number {
  const anger = t.irritable > st.anger ? t.irritable : st.anger;
  return 1 + anger * p.angerStride - st.fear * p.fearStride;
}

/** `gaitStep` with their walk ratio factor (`traits.ratio x strideMood`) worked out already. */
export function gaitStepBy(ratio: number, speed: number, height: number, out: GaitFrame, p = GAIT_PARAMS, leg = legFactor(height, p)): GaitFrame {
  // Walk ratio: their own, scaled with leg length and their mood; slow walking takes longer,
  // slower steps than the ratio alone would give.
  const vMin = speed * 60;
  const slow = vMin < p.slowBelow ? 1 + (p.slowRise * (p.slowBelow - vMin)) / p.slowBelow : 1;
  const wr = p.walkRatio * leg * ratio * slow;
  // speed = step x cadence and step = wr x cadence, so cadence = sqrt(speed / wr).
  const cadence = vMin > 0.6 ? Math.sqrt(vMin / wr) : 0;
  out.cadence = cadence;
  out.step = cadence > 0 ? vMin / cadence : 0;
  // Leg swing grows with the step, relative to the legs (0.712 m: an average adult's step at 1.34 m/s).
  out.amp = Math.min(1.3, out.step / (0.712 * height));
  return out;
}

/** Everything else in the walk (arms, bounce, width, limp, knees, sway, posture): it doesn't depend on speed. */
export function gaitShape(t: GaitTraits, st: GaitState, out: GaitFrame): GaitFrame {
  const sad = Math.max(0, -t.spirits);
  const cheer = Math.max(0, t.spirits);
  const s = t.irritable > st.anger ? IRRITABLE_STATE(st, t.irritable) : st;
  const p = GAIT_PARAMS;
  // Arms: their own swing; bigger angry, excited, cheerful or hurrying; smaller down or scared
  // (Roether et al. 2009, Halovic and Kroos 2018, Michalak et al. 2009).
  const arms = t.arms * (1 + s.anger * 0.5 + s.excitement * 0.3 + cheer * 0.15 + s.hurry * 0.3 - sad * 0.35 - s.fear * 0.3);
  out.armR = out.armL = clamp(arms, 0, 2);
  out.holdShoulder = 0;
  // Angry or scared, the elbows stay more bent (Roether et al. 2009).
  out.holdElbow = Math.min(0.45, (s.anger + s.fear) * 0.35);
  if (s.hands === HANDS_ONE) {
    // Something in the right hand: that arm hardly swings, and the free one swings less too.
    out.armR *= p.oneHandSwing[0];
    out.armL *= p.oneHandSwing[1];
  } else if (s.hands === HANDS_BOTH) {
    // A box in both arms: held in front, elbows bent, no swing.
    out.armR = out.armL = 0;
    out.holdShoulder = 0.45;
    out.holdElbow = 1.25;
  }
  out.bounce = clamp(t.bounce * (1 + cheer * 0.5 + s.excitement * 0.5 + s.anger * 0.3 - sad * 0.4 - t.shuffle * 0.6), 0, 2);
  out.width = clamp(t.width + s.fear * 0.2, 0, 1);
  out.limp = t.limp;
  out.knee = clamp(1 - t.shuffle * 0.6 + s.anger * 0.15 - sad * 0.1, 0.2, 1.3);
  // Sad walkers sway more from side to side (Michalak et al. 2009).
  out.sway = clamp(0.6 + t.width * 0.6 + cheer * 0.3 + sad * 0.3 + Math.abs(t.limp) * 0.6, 0, 2);
  // Posture: a stoop and low spirits bend them forward and the head down (Gross et al. 2012);
  // anger and hurry push the chest forward; cheerful people stand up straighter with their head
  // up; fear hunches; a box in front leans them back a little (Ahn et al. 2022).
  out.lean =
    -(t.stoop * 0.28 + sad * 0.08 + s.anger * 0.07 + s.hurry * 0.05 + s.fear * 0.06) + cheer * 0.04 + (s.hands === HANDS_BOTH ? 0.05 : 0);
  out.head = -(t.stoop * 0.12 + sad * 0.3 + s.fear * 0.1) + cheer * 0.08;
  return out;
}
