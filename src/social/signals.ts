/**
 * Signals: what someone gives off to the people around them, the player or anyone else. What's
 * in their hands (a coffee, a big box, a bat), what they're wearing (their own clothes, a suit,
 * hi-vis, a uniform), whether they're dirty, and how they're behaving (running, shouting,
 * filming, hanging about, staring). People read them: a uniform is looked at and listened to
 * differently (Bickman 1974), someone carrying a bat is given a wide berth, and a raised one is a
 * threat (docs/engine/agitation.md).
 *
 * The tables are data: a project adds its own things to carry or wear with `defineCarry` and
 * `defineWear`. Nothing here moves anyone; the systems that react read it.
 */

/** Something carried, and what it says. */
export interface CarryDef {
  /** How threatening it is held down (0..1), and held up, ready to use. */
  threat: number;
  raised: number;
  /** How much room it takes beyond the body (m): people pass wider. */
  bulk: number;
  /** People look at it (multiplies the chance a passer-by glances). */
  notice: number;
  /** What it takes to carry (src/social/gait.ts): 0 nothing, 1 one hand (that arm barely swings), 2 both arms. */
  hands: number;
  note: string;
}

/** Something worn, and what it says. */
export interface WearDef {
  /** The authority it lends (0..1): a uniform is less resented for looking or standing close, and listened to. */
  authority: number;
  /** How much people look at it (multiplies glances). */
  notice: number;
  /** How readily people make room for or put up with the wearer (-1..1; 0 neutral). */
  regard: number;
  note: string;
}

export const CARRY: Record<string, CarryDef> = {
  none: { threat: 0, raised: 0, bulk: 0, notice: 1, hands: 0, note: 'empty hands' },
  phone: { threat: 0, raised: 0, bulk: 0, notice: 1, hands: 1, note: 'a phone' },
  coffee: { threat: 0, raised: 0, bulk: 0, notice: 1, hands: 1, note: 'a coffee' },
  bag: { threat: 0, raised: 0, bulk: 0.1, notice: 1, hands: 1, note: 'a bag' },
  box: { threat: 0, raised: 0, bulk: 0.25, notice: 1.2, hands: 2, note: 'a big box, in both arms' },
  flowers: { threat: 0, raised: 0, bulk: 0.05, notice: 1.5, hands: 1, note: 'a bunch of flowers' },
  bat: { threat: 0.35, raised: 0.9, bulk: 0, notice: 2.2, hands: 1, note: 'a baseball bat' },
};

export const WEAR: Record<string, WearDef> = {
  own: { authority: 0, notice: 1, regard: 0, note: 'their own clothes' },
  smart: { authority: 0.05, notice: 1, regard: 0.1, note: 'a suit' },
  scruffy: { authority: 0, notice: 1.1, regard: -0.15, note: 'scruffy clothes' },
  hiVis: { authority: 0.3, notice: 0.6, regard: 0.2, note: 'a hi-vis vest (a worker: looked through, put up with)' },
  security: { authority: 0.6, notice: 1.3, regard: 0.3, note: 'a security uniform' },
  police: { authority: 0.9, notice: 1.8, regard: 0.4, note: 'a police uniform' },
};

/** Adds or changes something people can carry. */
export function defineCarry(id: string, def: Partial<CarryDef>): CarryDef {
  const d: CarryDef = { ...CARRY.none!, ...CARRY[id], ...def };
  if (!CARRY[id] && !def.note) d.note = id;
  CARRY[id] = d;
  return d;
}

/** Adds or changes something people can wear. */
export function defineWear(id: string, def: Partial<WearDef>): WearDef {
  const d: WearDef = { ...WEAR.own!, ...WEAR[id], ...def };
  if (!WEAR[id] && !def.note) d.note = id;
  WEAR[id] = d;
  return d;
}

/** What someone gives off now. */
export interface Signals {
  /** A CARRY id. */
  carry: string;
  /** Held up, ready to use (a bat swung back). */
  raised: boolean;
  /** A WEAR id. */
  wear: string;
  /** Mud, paint or worse, 0..1. */
  dirty: number;
  // How they're behaving (the simulation fills these in for the player as it watches them).
  running: boolean;
  /** Shouted in the last few seconds. */
  shouting: boolean;
  filming: boolean;
  /** Standing about in one spot for a while (s). */
  loitering: number;
}

export const NO_SIGNALS: Signals = { carry: 'none', raised: false, wear: 'own', dirty: 0, running: false, shouting: false, filming: false, loitering: 0 };

/** How threatening someone looks (0..1): what they hold, and how. */
export function threatOf(s: Signals): number {
  const c = CARRY[s.carry] ?? CARRY.none!;
  return s.raised ? Math.max(c.raised, c.threat) : c.threat;
}

/** The authority their clothes lend (0..1). */
export function authorityOf(s: Signals): number {
  return (WEAR[s.wear] ?? WEAR.own!).authority;
}

/** How much they draw the eye (multiplies glances): what they carry, wear and do. */
export function noticeOf(s: Signals): number {
  const c = CARRY[s.carry] ?? CARRY.none!;
  const w = WEAR[s.wear] ?? WEAR.own!;
  let k = c.notice * w.notice * (1 + 0.6 * s.dirty);
  if (s.raised) k *= 1.5;
  if (s.running) k *= 1.5;
  if (s.shouting) k *= 2;
  return k;
}

/** Extra room taken beyond the body (m). */
export function bulkOf(s: Signals): number {
  return (CARRY[s.carry] ?? CARRY.none!).bulk;
}

/** In words, for the inspector and the labels ('carrying a bat (raised) · hi-vis · running'). */
export function describeSignals(s: Signals): string {
  const parts: string[] = [];
  if (s.carry !== 'none') parts.push(`carrying ${(CARRY[s.carry] ?? { note: s.carry }).note}${s.raised ? ', raised' : ''}`);
  if (s.wear !== 'own') parts.push(`in ${(WEAR[s.wear] ?? { note: s.wear }).note.replace(/ \(.*\)$/, '')}`);
  if (s.dirty > 0.3) parts.push('dirty');
  if (s.running) parts.push('running');
  if (s.shouting) parts.push('shouting');
  if (s.filming) parts.push('filming');
  if (s.loitering > 60) parts.push(`standing about ${Math.round(s.loitering / 60)} min`);
  return parts.join(' · ');
}
