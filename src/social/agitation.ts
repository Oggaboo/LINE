/**
 * Agitation: annoyance at someone, building and escalating (docs/engine/agitation.md).
 *
 * Everyone keeps a level of annoyance (0..1) at whoever is bothering them most, the player or
 * anyone else. What raises it:
 *  - a look held too long (a stare: Ellsworth, Carlsmith and Henson 1972, people stared at leave
 *    sooner), more where people hardly look at each other (a lift) than where they do;
 *  - someone standing too close for the place (Felipe and Sommer 1966: people sat next to on an
 *    empty bench edge away and leave), unless it's crowded and closeness is expected;
 *  - being followed; being walked into; being shoved; being filmed; someone standing in their
 *    way (src/social/reactions.ts); a weapon in view (fear more than annoyance);
 *  - a friend squaring up to someone (they back them up).
 * It fades with time, faster once whoever it was has gone, and with an apology.
 *
 * As it passes each rung of a ladder they act: they look back, then say something or move away,
 * then confront (turn square, step in, raise their voice), then push, then fight. At any rung they
 * may leave, run or call for help instead. Which way they go is a choice between options scored
 * from their personality (boldness, patience, politeness, temperament), how they feel (fear,
 * anger), the place's norms (quieter voices, fewer words), whether friends are there to back
 * them, and who it is (a uniform is put up with; a weapon is feared). The ladder is data
 * (AGITATION_LADDER): options with expressions and behaviour steps, like a behaviour rule's.
 *
 * What they do is run as a behaviour reaction (src/social/behaviours.ts), so it holds them,
 * explains itself in the inspector and lets them go back to their day afterwards.
 *
 * Cheap: what the player does is checked only for people near the player, a few times a second;
 * between people, only bumps (from the crowd core) set it off; and only people who are annoyed
 * are looked at every tick.
 */
import type { Rng } from '../core/rng';
import type { EventWorld } from '../events/world';
import type { Personality } from '../population/records';
import { BEHAVIOUR_PLAYER, type Behaviours } from './behaviours';
import { compile, type Compiled } from './expr';
import { authorityOf, NO_SIGNALS, threatOf, WEAR, type Signals } from './signals';
import type { LineKind } from './speech';

/** The player, as whoever someone is annoyed at. */
export const AGITATION_PLAYER = BEHAVIOUR_PLAYER;
const NONE = -1;

export const CAUSES = ['stare', 'close', 'follow', 'bump', 'shove', 'film', 'block', 'threat', 'backing', 'shout'] as const;
export type Cause = (typeof CAUSES)[number];

export interface AgitationParams {
  /** People within this distance of the player (m) are watched for what the player does to them. */
  range: number;
  /** Ticks between those checks. */
  every: number;
  /** A stare: the player's gaze on their face, held past `notice` seconds (a glance is shorter). */
  stare: { range: number; cone: number; notice: number; rate: number };
  /** Too close: inside `factor` times the setting's personal space, both standing, for `after` s; `crowd` others within 1.2 m make it expected. */
  close: { factor: number; after: number; rate: number; crowd: number };
  /** Followed: someone behind them, `near` to `far` m, going their way for `after` s. */
  follow: { near: number; far: number; after: number; rate: number };
  /** Walked into, by the player or by someone else; `running` multiplies; at most one every `every` s each. */
  bump: { player: number; npc: number; running: number; every: number; sorry: number };
  /** Shoved. */
  shove: number;
  /** Filmed (per second, in front of the camera within `range` m). */
  film: { range: number; rate: number };
  /** Held up by them, and complaining. */
  block: number;
  /** A weapon in view (CARRY's threat): within `range` m; annoyance and fear per second, times the threat. */
  threat: { range: number; rate: number; fear: number };
  /** Shouting near them (within `range` m). */
  shout: { range: number; amount: number };
  /** Where each rung starts: look back, say something or move away, confront, push, fight. */
  rungs: [number, number, number, number, number];
  /** Fading: half-life (s) while whoever it was is about, and once they've gone (`gone` m, or out of sight). */
  halfLife: number;
  halfLifeGone: number;
  gone: number;
  /** Seconds after it last rose before it starts to fade. */
  calm: number;
  /** Seconds between acts (it builds visibly, a rung at a time). */
  gap: [number, number];
  /** How sharply the options' scores decide (softmax temperature). */
  softness: number;
  /** Friends within `range` m back up someone squaring up: their annoyance, as a share of the friend's. */
  backing: { range: number; share: number };
  /** An apology takes this much off (times 0.5 + politeness). */
  apology: number;
  /**
   * Someone who left it (moved away from where they sat or stood) keeps away, for up to
   * `seconds`, while whoever it was stays within `radius` m of that spot.
   */
  avoid: { radius: number; seconds: number };
  /**
   * Ages (years) for the ladder's `older`: 0 up to the first, 1 from the second (0 for anyone whose
   * record gives no age). The default ladder doesn't use it: there's no measured effect of age on
   * confronting a stranger to give it (docs/engine/agitation.md). For ladders that add one.
   */
  older: [number, number];
}

export const AGITATION_PARAMS: AgitationParams = {
  older: [40, 80],
  range: 16,
  every: 6,
  stare: { range: 12, cone: 0.09, notice: 1.2, rate: 0.018 },
  close: { factor: 1, after: 2, rate: 0.0032, crowd: 3 },
  follow: { near: 1.2, far: 6, after: 10, rate: 0.03 },
  bump: { player: 0.2, npc: 0.08, running: 1.6, every: 2, sorry: 0.6 },
  shove: 0.55,
  film: { range: 7, rate: 0.035 },
  block: 0.2,
  threat: { range: 12, rate: 0.4, fear: 0.5 },
  shout: { range: 6, amount: 0.12 },
  rungs: [0.15, 0.35, 0.6, 0.82, 0.95],
  halfLife: 25,
  halfLifeGone: 6,
  gone: 15,
  calm: 2,
  gap: [3, 6],
  softness: 0.25,
  backing: { range: 9, share: 0.7 },
  apology: 0.45,
  avoid: { radius: 4, seconds: 300 },
};

/** One answer at one rung of the ladder. */
export interface LadderOption {
  id: string;
  /** The rung: 1 look back, 2 say something or move away, 3 confront, 4 push, 5 fight. */
  rung: number;
  /** Only when this is true (an expression). */
  if?: string;
  /** How strongly they lean to it (an expression); the options at a rung are chosen between by these. */
  weight: string;
  /**
   * Behaviour steps (src/social/behaviours.ts). `{remark}` is the line that fits what set it
   * off (a stare: "What are you looking at?"), `{mutter}` what's said leaving it.
   */
  do: string;
  /** 'leave': they've left it (nothing more comes of it); default: more may follow. */
  ends?: 'leave';
  /**
   * Putting up with it: what more of the same does to them is multiplied by this for the rest of
   * the episode (eyes down, letting it go: they've stopped engaging, so it gets to them less).
   */
  calms?: number;
}

/** The names a ladder expression can use. */
export const AGITATION_NAMES = [
  'patience',
  'boldness',
  'politeness',
  'curiosity',
  'conformity',
  'temperament',
  'fear',
  'anger',
  'level',
  'distance',
  'walking',
  'seated',
  'authority',
  'older',
  'staff',
  'uniform',
  'threat',
  'backing',
  'voice',
  'opinion',
  'player',
  'random',
  ...CAUSES.map((c) => `by_${c}`),
] as const;

/**
 * The ladder: what people do as their annoyance passes each rung. Options at a rung compete by
 * weight (softmax); `if` rules options in or out. Edit it, or pass your own to Agitation.
 */
export const AGITATION_LADDER: LadderOption[] = [
  // 1. They notice: a look back, or eyes down; someone too close, they close up (Felipe and
  // Sommer saw turning away, shoulders in, an elbow between, well before anyone left).
  { id: 'look back', rung: 1, if: 'walking and not by_backing', weight: '0.6 + boldness', do: 'look 2.5' },
  { id: 'stare back', rung: 1, if: 'not walking and not by_backing and not by_close', weight: '0.6 + boldness', do: 'freeze 2.5' },
  { id: 'eyes down', rung: 1, if: 'not by_backing', weight: '0.3 + (1 - boldness) * 0.8 + threat', do: 'gesture eyesDown 3', calms: 0.7 },
  { id: 'close up', rung: 1, if: 'not walking and (by_close or by_stare)', weight: '0.4 + 0.8 * by_close + 0.3 * (1 - boldness)', do: 'gesture armsCrossed 6', calms: 0.85 },
  // 2. Say something, move away, or let it go. A weapon: get away, or hands up.
  { id: 'say something', rung: 2, if: 'threat < 0.6 and not by_backing', weight: '(0.2 + boldness + 0.5 * temperament + 0.4 * (1 - politeness) + 0.5 * backing) * voice - fear - 0.6 * uniform - 1.2 * by_close - 0.4 * by_stare', do: 'say {remark}, look 2.5' },
  { id: 'move away', rung: 2, if: 'not walking and threat < 0.6 and not by_backing', weight: '(1 - boldness) + 0.4 * politeness + fear + 0.3 * by_stare', do: 'flee 6 run=false, wait 15', ends: 'leave' },
  { id: 'walk on', rung: 2, if: 'walking and threat < 0.6 and not by_backing', weight: '0.5 + patience', do: 'gesture eyesDown 2', ends: 'leave' },
  { id: 'let it go', rung: 2, if: 'threat < 0.6 and not by_backing', weight: '0.2 + 0.8 * patience + 0.6 * uniform', do: 'look 1', calms: 0.5 },
  { id: 'get away', rung: 2, if: 'threat >= 0.6', weight: '0.4 + 2 * fear + (1 - boldness)', do: 'say yell, flee 16 run', ends: 'leave' },
  { id: 'hands up', rung: 2, if: 'threat >= 0.6 and distance < 4', weight: '0.3 + fear', do: 'gesture handsUp 4, freeze 4' },
  { id: 'tell them to put it down', rung: 2, if: 'threat >= 0.6', weight: 'boldness + temperament - fear', do: 'say putItDown, gesture palmsOut 3, look 3' },
  { id: 'back them up', rung: 2, if: 'by_backing', weight: '0.5 + boldness + 0.5 * temperament - fear', do: 'say backup, gesture armsCrossed 6, approach 1.6 6' },
  { id: 'stay out of it', rung: 2, if: 'by_backing', weight: '0.4 + (1 - boldness) + fear', do: 'look 3', ends: 'leave' },
  // 3. Confront them, leave, or call someone. (A weapon raises it fast: still get away.)
  { id: 'get away', rung: 3, if: 'threat >= 0.6', weight: '0.6 + 2 * fear + (1 - boldness)', do: 'say yell, flee 16 run', ends: 'leave' },
  { id: 'hands up', rung: 3, if: 'threat >= 0.6 and distance < 4', weight: '0.3 + fear', do: 'gesture handsUp 4, freeze 4' },
  { id: 'confront', rung: 3, if: 'threat < 0.6 and not staff', weight: '0.1 + boldness + temperament + 0.6 * backing + 0.3 * anger - 1.2 * fear - 0.6 * uniform - 0.8 * by_close', do: 'say confront, gesture argue 3, approach 1.2 4' },
  { id: 'tell them', rung: 3, if: 'staff', weight: '1 + authority', do: 'say instruct, gesture point 2, approach 1.5 4' },
  { id: 'leave', rung: 3, weight: '0.2 + (1 - boldness) + fear + 0.3 * politeness + 0.4 * by_close - 2 * threat', do: 'say {mutter}, flee 10 run=false, wait 10', ends: 'leave' },
  { id: 'call someone', rung: 3, if: 'not staff', weight: '0.1 + 0.5 * conformity * (1 - boldness) + threat', do: 'flee 8 run=false, call 6 "Hello? There\'s someone here causing trouble."', ends: 'leave' },
  // 4. A push, a last warning, or leave.
  { id: 'push', rung: 4, if: 'distance < 1.8 and threat < 0.6', weight: 'temperament + 0.6 * boldness + anger - 0.6 * politeness - 0.8 * fear - uniform - 0.3 - by_close', do: 'say backOff, fight 1' },
  { id: 'warn', rung: 4, weight: '0.3 + 0.5 * boldness', do: 'say warnOff, gesture palmsOut 2, look 3' },
  { id: 'leave', rung: 4, weight: '0.3 + fear + (1 - temperament)', do: 'say {mutter}, flee 12 run=false', ends: 'leave' },
  // 5. A fight (a few shoves), or storm off.
  { id: 'fight', rung: 5, if: 'distance < 2.5 and threat < 0.6 and not staff', weight: '2 * temperament + boldness + 0.5 * backing - 1.5 * fear - uniform - 1.4', do: 'say squareUp, emit scuffle loud=0.8 danger=0.3 tags=spectacle+loud, fight 3' },
  { id: 'storm off', rung: 5, weight: '0.5 + fear + politeness', do: 'say backDown, flee 14 run=false', ends: 'leave' },
];

/** What each cause has them say at rung 2 ({remark}). */
const REMARK: Record<Cause, LineKind> = {
  stare: 'staredAt',
  close: 'tooClose',
  follow: 'followed',
  bump: 'bumped',
  shove: 'fightWords',
  film: 'filmed',
  block: 'complain',
  threat: 'putItDown',
  backing: 'backup',
  shout: 'weird',
};

/** What set it off, in words. */
const CAUSE_TEXT: Record<Cause, string> = {
  stare: 'stared at them',
  close: 'stood too close',
  follow: 'followed them',
  bump: 'walked into them',
  shove: 'shoved them',
  film: 'filmed them',
  block: 'was in their way',
  threat: 'threatened them',
  backing: 'squared up to a friend',
  shout: 'shouted near them',
};

const RUNG_TEXT = ['calm', 'noticed', 'said something or moved', 'confronted', 'pushed', 'fought'];

interface CompiledOption extends LadderOption {
  when: Compiled | null;
  score: Compiled;
}

/** What the simulation gives the agitation system beyond the natives. */
export interface AgitationHost {
  readonly behaviours: Behaviours;
  /** Busy with something more important (an event, a scripted hold). */
  busy(r: number): boolean;
  /** What r thinks of the player, -1..1. */
  opinion(r: number): number;
  changeOpinion?(r: number, d: number): void;
  /** The player's camera, or null. */
  playerView(): { yaw: number; pitch: number } | null;
  /** Visible bumps since the last call, as pairs: who felt it, and who they touched (-2 the player). */
  takeBumps?(): ArrayLike<number> | null;
  /** Something worth showing in the feed. */
  note?(text: string, r: number): void;
}

export interface AgitationStats {
  /** Times each cause raised someone's annoyance (once per episode per cause). */
  felt: Record<string, number>;
  /** Acts, by ladder option id. */
  acts: Record<string, number>;
  /** Acts at each rung (1..5). */
  rungs: number[];
  episodes: number;
  apologies: number;
  sorries: number;
}

export class Agitation {
  readonly params: AgitationParams;
  enabled = true;
  readonly stats: AgitationStats = { felt: {}, acts: {}, rungs: [0, 0, 0, 0, 0, 0], episodes: 0, apologies: 0, sorries: 0 };
  /** What the player gives off (the simulation keeps it current). */
  playerSignals: Signals = NO_SIGNALS;
  /** What a record gives off (from its record's wear and carry, by default). */
  signalsOf: (r: number) => Signals = () => NO_SIGNALS;
  private ladder: CompiledOption[] = [];
  private n: number;
  private level: Float32Array;
  private focus: Int32Array;
  private cause: Uint8Array;
  private acted: Uint8Array;
  private lastRise: Float64Array;
  private nextAct: Float64Array;
  private stareT: Float32Array;
  private closeT: Float32Array;
  private followT: Float32Array;
  private bumpT: Float64Array;
  private feltMask: Uint16Array;
  /** How much more of the same gets to them, this episode (see LadderOption.calms). */
  private tolerance: Float32Array;
  private saidAway: Uint8Array;
  private readonly tracked = new Set<number>();
  /** People keeping away from someone: the spot they left, and who's there. */
  private readonly avoid = new Map<number, { who: number; x: number; y: number; z: number; until: number }>();
  private tick = 0;
  private lastT = NaN;
  private lastWatch = NaN;
  private readonly env: Record<string, number> = {};
  private readonly p = new Float64Array(3);
  private readonly q = new Float64Array(3);
  private readonly v = new Float64Array(3);
  private readonly tripBuf = new Float64Array(3);

  constructor(
    n: number,
    private readonly rng: Rng,
    private readonly host: AgitationHost,
    params: Partial<AgitationParams> = {},
    ladder: readonly LadderOption[] = AGITATION_LADDER,
  ) {
    this.params = { ...AGITATION_PARAMS, ...params };
    this.n = n;
    this.level = new Float32Array(n);
    this.focus = new Int32Array(n).fill(NONE);
    this.cause = new Uint8Array(n);
    this.acted = new Uint8Array(n);
    this.lastRise = new Float64Array(n);
    this.nextAct = new Float64Array(n);
    this.stareT = new Float32Array(n);
    this.closeT = new Float32Array(n);
    this.followT = new Float32Array(n);
    this.bumpT = new Float64Array(n).fill(-Infinity);
    this.feltMask = new Uint16Array(n);
    this.tolerance = new Float32Array(n).fill(1);
    this.saidAway = new Uint8Array(n);
    this.setLadder(ladder);
  }

  /** Replaces the ladder (throws, naming the option, if an expression or step is wrong). */
  setLadder(options: readonly LadderOption[]): void {
    this.ladder = options.map((o) => {
      try {
        return { ...o, when: o.if ? compile(o.if, AGITATION_NAMES) : null, score: compile(o.weight, AGITATION_NAMES) };
      } catch (e) {
        throw new Error(`agitation ladder '${o.id}' (rung ${o.rung}): ${(e as Error).message}`);
      }
    });
  }

  /** How annoyed r is (0..1), and at whom (a record, -2 the player, -1 nobody). */
  levelOf(r: number): number {
    return r >= 0 && r < this.n ? this.level[r]! : 0;
  }
  focusOf(r: number): number {
    return r >= 0 && r < this.n && this.level[r]! > 0.02 ? this.focus[r]! : NONE;
  }
  /** The highest rung r has acted on in this episode (0 none .. 5). */
  rungOf(r: number): number {
    return r >= 0 && r < this.n ? Math.min(5, this.acted[r]!) : 0;
  }
  /** What set it off, last. */
  causeOf(r: number): Cause {
    return CAUSES[this.cause[r] ?? 0]!;
  }
  /** Whom r is keeping away from (a record, -2 the player), or -1. */
  avoiding(r: number): number {
    return this.avoid.get(r)?.who ?? NONE;
  }
  /** True if r is annoyed with `who` enough to show it (a look back, or more). */
  annoyedWith(r: number, who: number): boolean {
    return this.focusOf(r) === who && this.level[r]! >= this.params.rungs[0] * 0.7;
  }

  /** For the inspector and labels: 'annoyed with you 0.62 (stared at) · said something', or ''. */
  describe(r: number, nameOf: (x: number) => string = (x) => `#${x}`): string {
    const lv = this.levelOf(r);
    const away = this.avoid.get(r);
    const name = (f: number) => (f === AGITATION_PLAYER ? 'you' : f >= 0 ? nameOf(f) : 'someone');
    if (lv < 0.05) return away ? `keeping away from ${name(away.who)}` : '';
    const f = this.focus[r]!;
    const who = name(f);
    const word = lv >= this.params.rungs[2] ? 'angry with' : 'annoyed with';
    const rung = this.rungOf(r);
    return `${word} ${who} ${lv.toFixed(2)} (${who === 'you' ? 'you' : 'they'} ${CAUSE_TEXT[this.causeOf(r)]})${rung ? ` · ${RUNG_TEXT[rung]}` : ''}`;
  }

  /** Forgets everything (after a jump). */
  reset(): void {
    for (const r of this.tracked) this.clear(r);
    this.tracked.clear();
    this.avoid.clear();
    this.stareT.fill(0);
    this.closeT.fill(0);
    this.followT.fill(0);
    this.lastT = NaN;
    this.lastWatch = NaN;
  }

  /**
   * Raises r's annoyance at `who` (a record, or -2 the player) by `amount`, for `cause`, at
   * world time t. Someone already annoyed at somebody else switches only if this is more.
   */
  feel(r: number, who: number, amount: number, cause: Cause, t: number): void {
    if (!this.enabled || r < 0 || r >= this.n || who === r || amount <= 0) return;
    const cur = this.focus[r]!;
    if (cur !== who && this.level[r]! > 0.05) {
      if (amount < this.level[r]! * 0.8) return;
      // Something new and bigger: start again with them.
      this.acted[r] = cause === 'backing' ? 1 : 0;
      this.saidAway[r] = 0;
      this.feltMask[r] = 0;
      this.tolerance[r] = 1;
    }
    if (cur !== who || this.level[r]! <= 0.05) {
      if (this.level[r]! <= 0.05) {
        this.stats.episodes++;
        this.acted[r] = cause === 'backing' ? 1 : 0;
        this.saidAway[r] = 0;
        this.feltMask[r] = 0;
        this.tolerance[r] = 1;
      }
      this.focus[r] = who;
    }
    const bit = 1 << CAUSES.indexOf(cause);
    if (!(this.feltMask[r]! & bit)) {
      this.feltMask[r] = this.feltMask[r]! | bit;
      this.stats.felt[cause] = (this.stats.felt[cause] ?? 0) + 1;
    }
    // (Something sudden, a shove or a weapon, gets through however much they've put up with.)
    this.level[r] = Math.min(1, this.level[r]! + (cause === 'shove' || cause === 'threat' || cause === 'backing' ? amount : amount * this.tolerance[r]!));
    this.cause[r] = CAUSES.indexOf(cause);
    this.lastRise[r] = t;
    this.host.behaviours.feel(r, cause === 'threat' ? 'fear' : 'anger', cause === 'threat' ? amount * 0.5 : amount * 0.4, t);
    this.tracked.add(r);
  }

  /**
   * The player (or anyone, `from`) apologised to r: less annoyed, and they say so. True if r
   * was annoyed with them (otherwise it's nothing to them).
   */
  apologise(w: EventWorld, r: number, from: number): boolean {
    if (!this.annoyedWith(r, from)) return false;
    const p = w.personality(r);
    const rung = this.rungOf(r);
    const take = this.params.apology * (0.5 + p.politeness) * (1 - 0.12 * rung);
    this.level[r] = Math.max(0, this.level[r]! - take);
    this.stats.apologies++;
    const accepted = this.level[r]! < this.params.rungs[1];
    w.say(r, accepted ? 'apologyOk' : 'apologyNo');
    if (from === AGITATION_PLAYER) this.host.changeOpinion?.(r, accepted ? 0.05 : 0.01);
    if (accepted) {
      this.acted[r] = Math.min(this.acted[r]!, 1);
      this.nextAct[r] = w.time + 8;
    }
    return true;
  }

  /** Someone (r) was shoved by `by`: annoyance, and their friends may back them up. */
  shoved(r: number, by: number, t: number, w?: EventWorld): void {
    this.feel(r, by, this.params.shove * (0.8 + 0.4 * (this.host.behaviours.moodOf(r, t).anger + 0.5)), 'shove', t);
    // Friends there to see it take it personally too.
    if (w) this.backUp(w, r, by, t);
  }

  /**
   * r's friends within range take r's side against `who`. One step only: someone there for a
   * friend doesn't bring their own friends in, and however many friends square up, nobody is
   * more worked up on a friend's behalf than `backing.share` of that friend.
   */
  private backUp(w: EventWorld, r: number, who: number, t: number): void {
    const P = this.params;
    if (CAUSES[this.cause[r]!] === 'backing') return;
    const want = P.backing.share * this.level[r]!;
    for (const k of w.contacts(r)) {
      if (k === who || !w.hasBody(k) || this.host.busy(k) || w.distance(r, k) > P.backing.range) continue;
      const already = this.focus[k] === who ? this.level[k]! : 0;
      if (already >= want && already >= P.rungs[1]) continue;
      this.feel(k, who, Math.max(0, want - already), 'backing', t);
      if (this.level[k]! < P.rungs[1]) this.level[k] = P.rungs[1];
      this.nextAct[k] = Math.min(this.nextAct[k]!, t + 0.8 + this.rng.next());
    }
  }

  /** The player shouted: people near who aren't used to it find it odd. */
  shoutNear(w: EventWorld, x: number, y: number, z: number): void {
    const P = this.params.shout;
    w.forEachNear(x, y, z, P.range, (r) => {
      w.positionOf(r, this.p);
      const d = Math.hypot(this.p[0]! - x, this.p[2]! - z);
      const norms = w.settingAt?.(this.p[0]!, this.p[1]!, this.p[2]!);
      this.feel(r, AGITATION_PLAYER, P.amount * (1 - d / P.range) * (1.4 - (norms?.voice ?? 1) * 0.4), 'shout', w.time);
    });
  }

  /** r is held up by `head` and complaining about it (src/social/reactions.ts). */
  blocked(r: number, head: number, t: number): void {
    this.feel(r, head, this.params.block, 'block', t);
  }

  step(w: EventWorld): void {
    if (!this.enabled) return;
    const t = w.time;
    const dt = Number.isNaN(this.lastT) ? 0 : Math.max(0, Math.min(1, t - this.lastT));
    this.lastT = t;
    this.tick++;
    const bumps = this.host.takeBumps?.();
    if (bumps?.length) this.bumps(w, bumps, t);
    if (this.tick % this.params.every === 0) {
      const dw = Number.isNaN(this.lastWatch) ? 0 : Math.min(1, t - this.lastWatch);
      this.lastWatch = t;
      if (dw > 0) this.watchPlayer(w, t, dw);
    }
    if (dt > 0) for (const r of this.tracked) this.update(w, r, t, dt);
    for (const [r, a] of this.avoid) this.keepAway(w, r, a, t);
  }

  /** Someone who left it stays away from the spot while whoever it was is still there. */
  private keepAway(w: EventWorld, r: number, a: { who: number; x: number; y: number; z: number; until: number }, t: number): void {
    let there = t <= a.until && w.hasBody(r);
    if (there) there = a.who === AGITATION_PLAYER ? !!w.playerAt?.(this.q) : a.who >= 0 && w.hasBody(a.who);
    if (there && a.who !== AGITATION_PLAYER) w.positionOf(a.who, this.q);
    if (there) there = Math.abs(this.q[1]! - a.y) < 1.5 && Math.hypot(this.q[0]! - a.x, this.q[2]! - a.z) < this.params.avoid.radius;
    if (!there) {
      this.avoid.delete(r);
      return;
    }
    const beh = this.host.behaviours;
    if (beh.reacting(r) || this.host.busy(r)) return;
    // Only if their day would take them back there (their seat, their spot): somewhere else to
    // be, they get on with it.
    if (Number.isNaN(w.trip?.(r, this.tripBuf) ?? NaN)) return;
    const back = this.tripBuf;
    if (Math.abs(back[1]! - a.y) > 1.5 || Math.hypot(back[0]! - a.x, back[2]! - a.z) > this.params.avoid.radius) return;
    // (Held where they are now, a while at a time: back to their day once it's clear.)
    beh.act(w, r, 'wait 20', { from: a.who, x: this.q[0]!, y: this.q[1]!, z: this.q[2]!, kind: 'agitation' }, { id: 'agitation: keep away', priority: 2, why: `keeping away from ${a.who === AGITATION_PLAYER ? 'you' : 'someone'}`, maxSeconds: 25, takeOver: true });
  }

  // ---- What sets it off.

  /** Pairs (who felt it, who they touched): whoever walked into the other is to blame. */
  private bumps(w: EventWorld, pairs: ArrayLike<number>, t: number): void {
    const P = this.params.bump;
    for (let k = 0; k + 1 < pairs.length; k += 2) {
      const i = pairs[k]!;
      const j = pairs[k + 1]!;
      if (i < 0 || i >= this.n || t - this.bumpT[i]! < P.every || !w.hasBody(i)) continue;
      this.bumpT[i] = t;
      w.positionOf(i, this.p);
      if (!w.velocityOf?.(i, this.v)) continue;
      let jx: number, jz: number, jvx: number, jvz: number;
      if (j === AGITATION_PLAYER) {
        if (!w.playerAt?.(this.q)) continue;
        const pv = w.playerVelocity?.() ?? { x: 0, z: 0 };
        jx = this.q[0]!;
        jz = this.q[2]!;
        jvx = pv.x;
        jvz = pv.z;
      } else {
        if (!w.hasBody(j)) continue;
        w.positionOf(j, this.q);
        jx = this.q[0]!;
        jz = this.q[2]!;
        w.velocityOf?.(j, this.q);
        jvx = this.q[0]!;
        jvz = this.q[2]!;
      }
      const dx = jx - this.p[0]!;
      const dz = jz - this.p[2]!;
      const d = Math.hypot(dx, dz) || 1;
      const mine = (this.v[0]! * dx + this.v[2]! * dz) / d; // i towards j
      const theirs = -(jvx * dx + jvz * dz) / d; // j towards i
      const pers = w.personality(i);
      if (theirs > mine) {
        // Walked into: annoyed (more by someone running).
        const running = Math.hypot(jvx, jvz) > 2.5 ? P.running : 1;
        const base = j === AGITATION_PLAYER ? P.player : P.npc;
        this.feel(i, j, base * running * (1.3 - 0.6 * pers.patience), 'bump', t);
      } else if (this.rng.next() < P.sorry * pers.politeness * pers.politeness * 2) {
        // Walked into someone: the polite say sorry.
        this.stats.sorries++;
        w.say(i, 'sorry', j >= 0 ? j : -1);
      }
    }
  }

  /** What the player does to the people near them: stares, standing close, following, filming, a weapon. */
  private watchPlayer(w: EventWorld, t: number, dw: number): void {
    if (!w.playerAt?.(this.q)) return;
    const px = this.q[0]!, py = this.q[1]!, pz = this.q[2]!; // prettier-ignore
    const pv = w.playerVelocity?.() ?? { x: 0, z: 0 };
    const pspeed = Math.hypot(pv.x, pv.z);
    const view = this.host.playerView();
    const P = this.params;
    const sig = this.playerSignals;
    const threat = threatOf(sig);
    const auth = authorityOf(sig);
    const regard = (WEAR[sig.wear] ?? WEAR.own!).regard;
    let fx = 0, fy = 0, fz = 0; // prettier-ignore
    if (view) {
      const cp = Math.cos(view.pitch);
      fx = -Math.sin(view.yaw) * cp;
      fy = Math.sin(view.pitch);
      fz = -Math.cos(view.yaw) * cp;
    }
    const range = Math.max(P.range, threat > 0 ? P.threat.range : 0);
    const near: number[] = [];
    w.forEachNear(px, py, pz, range, (r) => {
      if (r < this.n) near.push(r);
    });
    for (const r of near) {
      if (!(w.detailed?.(r) ?? true)) continue;
      w.positionOf(r, this.p);
      const rx = this.p[0]!, ry = this.p[1]!, rz = this.p[2]!; // prettier-ignore
      if (Math.abs(ry - py) > 1.5) continue;
      const dx = px - rx;
      const dz = pz - rz;
      const d = Math.hypot(dx, dz);
      const moving = w.velocityOf?.(r, this.v) ? Math.hypot(this.v[0]!, this.v[2]!) : 0;
      const walking = this.onTheWay(w, r, moving);
      // Can they see the player? Ahead of them if they're walking; standing people look about.
      const facing = walking ? (this.v[0]! * dx + this.v[2]! * dz) / (moving * (d || 1)) : 0.5;
      const pers = w.personality(r);
      const seated = w.isSeated(r);
      let sees: boolean | null = null;
      const canSee = () => (sees ??= facing > -0.3 && w.sees(r, px, py, pz, range + 1));
      const norms = w.settingAt?.(rx, ry, rz);
      const mood = 1 + 0.6 * Math.max(0, -this.host.opinion(r));
      // A stare: the player's gaze held on their face (and they can see it).
      let stared = false;
      if (view && d < P.stare.range && d > 0.3) {
        const hx = rx - px, hy = ry + (seated ? 1.2 : 1.6) - (py + 1.6), hz = rz - pz; // prettier-ignore
        const hd = Math.hypot(hx, hy, hz) || 1;
        const cos = (hx * fx + hy * fy + hz * fz) / hd;
        const cone = Math.max(P.stare.cone, Math.atan2(0.3, hd));
        if (cos > Math.cos(cone) && canSee()) {
          stared = true;
          this.stareT[r] = this.stareT[r]! + dw;
          if (this.stareT[r]! >= P.stare.notice) {
            // Worse where people hardly look at each other; less from someone in uniform; more close up.
            const gaze = norms?.gaze ?? 1;
            const k = (1.5 - 0.5 * gaze) * (1 - 0.7 * auth) * (1.3 - (0.6 * d) / P.stare.range) * (walking ? 0.5 : 1);
            this.feel(r, AGITATION_PLAYER, P.stare.rate * dw * k * this.rise(pers) * mood, 'stare', t);
            // Filming them: the same, phone up.
          }
        }
      }
      if (!stared) this.stareT[r] = Math.max(0, this.stareT[r]! - 2 * dw);
      // Filmed: in front of the camera, close enough to know.
      if (sig.filming && view && d < P.film.range && (dx * -fx + dz * -fz) / (d || 1) > 0.8 && canSee()) {
        this.feel(r, AGITATION_PLAYER, P.film.rate * dw * this.rise(pers) * (1.3 - pers.boldness * 0.6) * mood, 'film', t);
      }
      // Too close: both standing, closer than the place allows, without a crowd to excuse it.
      const personal = (norms?.personal ?? 0.8) * P.close.factor;
      if (!walking && pspeed < 0.5 && d < personal) {
        let crowd = 0;
        w.forEachNear(rx, ry, rz, 1.2, (k) => {
          if (k !== r) crowd++;
        });
        if (crowd < P.close.crowd) {
          this.closeT[r] = this.closeT[r]! + dw;
          if (this.closeT[r]! >= P.close.after) {
            const k = (1 - 0.7 * auth) * (1 + 0.5 * sig.dirty) * (1 - 0.4 * regard) * (1 + (personal - d) / personal);
            this.feel(r, AGITATION_PLAYER, P.close.rate * dw * k * this.rise(pers) * mood, 'close', t);
          }
        } else this.closeT[r] = 0;
      } else this.closeT[r] = Math.max(0, this.closeT[r]! - dw);
      // Followed: the player behind them, going their way.
      if (walking && d >= P.follow.near && d <= P.follow.far && facing < -0.3 && (pv.x * this.v[0]! + pv.z * this.v[2]!) > 0.5 * moving * moving) {
        this.followT[r] = this.followT[r]! + dw;
        if (this.followT[r]! >= P.follow.after) this.feel(r, AGITATION_PLAYER, P.follow.rate * dw * (1 - 0.6 * auth) * this.rise(pers) * mood, 'follow', t);
      } else this.followT[r] = Math.max(0, this.followT[r]! - 0.5 * dw);
      // A weapon in view: alarm (and fear).
      if (threat > 0 && d < P.threat.range * (sig.raised ? 1.3 : 1) && canSee()) {
        const k = threat * (1.2 - (0.5 * d) / P.threat.range);
        this.feel(r, AGITATION_PLAYER, P.threat.rate * dw * k * (threat >= 0.6 ? 1 : 0.06), 'threat', t);
        this.host.behaviours.feel(r, 'fear', P.threat.fear * dw * k * (1.2 - pers.boldness), t);
      }
    }
  }

  /**
   * Walking somewhere, for what they can do about it: moving, or on their way on their schedule
   * (slowed for a moment, or in a queue, they're still going somewhere: they don't stop and move off).
   */
  private onTheWay(w: EventWorld, r: number, speed: number): boolean {
    if (w.isHeld(r)) return false;
    return speed > 0.3 || !Number.isNaN(w.trip?.(r, this.tripBuf) ?? NaN);
  }

  /** How fast annoyance builds in someone: the impatient and hot-headed fastest. */
  private rise(p: Personality): number {
    return (1.4 - 0.8 * p.patience) * (0.7 + 0.6 * p.temperament);
  }

  // ---- Fading and acting.

  private update(w: EventWorld, r: number, t: number, dt: number): void {
    const P = this.params;
    const f = this.focus[r]!;
    let gone = !w.hasBody(r);
    let dist = Infinity;
    if (!gone) {
      w.positionOf(r, this.p);
      if (f === AGITATION_PLAYER ? w.playerAt?.(this.q) : f >= 0 && w.hasBody(f)) {
        if (f !== AGITATION_PLAYER) w.positionOf(f, this.q);
        dist = Math.abs(this.q[1]! - this.p[1]!) > 1.5 ? Infinity : Math.hypot(this.q[0]! - this.p[0]!, this.q[2]! - this.p[2]!);
      }
      gone = dist > P.gone;
    }
    const rising = t - this.lastRise[r]! <= P.calm;
    if (!rising) this.level[r] = this.level[r]! * 0.5 ** (dt / (gone ? P.halfLifeGone : P.halfLife));
    const lv = this.level[r]!;
    // (Still building, however slowly: not forgotten yet.)
    if (lv < 0.03 && !rising) {
      this.clear(r);
      this.tracked.delete(r);
      return;
    }
    // Calmed down: whatever happened is over.
    if (lv < P.rungs[0] * 0.5 && this.acted[r]! > 0) this.acted[r] = 0;
    if (gone || t < this.nextAct[r]! || this.acted[r]! >= 5) return;
    const beh = this.host.behaviours;
    // Whoever it was is walking off after a confrontation: a parting shot.
    if (this.acted[r]! >= 3 && this.acted[r]! < 5 && !this.saidAway[r] && dist > 6 && !beh.reacting(r)) {
      this.saidAway[r] = 1;
      if (this.rng.next() < w.personality(r).boldness) w.say(r, 'walkAway');
      this.nextAct[r] = t + 4;
      return;
    }
    // The highest rung reached, at most two above the last one acted on.
    let rung = 0;
    for (let k = 0; k < 5; k++) if (lv >= P.rungs[k]!) rung = k + 1;
    rung = Math.min(rung, this.acted[r]! + 2);
    if (rung <= this.acted[r]!) return;
    if (this.host.busy(r) || beh.reacting(r)) {
      this.nextAct[r] = t + 0.5;
      return;
    }
    this.act(w, r, rung, dist, t);
  }

  private act(w: EventWorld, r: number, rung: number, dist: number, t: number): void {
    const P = this.params;
    const env = this.env;
    const p = w.personality(r);
    const f = this.focus[r]!;
    const cause = this.causeOf(r);
    const mood = this.host.behaviours.moodOf(r, t);
    const sig = f === AGITATION_PLAYER ? this.playerSignals : f >= 0 ? this.signalsOf(f) : NO_SIGNALS;
    w.positionOf(r, this.p);
    const ox = this.p[0]!, oy = this.p[1]!, oz = this.p[2]!; // prettier-ignore
    const walking = this.onTheWay(w, r, w.velocityOf?.(r, this.v) ? Math.hypot(this.v[0]!, this.v[2]!) : 0);
    let backing = 0;
    for (const k of w.contacts(r)) {
      if (k !== f && w.hasBody(k) && w.distance(r, k) < P.backing.range) backing++;
    }
    const auth = w.authority(r);
    env.patience = p.patience;
    env.boldness = p.boldness;
    env.politeness = p.politeness;
    env.curiosity = p.curiosity;
    env.conformity = p.conformity;
    env.temperament = p.temperament;
    env.fear = mood.fear;
    env.anger = mood.anger;
    env.level = this.level[r]!;
    env.distance = dist;
    env.walking = walking ? 1 : 0;
    env.seated = w.isSeated(r) ? 1 : 0;
    env.authority = auth;
    // Only for people whose age is known: nobody else's behaviour changes.
    env.older = Math.max(0, Math.min(1, ((w.ageOf?.(r) ?? 0) - P.older[0]) / (P.older[1] - P.older[0])));
    env.staff = auth >= 0.7 ? 1 : 0;
    env.uniform = authorityOf(sig);
    env.threat = threatOf(sig);
    env.backing = Math.min(1, backing / 2);
    env.voice = w.settingAt?.(this.p[0]!, this.p[1]!, this.p[2]!).voice ?? 1;
    env.opinion = f === AGITATION_PLAYER ? this.host.opinion(r) : f >= 0 ? w.relation(r, f) : 0;
    env.player = f === AGITATION_PLAYER ? 1 : 0;
    env.random = this.rng.next();
    for (const c of CAUSES) env[`by_${c}`] = c === cause ? 1 : 0;
    const opts = this.ladder.filter((o) => o.rung === rung && (!o.when || o.when(env) !== 0));
    if (!opts.length) {
      this.acted[r] = rung;
      return;
    }
    // Softmax over the scores.
    const s = opts.map((o) => o.score(env) / P.softness);
    const top = Math.max(...s);
    const ws = s.map((x) => Math.exp(x - top));
    let u = this.rng.next() * ws.reduce((a, b) => a + b, 0);
    let pick = opts[opts.length - 1]!;
    for (let k = 0; k < opts.length; k++) {
      u -= ws[k]!;
      if (u <= 0) {
        pick = opts[k]!;
        break;
      }
    }
    const steps = pick.do.replace('{remark}', REMARK[cause]).replace('{mutter}', 'mutterOff');
    if (f === AGITATION_PLAYER) w.playerAt?.(this.q);
    else if (f >= 0) w.positionOf(f, this.q);
    const who = f === AGITATION_PLAYER ? 'you' : 'someone';
    const why = `${who} ${CAUSE_TEXT[cause]} (annoyed ${this.level[r]!.toFixed(2)}) → ${pick.id}`;
    const ok = this.host.behaviours.act(w, r, steps, { from: f, x: this.q[0]!, y: this.q[1]!, z: this.q[2]!, kind: 'agitation' }, { id: `agitation: ${pick.id}`, priority: rung >= 3 ? 3 : 2, why, maxSeconds: 40, takeOver: true });
    if (!ok) {
      this.nextAct[r] = t + 1;
      return;
    }
    this.acted[r] = pick.ends === 'leave' ? 5 : rung;
    if (pick.calms) this.tolerance[r] = this.tolerance[r]! * pick.calms;
    // Moved off from where they sat or stood: they keep away while whoever it was is there.
    if (pick.ends === 'leave' && !walking && f !== NONE) this.avoid.set(r, { who: f, x: ox, y: oy, z: oz, until: t + P.avoid.seconds });
    this.nextAct[r] = t + P.gap[0] + this.rng.next() * (P.gap[1] - P.gap[0]);
    this.stats.acts[pick.id] = (this.stats.acts[pick.id] ?? 0) + 1;
    this.stats.rungs[rung] = (this.stats.rungs[rung] ?? 0) + 1;
    if (f === AGITATION_PLAYER && rung >= 2) this.host.changeOpinion?.(r, -0.03 * rung);
    if (rung >= 2) this.host.note?.(`${pick.id} (${who} ${CAUSE_TEXT[cause]})`, r);
    // Squaring up: friends nearby back them up.
    if (rung >= 3 && pick.ends !== 'leave' && f !== NONE) this.backUp(w, r, f, t);
    // A push or a fight: whoever it was is shoved too (and their friends see it).
    if ((pick.id === 'push' || pick.id === 'fight') && f >= 0) this.shoved(f, r, t, w);
  }

  private clear(r: number): void {
    this.level[r] = 0;
    this.tolerance[r] = 1;
    this.focus[r] = NONE;
    this.acted[r] = 0;
    this.feltMask[r] = 0;
    this.saidAway[r] = 0;
  }
}
