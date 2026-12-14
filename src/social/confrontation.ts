/**
 * A confrontation between someone with authority and someone they've told to do something (put a
 * phone away, move on, stop running), in front of whoever is watching.
 *
 * Each round the person with authority makes a move and the other person answers. Moves follow
 * the de-escalation guidance staff are given (calm and low first; a private word; a way out
 * that saves face; sending the audience back to what they were doing) before the escalation
 * steps (a warning, a sanction, sending them out, calling someone more senior), and which they
 * reach for depends on their patience and politeness and how heated it has got. The answer
 * depends on the other person's defiance and on their **need to save face, which grows with the
 * size of the audience**: in private most people back down; in front of a crowd fewer do.
 *
 * Both choices are scored and drawn by softmax, like the reaction system (reactions.ts), from
 * the confrontation's own random stream; the last scores are kept for the inspector. The model
 * moves nobody: an event script plays its moves out (who walks where, who says what).
 */
import type { Rng } from '../core/rng';
import type { Personality } from '../population/records';

export const AUTHORITY_MOVES = ['instruct', 'repeat', 'calm', 'wayOut', 'privateWord', 'audienceAway', 'warn', 'sanction', 'sendOut', 'callSenior'] as const;
export type AuthorityMove = (typeof AUTHORITY_MOVES)[number];

export const SUBJECT_MOVES = ['comply', 'grudging', 'stall', 'answerBack', 'refuse', 'stormOff', 'go'] as const;
export type SubjectMove = (typeof SUBJECT_MOVES)[number];

/** How it ended. */
export type ConfrontationOutcome =
  /** Did as they were told, in front of everyone (perhaps given a way out that saved face). */
  | 'complied'
  /** Calmed down: taken aside for a private word, it was settled without a scene. */
  | 'deescalated'
  /** Sent out, and went. */
  | 'sentOut'
  /** Walked off without being told to go. */
  | 'stormedOff'
  /** Someone more senior was called and took them away. */
  | 'senior';

export const CONFRONTATION_PARAMS = {
  /** Softmax temperature (lower: more predictable). */
  temperature: 0.12,
  /** Audience size at which the need to save face is half its most (people watching). */
  audienceHalf: 6,
  /** Heat added by answering back (doubled in public), a warning, a sanction, sending out. */
  heatAnswerBack: 0.14,
  heatEscalate: 0.08,
  /** Heat taken away by a calm word, a way out, a private word, sending the audience away. */
  heatCalm: 0.1,
  /** Rounds before the person with authority runs out of moves short of sending them out. */
  maxRounds: 7,
};

/** One side's choice, for the inspector. */
export interface ConfrontationChoice<M extends string> {
  options: Array<{ move: M; score: number; p: number }>;
  chosen: M;
}

export interface ConfrontationSide extends Personality {
  /** Authority (0..1); see NpcRecord.authority. */
  authority: number;
}

export class Confrontation {
  /** 0 calm .. 1 shouting. */
  heat = 0;
  round = 0;
  refusals = 0;
  /** Out of earshot of the audience (a private word). */
  private = false;
  warned = false;
  sanctioned = false;
  /** A way out was offered this round (face-saving: complying costs less face). */
  wayOut = false;
  /** The audience was told to carry on (attention down for a while). */
  audienceAway = false;
  /** People watching (set by the script each round). */
  audience = 0;
  outcome: ConfrontationOutcome | null = null;
  lastAuthority: ConfrontationChoice<AuthorityMove> | null = null;
  lastSubject: ConfrontationChoice<SubjectMove> | null = null;
  readonly history: Array<{ round: number; authority: AuthorityMove; subject: SubjectMove; heat: number; audience: number }> = [];
  private lastMove: AuthorityMove | null = null;

  constructor(
    readonly authority: ConfrontationSide,
    readonly subject: ConfrontationSide,
    private readonly rng: Rng,
    /** Bad blood between them before this (0..1): more defiance. */
    readonly history0 = 0,
  ) {}

  /** How defiant the subject is by nature (0..1). */
  get defiance(): number {
    const s = this.subject;
    return clamp01(0.55 * (1 - s.conformity) + 0.35 * s.boldness - 0.25 * s.politeness + 0.2 + 0.3 * this.history0);
  }

  /** How much backing down in front of this audience costs them (0..1). */
  get faceNeed(): number {
    const n = this.private ? 0 : this.audience * (this.audienceAway ? 0.5 : 1);
    return (0.3 + 0.7 * this.subject.boldness) * (n / (n + CONFRONTATION_PARAMS.audienceHalf));
  }

  /** The next move by the person with authority. */
  nextAuthorityMove(): AuthorityMove {
    const a = this.authority;
    const P = CONFRONTATION_PARAMS;
    const s: Partial<Record<AuthorityMove, number>> = {};
    if (this.round === 0) {
      s.instruct = 1;
    } else {
      const r = this.refusals;
      const h = this.heat;
      // Patience is how long they keep to the calm moves.
      const worn = Math.max(0, r - 1 - 2.5 * a.patience);
      s.repeat = 0.35 + 0.3 * a.patience - 0.15 * r;
      s.calm = h > 0.25 ? 0.2 + 0.45 * a.politeness + 0.3 * h - 0.2 * worn : undefined;
      if (!this.wayOut && r >= 1) s.wayOut = 0.15 + 0.3 * a.patience + 0.15 * a.politeness - 0.15 * worn;
      if (!this.private && r >= 1) s.privateWord = 0.1 + 0.4 * a.politeness + 0.35 * this.faceNeed - 0.15 * worn;
      if (!this.private && !this.audienceAway && this.audience > 3) s.audienceAway = 0.2 + 0.3 * (this.audience / (this.audience + 8));
      if (!this.warned && r >= 1) s.warn = 0.15 + 0.35 * worn + 0.4 * h + 0.3 * (1 - a.patience);
      if (this.warned && !this.sanctioned) s.sanction = 0.05 + 0.35 * worn + 0.3 * h;
      if (this.warned || h > 0.6) s.sendOut = -0.1 + 0.45 * worn + 0.5 * h + 0.25 * a.boldness + (this.sanctioned ? 0.25 : 0);
      if (h > 0.75 || r >= 4) s.callSenior = -0.4 + 0.4 * h + 0.15 * r - 0.3 * a.authority;
      if (this.round >= P.maxRounds) {
        // Out of moves: send them out (or get someone).
        for (const k of Object.keys(s) as AuthorityMove[]) if (k !== 'sendOut' && k !== 'callSenior') delete s[k];
        s.sendOut = 1;
      }
      // Saying the same thing twice in a row is rare.
      if (this.lastMove && this.lastMove !== 'repeat' && s[this.lastMove] !== undefined) s[this.lastMove] = s[this.lastMove]! - 0.3;
    }
    const choice = draw(s, this.rng);
    this.lastAuthority = choice;
    const m = choice.chosen;
    this.lastMove = m;
    // What the move does to the situation, before the answer.
    this.wayOut = m === 'wayOut';
    if (m === 'privateWord') this.private = true;
    if (m === 'audienceAway') this.audienceAway = true;
    if (m === 'warn') this.warned = true;
    if (m === 'sanction') this.sanctioned = true;
    if (m === 'calm' || m === 'wayOut' || m === 'privateWord' || m === 'audienceAway') this.heat = clamp01(this.heat - P.heatCalm);
    if (m === 'warn' || m === 'sanction' || m === 'sendOut') this.heat = clamp01(this.heat + P.heatEscalate * (this.private ? 0.5 : 1));
    return m;
  }

  /** The answer to `move`; settles the outcome when it ends things. */
  answer(move: AuthorityMove): SubjectMove {
    const P = CONFRONTATION_PARAMS;
    const d = this.defiance;
    const f = this.faceNeed;
    const h = this.heat;
    const a = this.authority.authority;
    const sub = this.subject;
    // How hard the move presses (complying gets more likely the harder it presses).
    const press: Record<AuthorityMove, number> = {
      instruct: 0.3,
      repeat: 0.35,
      calm: 0.35,
      wayOut: 0.5,
      privateWord: 0.45,
      audienceAway: 0.35,
      warn: 0.55,
      sanction: 0.65,
      sendOut: 0.6,
      callSenior: 0.8,
    };
    const p = press[move];
    const s: Partial<Record<SubjectMove, number>> = {};
    if (move === 'sendOut' || move === 'callSenior') {
      // Told to go: they go (slowly, saving face), or refuse, or walk off on their own terms.
      s.go = 0.5 + 0.4 * a + 0.3 * sub.conformity - 0.3 * d;
      s.refuse = -0.2 + 0.6 * d + 0.4 * f - 0.4 * a;
      if (h > 0.5) s.stormOff = -0.3 + 0.6 * h + 0.3 * d;
    } else {
      // Backing down costs face; a way out makes it cheaper.
      const face = f * (this.wayOut ? 0.5 : 1);
      s.comply = 0.25 + 1.1 * p + 0.35 * a - 0.9 * d - 1.0 * face + 0.15 * sub.politeness;
      s.grudging = 0.2 + 0.7 * p + 0.2 * a - 0.5 * d - 0.45 * face;
      s.stall = 0.25 + 0.25 * d - 0.35 * p + (this.round === 0 ? 0.2 : 0);
      s.answerBack = -0.15 + 0.7 * d + 0.8 * face + 0.4 * h - 0.35 * sub.politeness;
      if (this.refusals >= 1) s.refuse = -0.2 + 0.6 * d + 0.5 * face + 0.2 * h;
      if (h > 0.55 && !this.private) s.stormOff = -0.6 + 0.8 * h + 0.3 * d + 0.2 * face;
    }
    const choice = draw(s, this.rng);
    this.lastSubject = choice;
    const m = choice.chosen;
    if (m === 'answerBack') this.heat = clamp01(this.heat + P.heatAnswerBack * (this.private ? 1 : 2) * (0.5 + 0.5 * d));
    if (m === 'stall') this.heat = clamp01(this.heat + 0.03);
    if (m === 'refuse') this.heat = clamp01(this.heat + 0.1);
    if (m === 'answerBack' || m === 'refuse' || m === 'stall') this.refusals++;
    if (m === 'comply' || m === 'grudging') this.outcome = this.private ? 'deescalated' : 'complied';
    else if (m === 'go') this.outcome = move === 'callSenior' ? 'senior' : 'sentOut';
    else if (m === 'stormOff') this.outcome = 'stormedOff';
    else if (move === 'callSenior') this.outcome = 'senior'; // refusing someone senior doesn't last
    this.history.push({ round: this.round, authority: move, subject: m, heat: this.heat, audience: this.audience });
    this.round++;
    return m;
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Softmax over the options given (undefined ones left out). */
function draw<M extends string>(scores: Partial<Record<M, number>>, rng: Rng): ConfrontationChoice<M> {
  const T = CONFRONTATION_PARAMS.temperature;
  const keys = (Object.keys(scores) as M[]).filter((k) => scores[k] !== undefined);
  let max = -Infinity;
  for (const k of keys) max = Math.max(max, scores[k]!);
  const ws = keys.map((k) => Math.exp((scores[k]! - max) / T));
  const sum = ws.reduce((a, b) => a + b, 0);
  let u = rng.next() * sum;
  let chosen = keys[keys.length - 1]!;
  for (let i = 0; i < keys.length; i++) {
    u -= ws[i]!;
    if (u <= 0) {
      chosen = keys[i]!;
      break;
    }
  }
  return { options: keys.map((k, i) => ({ move: k, score: scores[k]!, p: ws[i]! / sum })), chosen };
}
