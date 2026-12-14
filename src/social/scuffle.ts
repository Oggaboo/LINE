/**
 * A scuffle between two people: words, squaring up, a shove, grappling and blows, or one of
 * them backing off. Glasl's later stages (threats, attempts to harm) as a state machine whose
 * transitions each fighter chooses, beat by beat, by softmax:
 *
 * - **Aggression** comes from personality (bold, impatient, impolite) and how much they dislike
 *   each other.
 * - **The crowd eggs them on**: escalating scores higher the bigger and louder the audience ("most
 *   students will not swing without spectators"), and backing off costs face in front of it.
 * - **Being pulled back** (a friend stepping in) makes backing off likelier, and the other less
 *   likely to go after them.
 * - **It wears off**: after a while of fighting, people tire; backing off gets likelier.
 *
 * The model moves nobody: an event script plays the moves (who staggers where, gestures, shouts)
 * and tells it about the crowd, the noise and anyone pulling a fighter back.
 */
import type { Rng } from '../core/rng';
import type { Personality } from '../population/records';

export const SCUFFLE_MOVES = ['shout', 'squareUp', 'shove', 'grapple', 'punch', 'backOff', 'pursue'] as const;
export type ScuffleMove = (typeof SCUFFLE_MOVES)[number];
export type ScuffleStage = 'words' | 'shoving' | 'fighting' | 'over';

export const SCUFFLE_PARAMS = {
  temperature: 0.15,
  /** People watching at which the crowd's pull is half its most. */
  crowdHalf: 8,
  /** Beats of fighting after which tiredness is half its most. */
  tireHalf: 8,
};

export interface ScuffleBeat {
  /** Who moves (0 or 1) and what they do. */
  actor: 0 | 1;
  move: ScuffleMove;
  stage: ScuffleStage;
  intensity: number;
}

export class Scuffle {
  stage: ScuffleStage = 'words';
  /** 0..1: words about 0.35, shoving 0.65, fighting 0.9. */
  intensity = 0.3;
  beats = 0;
  /** Who threw the first shove (0 or 1), or -1. */
  starter = -1;
  /** Who backed off, or -1. */
  backedOff = -1;
  /** People watching, and the crowd's noise (0..1): set by the script. */
  watching = 0;
  noise = 0;
  /** Being held back (by a friend, a teacher): set by the script, 0..1 each. */
  readonly held: [number, number] = [0, 0];
  /**
   * It has to come to blows (an event that must happen): nobody backs off before the first
   * shove. Set by the script.
   */
  mustEscalate = false;
  readonly history: ScuffleBeat[] = [];
  private fightBeats = 0;
  private backOffs = 0;
  private turn: 0 | 1;

  constructor(
    readonly a: Personality,
    readonly b: Personality,
    /** How much they dislike each other (0..1). */
    readonly hostility: number,
    private readonly rng: Rng,
  ) {
    this.turn = this.aggression(0) >= this.aggression(1) ? 0 : 1;
  }

  aggression(k: 0 | 1): number {
    const p = k === 0 ? this.a : this.b;
    return Math.min(1, 0.4 * p.boldness + 0.25 * (1 - p.patience) + 0.15 * (1 - p.politeness) + 0.35 * this.hostility);
  }

  /** The next beat: who does what. */
  next(): ScuffleBeat {
    const k = this.turn;
    // Mostly turn about; the more aggressive sometimes goes again.
    this.turn = this.rng.next() < 0.75 ? ((1 - k) as 0 | 1) : k;
    const ag = this.aggression(k);
    const crowd = this.watching / (this.watching + SCUFFLE_PARAMS.crowdHalf);
    const egg = 0.5 * crowd + 0.3 * this.noise;
    const tired = this.fightBeats / (this.fightBeats + SCUFFLE_PARAMS.tireHalf);
    const held = this.held[k];
    const s: Partial<Record<ScuffleMove, number>> = {};
    if (this.backedOff >= 0) {
      // The other one has backed off: let it go, or go after them.
      if (k !== this.backedOff) {
        s.pursue = -0.3 + 0.7 * ag + 0.4 * egg - 0.6 * this.held[k] - 0.3 * tired;
        s.shout = 0.3 + 0.2 * ag;
        s.backOff = 0.2 + 0.4 * tired + 0.4 * (1 - ag);
      } else {
        s.backOff = 0.6 + 0.3 * held;
        s.shout = 0.2 + 0.3 * ag;
      }
    } else if (this.stage === 'words') {
      s.shout = 0.4 + 0.2 * ag;
      s.squareUp = 0.2 + 0.4 * ag + 0.2 * egg;
      s.shove = -0.45 + 0.8 * ag + 0.6 * egg + 0.06 * this.beats - 0.5 * held;
      if (!this.mustEscalate) s.backOff = 0.05 + 0.35 * (1 - ag) - 0.5 * crowd + 0.6 * held;
    } else if (this.stage === 'shoving') {
      s.shove = 0.3 + 0.4 * ag + 0.2 * egg - 0.4 * held;
      s.grapple = -0.35 + 0.6 * ag + 0.6 * egg - 0.5 * held;
      s.punch = -0.55 + 0.7 * ag + 0.5 * egg - 0.6 * held;
      s.shout = 0.15 + 0.2 * ag;
      s.backOff = -0.05 + 0.45 * (1 - ag) - 0.4 * crowd + 0.7 * held;
    } else {
      s.grapple = 0.25 + 0.35 * ag + 0.2 * egg - 0.5 * held - 0.3 * tired;
      s.punch = 0.1 + 0.4 * ag + 0.3 * egg - 0.6 * held - 0.3 * tired;
      s.shove = 0.1 + 0.2 * ag;
      s.backOff = -0.2 + 0.4 * (1 - ag) + 0.7 * tired - 0.3 * crowd + 0.8 * held;
    }
    const move = draw(s, this.rng);
    this.apply(k, move);
    const beat: ScuffleBeat = { actor: k, move, stage: this.stage, intensity: this.intensity };
    this.history.push(beat);
    this.beats++;
    return beat;
  }

  /** It's been stopped (pulled apart, someone with authority): over. */
  separate(): void {
    this.stage = 'over';
    this.intensity = 0.15;
  }

  private apply(k: 0 | 1, m: ScuffleMove): void {
    switch (m) {
      case 'shove':
        if (this.starter < 0) this.starter = k;
        if (this.stage === 'words') this.stage = 'shoving';
        this.intensity = Math.max(this.intensity, 0.65);
        break;
      case 'grapple':
      case 'punch':
        if (this.starter < 0) this.starter = k;
        this.stage = 'fighting';
        this.intensity = Math.min(1, Math.max(this.intensity, 0.85) + 0.03);
        this.fightBeats++;
        break;
      case 'squareUp':
        this.intensity = Math.max(this.intensity, 0.4);
        break;
      case 'backOff':
        if (this.backedOff < 0) {
          this.backedOff = k;
          this.backOffs = 1;
        } else if (this.backedOff !== k) this.stage = 'over'; // both have had enough
        else if (++this.backOffs >= 2) this.stage = 'over'; // walked away, and nobody went after them
        this.intensity = Math.max(0.2, this.intensity - 0.25);
        break;
      case 'pursue':
        this.backedOff = -1;
        this.backOffs = 0;
        this.intensity = Math.max(this.intensity, 0.7);
        break;
      case 'shout':
        this.intensity = Math.max(0.3, this.intensity - 0.02);
        break;
    }
  }
}

function draw<M extends string>(scores: Partial<Record<M, number>>, rng: Rng): M {
  const T = SCUFFLE_PARAMS.temperature;
  const keys = (Object.keys(scores) as M[]).filter((k) => scores[k] !== undefined);
  let max = -Infinity;
  for (const k of keys) max = Math.max(max, scores[k]!);
  const ws = keys.map((k) => Math.exp((scores[k]! - max) / T));
  let u = rng.next() * ws.reduce((a, b) => a + b, 0);
  for (let i = 0; i < keys.length; i++) {
    u -= ws[i]!;
    if (u <= 0) return keys[i]!;
  }
  return keys[keys.length - 1]!;
}
