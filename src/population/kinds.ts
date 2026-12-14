/**
 * Kinds of people: who someone is, as data. A kind gives an age range, the clothes they wear
 * (colours, and a WEAR id), what they carry, ranges for their personality, and their walking pace.
 *
 * - `dressAs(rec, kind)` gives a record the kind's looks: clothes in its colours, and hair that
 *   goes with the record's age. Looks are drawn only by the renderer, so dressing people never
 *   changes what happens in the simulation.
 * - `applyKind(rec, kind)` does that and fills in the rest the record leaves out: an age, what
 *   they wear and carry, the kind's personality ranges, and its pace. These change behaviour.
 *
 * Everything is drawn from the record's id (a hash), never from a scenario's generator, so
 * applying a kind never moves anyone else's draws, and the same record comes out the same.
 */
import { lookByAge, shadeColour } from './appearance';
import { personalityOf, type NpcRecord, type Personality } from './records';

export interface KindDef {
  /** What the kind is, for the inspector. */
  note: string;
  /** Age range in years, for records without an age: drawn evenly. */
  age?: [number, number];
  /** Shirt (top) colours, 0xRRGGBB: one is picked and its shade varied a little. Else the general palette. */
  shirts?: number[];
  /** Trouser (bottom) colours, the same way. */
  trousers?: number[];
  /** Jackets: the share who wear one, its colours, and the share of those who wear it open. */
  jackets?: { share: number; colours: number[]; open?: number };
  /** The share in long sleeves (a jacket always has them). */
  longSleeves?: number;
  /** The share with bare legs below the knee: shorts or a skirt. */
  bareLegs?: number;
  /** Shoe colours. */
  shoes?: number[];
  /** WEAR ids by weight (`own`: their own clothes). Only for records that don't say. */
  wear?: Record<string, number>;
  /** CARRY ids by weight (`none`: empty hands). Only for records that don't say. */
  carry?: Record<string, number>;
  /**
   * Personality ranges, per trait: the trait is drawn from the id as usual (most people
   * middling) and then placed in the range. Traits the record sets are kept.
   */
  personality?: Partial<Record<keyof Personality, [number, number]>>;
  /** Walking pace, m/s: [mean, standard deviation], kept within 0.7 and 2.0. Replaces the record's speed. */
  pace?: [number, number];
}

const hex = (s: string) => Number.parseInt(s.slice(1), 16);
const cols = (...s: string[]) => s.map(hex);

// Shoes: black, dark brown, tan, white trainers, grey trainers, navy.
const SHOE = { black: 0x171413, brown: 0x3b2618, tan: 0x8a5a33, white: 0xe4e2dc, grey: 0x7f8389, navy: 0x1f2a44 };

/**
 * The kinds every map can use. Colours and shares are estimates [E] for a mild, dry morning:
 * change them with `defineKind` (a cold or a hot day changes jackets, sleeves and bare legs most),
 * or add a map's own.
 */
export const KINDS: Record<string, KindDef> = {
  'office worker': {
    note: 'works in an office',
    age: [21, 65],
    shirts: cols('#f2f0ea', '#cfdcec', '#a9c1dd', '#e6d3d6', '#d9d9d4', '#1f2a44', '#3a3f47', '#2b3550', '#5f6d7d'),
    trousers: cols('#1e2536', '#2a2d33', '#141518', '#4a4d54', '#3b4a63', '#6b6f75'),
    jackets: { share: 0.55, colours: cols('#1f2a44', '#2a2d33', '#141518', '#5a5e66', '#a08462', '#3b4a63', '#4a3c2e'), open: 0.5 },
    longSleeves: 0.6,
    bareLegs: 0.08,
    shoes: [SHOE.black, SHOE.black, SHOE.brown, SHOE.tan, SHOE.white, SHOE.navy],
    wear: { own: 7, smart: 3 },
    carry: { none: 5, bag: 5 },
  },
  'manual worker': {
    note: 'works with their hands: building, deliveries to the shops, the streets',
    age: [18, 65],
    shirts: cols('#2c3440', '#4b5320', '#5a5f66', '#1f2a44', '#c4561f', '#6e6a5e'),
    trousers: cols('#2a2c30', '#3c3f2a', '#1f2a44', '#4a4038'),
    jackets: { share: 0.4, colours: cols('#141518', '#3c3f2a', '#1f2a44', '#5a5f66', '#c4561f'), open: 0.3 },
    longSleeves: 0.4,
    bareLegs: 0.06,
    shoes: [SHOE.black, SHOE.brown, SHOE.tan, SHOE.tan, SHOE.grey],
    wear: { own: 6, hiVis: 4 },
    carry: { none: 6, bag: 4 },
  },
  courier: {
    note: 'delivers parcels on foot, in a hurry',
    age: [18, 50],
    shirts: cols('#1b1c20', '#2f5d3a', '#8c1d24', '#244f8f', '#3a3f47'),
    trousers: cols('#1b1c20', '#2a2d33', '#45474d'),
    jackets: { share: 0.3, colours: cols('#141518', '#2a2d33', '#1f2a44'), open: 0.2 },
    longSleeves: 0.4,
    bareLegs: 0.25,
    shoes: [SHOE.black, SHOE.white, SHOE.grey],
    wear: { own: 5, hiVis: 5 },
    carry: { box: 6, bag: 4 },
    personality: { patience: [0, 0.5] },
    pace: [1.65, 0.12],
  },
  'shop worker': {
    note: 'works in a shop or café',
    age: [17, 60],
    shirts: cols('#121316', '#1f2a44', '#e9e6df', '#3a3f47', '#2f5d3a', '#7a6b8f'),
    trousers: cols('#141518', '#1e2536', '#2a2d33'),
    jackets: { share: 0.35, colours: cols('#141518', '#1f2a44', '#5a5e66', '#3c3f2a', '#6b4a3a'), open: 0.5 },
    longSleeves: 0.4,
    bareLegs: 0.12,
    shoes: [SHOE.black, SHOE.black, SHOE.white, SHOE.grey],
    carry: { none: 5, bag: 5 },
  },
  retired: {
    note: 'retired',
    age: [66, 90],
    shirts: cols('#cbb99a', '#8a7a62', '#5a2133', '#1f2a44', '#6e6a5e', '#a3b18a', '#d8cfc0', '#7d8a99', '#4a3c2e'),
    trousers: cols('#9a8461', '#5a4632', '#20283a', '#6b6f75', '#3d3a36', '#7d7466'),
    jackets: { share: 0.65, colours: cols('#a08462', '#1f2a44', '#5a4632', '#6b6f75', '#3c4a34', '#7a2a2a', '#c9bda6'), open: 0.3 },
    longSleeves: 0.8,
    bareLegs: 0.06,
    shoes: [SHOE.brown, SHOE.black, SHOE.tan, SHOE.grey, SHOE.white],
    carry: { none: 5, bag: 5 },
    pace: [1.15, 0.15],
  },
  child: {
    note: 'a child',
    age: [5, 17],
    shirts: cols('#c8262d', '#2a5db0', '#e7b416', '#2f8f4e', '#7a3fa0', '#e06a1f', '#1f2a44', '#e9e6df', '#d9447b'),
    trousers: cols('#2b3a55', '#3d5679', '#1b1c20', '#45474d', '#20283a'),
    jackets: { share: 0.45, colours: cols('#1f2a44', '#141518', '#b3262c', '#2a5db0', '#2f6b45', '#7a3fa0', '#e7b416'), open: 0.4 },
    longSleeves: 0.5,
    bareLegs: 0.25,
    shoes: [SHOE.black, SHOE.black, SHOE.white, SHOE.navy, SHOE.grey],
    carry: { bag: 7, none: 3 },
    pace: [1.25, 0.15],
  },
  undergraduate: {
    note: 'at college or university',
    age: [18, 25],
    shirts: cols('#121316', '#3a3f47', '#e9e6df', '#6d9dc5', '#8c1d24', '#2f5d3a', '#c79a2b', '#d96c2e', '#7a6b8f'),
    trousers: cols('#2b3a55', '#3d5679', '#1b1c20', '#9a8461', '#45474d'),
    jackets: { share: 0.4, colours: cols('#4a6a8f', '#141518', '#3c3f2a', '#5a5e66', '#6b4a3a', '#8c1d24'), open: 0.6 },
    longSleeves: 0.5,
    bareLegs: 0.12,
    shoes: [SHOE.white, SHOE.white, SHOE.black, SHOE.grey, SHOE.tan],
    carry: { bag: 7, none: 3 },
  },
  tourist: {
    note: 'visiting: not in a hurry, looking about',
    age: [20, 72],
    shirts: cols('#e9e6df', '#6d9dc5', '#d96c2e', '#c79a2b', '#e0c9c9', '#a3b18a', '#3f6f78', '#c8262d'),
    trousers: cols('#9a8461', '#3d5679', '#cbb99a', '#45474d', '#2b3a55'),
    jackets: { share: 0.3, colours: cols('#c9bda6', '#b3262c', '#2a5db0', '#2f6b45', '#141518', '#e06a1f'), open: 0.5 },
    longSleeves: 0.3,
    bareLegs: 0.35,
    shoes: [SHOE.white, SHOE.grey, SHOE.tan, SHOE.brown, SHOE.black],
    carry: { bag: 8, none: 2 },
    personality: { curiosity: [0.5, 1], patience: [0.4, 1] },
    pace: [1.15, 0.15],
  },
};

/** Adds or changes a kind of person. */
export function defineKind(id: string, def: Partial<KindDef>): KindDef {
  const d: KindDef = { ...KINDS[id], ...def, note: def.note ?? KINDS[id]?.note ?? id };
  KINDS[id] = d;
  return d;
}

/** The kind, or an error naming the known ones. */
export function kindOf(id: string): KindDef {
  const k = KINDS[id];
  if (!k) throw new Error(`Unknown kind of person '${id}' (known: ${Object.keys(KINDS).join(', ')})`);
  return k;
}

/**
 * Dresses a record as a kind: shirt, trousers, a jacket (or not, worn open or closed), sleeves,
 * bare legs and shoes from the kind's colours and shares, and hair that goes with the record's
 * age (grey and baldness by age; see `lookByAge`). Sets `rec.kind`. Looks only: nothing the
 * simulation reads changes.
 */
export function dressAs(rec: NpcRecord, kind: string): NpcRecord {
  const k = kindOf(kind);
  rec.kind = kind;
  const a = rec.appearance;
  if (k.shirts?.length) a.shirt = pick(k.shirts, rec.id, 21, 0.88, 0.24);
  if (k.trousers?.length) a.pants = pick(k.trousers, rec.id, 23, 0.9, 0.2);
  if (k.jackets) {
    if (h(rec.id, 25) < k.jackets.share && k.jackets.colours.length) {
      a.jacket = pick(k.jackets.colours, rec.id, 26, 0.85, 0.3);
      a.jacketOpen = h(rec.id, 28) < (k.jackets.open ?? 0);
    } else {
      delete a.jacket;
      delete a.jacketOpen;
    }
  }
  if (k.longSleeves !== undefined) a.longSleeves = h(rec.id, 29) < k.longSleeves;
  if (k.bareLegs !== undefined) a.bareLegs = h(rec.id, 30) < k.bareLegs;
  if (k.shoes?.length) a.shoes = pick(k.shoes, rec.id, 41, 0.85, 0.3);
  if (rec.age !== undefined) Object.assign(a, lookByAge(a, rec.age));
  return rec;
}

/**
 * Makes a record a kind of person: dressed as one (`dressAs`), with what it leaves out filled in:
 * an age in the kind's range, what they wear and carry, personality traits in the kind's ranges,
 * and the kind's pace (which replaces `speed`). These change how they behave.
 */
export function applyKind(rec: NpcRecord, kind: string): NpcRecord {
  const k = kindOf(kind);
  if (rec.age === undefined && k.age) rec.age = k.age[0] + h(rec.id, 31) * (k.age[1] - k.age[0]);
  dressAs(rec, kind);
  if (rec.wear === undefined && k.wear) {
    const w = weighted(k.wear, h(rec.id, 33));
    if (w !== 'own') rec.wear = w;
  }
  if (rec.carry === undefined && k.carry) {
    const c = weighted(k.carry, h(rec.id, 35));
    if (c !== 'none') rec.carry = c;
  }
  if (k.personality) {
    const drawn = personalityOf({ id: rec.id });
    const own = rec.personality ?? {};
    const out: Partial<Personality> = { ...own };
    for (const [t, [lo, hi]] of Object.entries(k.personality) as Array<[keyof Personality, [number, number]]>) {
      if (own[t] === undefined) out[t] = lo + (hi - lo) * drawn[t];
    }
    rec.personality = out;
  }
  if (k.pace) {
    // About normal: the sum of three draws, centred and scaled to the standard deviation.
    const z = (h(rec.id, 37) + h(rec.id, 38) + h(rec.id, 39) - 1.5) * 2;
    rec.speed = Math.max(0.7, Math.min(2.0, k.pace[0] + z * k.pace[1]));
  }
  return rec;
}

/** One of the colours, by the id, with its brightness varied by `lo` to `lo + span`. */
function pick(colours: number[], id: number, salt: number, lo: number, span: number): number {
  const c = colours[Math.floor(h(id, salt) * colours.length)]!;
  return shadeColour(c, lo + h(id, salt + 1) * span);
}

function weighted(weights: Record<string, number>, r: number): string {
  const entries = Object.entries(weights);
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let acc = 0;
  for (const [id, w] of entries) {
    acc += w / total;
    if (r < acc) return id;
  }
  return entries[entries.length - 1]![0];
}

/** A stable hash of an id and a salt, 0..1. */
function h(id: number, salt: number): number {
  let x = Math.imul(id ^ 0x5bd1e995, 0x9e3779b1) ^ Math.imul(salt + 0x27d4eb2f, 0x85ebca77);
  x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d);
  x = Math.imul(x ^ (x >>> 12), 0x297a2d39);
  return ((x ^ (x >>> 15)) >>> 0) / 4294967296;
}
