/**
 * NPC records: the persistent identity of each NPC. A record exists whether or not the NPC is
 * currently a physical body in the world, and the body is rebuilt from it the same way every
 * time (same appearance, same walking speed, same schedule).
 */
import type { Appearance } from './appearance';
import type { PlanDef } from './plans';
import type { ScheduleDef } from './schedule';

export interface NpcRecord {
  /** Stable id. The renderer looks up appearance by it. */
  id: number;
  name: string;
  /** Free-form role or group, e.g. "visitor", "staff". */
  role: string;
  /** The kind of person they are, if any (a KINDS id: src/population/kinds.ts). */
  kind?: string;
  appearance: Appearance;
  /** Preferred walking speed, m/s. */
  speed: number;
  /** Seconds (game time) an NPC waits before leaving for its next schedule block: [min, max]. */
  departure: [number, number];
  /** What the NPC does through the day, or null for ambient wandering. */
  schedule: ScheduleDef | null;
  /** The plan today's schedule was compiled from, if any (see src/population/plans.ts). */
  plan?: PlanDef;
  /** Where the NPC is at the start, if it has no schedule (place id). */
  home?: string;
  /**
   * Friend group, if any: people in the same group leave together, walk together, wait
   * together and stand together where they hang about (see docs/engine/population.md).
   */
  group?: number;
  /**
   * Temperament, each 0..1 (see docs/engine/reactions.md). Missing traits are drawn from the id,
   * so everyone has one, the same every run.
   */
  personality?: Partial<Personality>;
  /**
   * How readily others do what this person tells them, 0..1 (0: not at all; 1: at once).
   * People with authority also step in when they see a crowd held up.
   */
  authority?: number;
  /** Age in years (texting slows older people more). Drawn from the id (18 to 75) if missing. */
  age?: number;
  /**
   * Circles this person moves in (a workplace, a building, a club): everyone sharing one is an
   * acquaintance, nodded to or greeted in passing (see docs/engine/encounters.md).
   */
  circles?: string[];
  /**
   * Routines (the same train every morning, the same café): people sharing one recognise each
   * other without ever having spoken, familiar strangers (Milgram 1972).
   */
  routines?: string[];
  /**
   * Someone who approaches passers-by (handing out leaflets, collecting for a cause): they turn
   * to people coming their way and make their pitch; `lines` are what they say, `stop` the share
   * of passers-by who stop (default 0.05).
   */
  approach?: { lines?: string[]; stop?: number };
  /**
   * What they wear and carry (src/social/signals.ts: a WEAR and a CARRY id): a uniform, hi-vis,
   * a box. People read them (docs/engine/agitation.md). Default their own clothes, empty hands.
   */
  wear?: string;
  carry?: string;
  /**
   * Their own way of walking, where it's not what their age, build and id would give
   * (src/social/gait.ts GaitTraits): a limp, a stoop, low spirits, irritable, how they stand.
   */
  gait?: Partial<import('../social/gait').GaitTraits>;
}

/** Temperament traits, each 0..1, 0.5 typical. */
export interface Personality {
  /** Patience: how long being held up takes to annoy. */
  patience: number;
  /** Boldness: squeezing past, speaking up, telling people to move. */
  boldness: number;
  /** Politeness: asking before pushing, and moving when asked. */
  politeness: number;
  /** Curiosity: looking at what's going on. */
  curiosity: number;
  /** Conformity: doing what the people around are doing. */
  conformity: number;
  /**
   * Temperament: how hot-headed (1) or even-tempered (0). Being annoyed turns into a
   * confrontation, a push or a fight more readily (docs/engine/agitation.md).
   */
  temperament: number;
}

const TRAITS: (keyof Personality)[] = ['patience', 'boldness', 'politeness', 'curiosity', 'conformity', 'temperament'];

/**
 * A record's personality: its own traits, the rest drawn from its id (the mean of two uniform
 * draws, so most people are middling and few are extreme).
 */
export function personalityOf(rec: Pick<NpcRecord, 'id' | 'personality'>): Personality {
  const out = {} as Personality;
  TRAITS.forEach((t, k) => {
    out[t] = rec.personality?.[t] ?? (traitHash(rec.id, k * 2) + traitHash(rec.id, k * 2 + 1)) / 2;
  });
  return out;
}

function traitHash(a: number, b: number): number {
  let h = Math.imul(a ^ 0x2545f491, 0x9e3779b1) ^ Math.imul(b + 0x6a09e667, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}
