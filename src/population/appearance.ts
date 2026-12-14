/**
 * NPC appearance: colours, hairstyle and proportions.
 *
 * `appearanceFor(seed)` generates a varied, realistic look from a number, so the same record
 * always looks the same. Scenarios can override any field (uniforms, staff clothing).
 */

export interface Appearance {
  skin: number;
  shirt: number;
  pants: number;
  hair: number;
  /** 0 bald, 1 short, 2 long, 3 bun. */
  hairStyle: number;
  height: number;
  width: number;
  seed: number;
  /** A jacket over the shirt, 0xRRGGBB; none if left out. A jacket has long sleeves. */
  jacket?: number;
  /** The jacket is worn open, showing the shirt down the front. */
  jacketOpen?: boolean;
  /** The shirt has long sleeves. */
  longSleeves?: boolean;
  /** Bare legs below the knee (shorts or a skirt). */
  bareLegs?: boolean;
  /** Shoe colour, 0xRRGGBB (else near-black, `SHOES`). */
  shoes?: number;
}

/** The shoe colour for people whose appearance doesn't give one. */
export const SHOES = 0x171413;

const hex = (s: string) => Number.parseInt(s.slice(1), 16);

const SKIN = ['#f3d3bd', '#e8bf9f', '#d9a57e', '#c88c63', '#ad7049', '#8f5536', '#6e3d24', '#4b2a19'].map(hex);
const HAIR = ['#17110d', '#2e1d13', '#4a2f1d', '#6e4a2c', '#a07a45', '#c9a560', '#7d3018', '#8f8a84'].map(hex);
const HAIR_WEIGHTS = [22, 22, 18, 12, 8, 7, 5, 6];
const SHIRT = [
  '#e9e6df', '#1f2a44', '#3a3f47', '#121316', '#8c1d24', '#2f5d3a', '#c79a2b', '#6d9dc5', '#5a2133', '#cbb99a',
  '#d96c2e', '#3f6f78', '#7a6b8f', '#a3b18a', '#e0c9c9', '#244f8f',
].map(hex);
const PANTS = ['#2b3a55', '#3d5679', '#1b1c20', '#45474d', '#9a8461', '#5a4632', '#20283a', '#6b6f75'].map(hex);

/** Small, fast, stable hash -> [0, 1). */
function hash(i: number, salt: number): number {
  let h = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(salt, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function weighted(r: number, weights: number[]): number {
  const total = weights.reduce((s, w) => s + w, 0);
  let acc = 0;
  for (let k = 0; k < weights.length; k++) {
    acc += weights[k]! / total;
    if (r < acc) return k;
  }
  return weights.length - 1;
}

/** Varies a colour's brightness slightly so two people in "navy" aren't identical. */
function shade(rgb: number, f: number): number {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v * f)));
  return (c((rgb >> 16) & 255) << 16) | (c((rgb >> 8) & 255) << 8) | c(rgb & 255);
}

export function appearanceFor(i: number, age?: number): Appearance {
  i = Math.floor(i);
  const style = weighted(hash(i, 5), [8, 47, 30, 15]);
  const grey = hash(i, 6) < 0.08;
  const a: Appearance = {
    skin: SKIN[Math.floor(hash(i, 1) * SKIN.length)]!,
    shirt: shade(SHIRT[Math.floor(hash(i, 2) * SHIRT.length)]!, 0.85 + hash(i, 3) * 0.3),
    pants: shade(PANTS[Math.floor(hash(i, 4) * PANTS.length)]!, 0.9 + hash(i, 7) * 0.2),
    hair: grey ? HAIR[7]! : HAIR[weighted(hash(i, 8), HAIR_WEIGHTS)]!,
    hairStyle: style,
    height: 0.93 + (hash(i, 9) + hash(i, 10) + hash(i, 11)) / 3 * 0.14,
    width: 0.94 + hash(i, 12) * 0.14,
    seed: hash(i, 13),
  };
  return age === undefined ? a : { ...a, ...lookByAge(a, age) };
}

/**
 * How hair changes with age (docs/engine/population.md#looks-by-age).
 */
export const LOOKS = {
  /**
   * The age someone's hair starts to turn grey: about normal, [mean, standard deviation]. With
   * `greyOver`, some grey in 12% of people in their 30s, 50% in their 40s, 88% in their 50s and
   * nearly all from 60 (observed: 19.5, 53.6, 85 and 97%, Anaba et al.), and at least half grey in
   * 18% at 50 (6 to 23%, Panhard et al. 2012).
   */
  greyFrom: [45, 8] as [number, number],
  /** Years from starting to grey to as grey as they'll get. */
  greyOver: 25,
  /** The grey hair turns to, 0xRRGGBB. */
  grey: 0xb9b5ae,
  /**
   * Share bald on top by age (men and women together): [age, share], interpolated. Estimates
   * [E] from one anchor: 0.9% of men 25 to 36 clearly bald (Norwood VI to VII; Nyholt et al.), so
   * about 0.5% of everyone at 30. Most hair loss is thinning, which the bodies don't draw.
   */
  baldByAge: [[0, 0], [18, 0], [30, 0.005], [40, 0.015], [50, 0.03], [60, 0.05], [75, 0.08]] as Array<[number, number]>,
  /** Share of adults from 18 to 65 with a shaved head: a choice, not age [E]. */
  shaved: 0.02,
};

/**
 * Hair that goes with an age: greying from a personal age onwards (the natural colour mixed
 * towards grey), a share bald that grows with age, and a few shaved heads (none among children). Keyed on the look's
 * own `seed`, so the same look at the same age always gives the same hair.
 */
export function lookByAge(a: Pick<Appearance, 'seed'>, age: number): Pick<Appearance, 'hair' | 'hairStyle'> {
  const k = Math.floor(a.seed * 4294967296);
  const natural = HAIR[weighted(hash(k, 41), HAIR_WEIGHTS.slice(0, 7))]!;
  const bald = hash(k, 45) < lerp(LOOKS.baldByAge, age) || (age >= 18 && age <= 65 && hash(k, 47) < LOOKS.shaved);
  return {
    hair: mixRgb(natural, LOOKS.grey, greyness(a, age)),
    hairStyle: bald ? 0 : 1 + weighted(hash(k, 46), [47, 30, 15]),
  };
}

/** How grey someone's hair is at an age, 0 (none) to 1 (as grey as it gets), by their look's `seed`. */
export function greyness(a: Pick<Appearance, 'seed'>, age: number): number {
  const k = Math.floor(a.seed * 4294967296);
  const z = (hash(k, 42) + hash(k, 43) + hash(k, 44) - 1.5) * 2;
  const from = LOOKS.greyFrom[0] + z * LOOKS.greyFrom[1];
  return Math.max(0, Math.min(1, (age - from) / LOOKS.greyOver));
}

function lerp(table: Array<[number, number]>, x: number): number {
  if (x <= table[0]![0]) return table[0]![1];
  for (let k = 1; k < table.length; k++) {
    const [x1, y1] = table[k]!;
    const [x0, y0] = table[k - 1]!;
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return table[table.length - 1]![1];
}

/** Mixes two colours: `t` 0 gives `a`, 1 gives `b`. */
function mixRgb(a: number, b: number, t: number): number {
  const ch = (s: number) => Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** Floats per appearance when packed for the renderer. */
export const APPEARANCE_FLOATS = 12;

/** What they wear beyond shirt and trousers, as bits (the renderer's): see `packAppearance`. */
export function clothingBits(a: Appearance): number {
  return (a.jacket !== undefined ? 1 : 0) + (a.jacket !== undefined && a.jacketOpen ? 2 : 0) + (a.longSleeves ? 4 : 0) + (a.bareLegs ? 8 : 0);
}

/**
 * Packs an appearance as [skin, shirt, pants, hair, height, width, hairStyle, seed, gait, jacket,
 * shoes, clothing bits]: `gait` is their way of walking, packed (src/social/gait.ts
 * packGaitTraits; 0: an average walker); the bits are 1 a jacket, 2 worn open, 4 long sleeves,
 * 8 bare legs.
 */
export function packAppearance(a: Appearance, out: Float32Array, offset: number, gait = 0): void {
  out[offset] = a.skin;
  out[offset + 1] = a.shirt;
  out[offset + 2] = a.pants;
  out[offset + 3] = a.hair;
  out[offset + 4] = a.height;
  out[offset + 5] = a.width;
  out[offset + 6] = a.hairStyle;
  out[offset + 7] = a.seed;
  out[offset + 8] = gait;
  out[offset + 9] = a.jacket ?? 0;
  out[offset + 10] = a.shoes ?? SHOES;
  out[offset + 11] = clothingBits(a);
}

/** Parses '#rrggbb' to 0xRRGGBB. */
export const rgb = (hexColour: string): number => Number.parseInt(hexColour.slice(1), 16);

/** Scales a colour's brightness (exported for scenarios that vary a base colour). */
export function shadeColour(colour: number, factor: number): number {
  return shade(colour, factor);
}
