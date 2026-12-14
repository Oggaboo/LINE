/**
 * Simple behaviours: how people react to something happening, written as short rules.
 *
 * Anything can set off a **stimulus**: the player (a shout, a shove, filming), an event script, a
 * button in a tool, another person (someone screaming). Everyone in range who hears it (through
 * the space map) or sees it (a clear line) perceives it. Each **rule** says who reacts and what
 * they do, and how it makes them feel:
 *
 * ```ts
 * sim.behaviours.add({
 *   id: 'scared of bangs',
 *   on: 'bang',
 *   who: 'distance < 20 and boldness < 0.5',
 *   mood: { fear: '+0.6 * danger' },
 *   do: 'flinch, flee 14 run, cower 5',
 * });
 * ```
 *
 * - **Rules are data** (JSON-safe): strings or objects, checked when added with errors that say
 *   what's allowed, so a person or an AI agent can write them, paste them into the running engine
 *   (the engine panel's behaviour box) and see the result at once.
 * - **Conditions are expressions** (src/social/expr.ts) over the person (temperament, mood,
 *   authority, seated), the stimulus (distance, how loud and dangerous, heard or seen) and them
 *   (target of it, friend or enemy of whoever caused it, their opinion of the player).
 * - **Steps** are verbs: look, freeze, watch, approach, runTo, flee, hide, cower, fight, follow,
 *   film, call, say, gesture (any animation, including your own: src/sim/gestures.ts), emit
 *   (set off another stimulus: a scream makes panic spread), mood, goTo, wait, resume.
 *   `BEHAVIOUR_VERBS` describes each one; `describeBehaviours()` prints the whole language.
 * - **Moods** (fear, anger, excitement, 0..1) rise with what people perceive and fade, and rules
 *   can test them: someone already scared panics at a smaller noise.
 * - **Packs** (`BEHAVIOUR_PACKS`): ready-made rules (startle, panic, curious, brave, camera-shy,
 *   aircraft, fight-back, evacuate) to start from.
 * - **Why**: `explain(r)` says what they last reacted to and which rule made them (the inspector
 *   shows it).
 *
 * People an event has a part for, and people held by something else, are left alone unless a
 * rule says otherwise (`who: { inEvent: true }`). A reaction takes someone out of their schedule
 * while it lasts (a hold) and gives them back at the end. Deterministic: its own random stream.
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { EventWorld } from '../events/world';
import { gestureIndex, GESTURES } from '../sim/gestures';
import { compile, ExprError, type Compiled } from './expr';
import { LINES, type LineKind } from './speech';

/** The player, as the cause or target of a stimulus. */
export const BEHAVIOUR_PLAYER = -2;

/** Something happening that people may react to. */
export interface Stimulus {
  /** What it is: 'bang', 'scream', 'shove', 'player.film', anything. Rules match it by kind or tag. */
  kind: string;
  x: number;
  y: number;
  z: number;
  /** Who set it off (record), BEHAVIOUR_PLAYER for the player, or -1. */
  from?: number;
  /** Who it was done to (record), BEHAVIOUR_PLAYER, or -1. They always perceive it. */
  target?: number;
  /** How far it's heard, a shout being 1 (default 0.6; 0: silent). */
  loud?: number;
  /** How far it can be seen (m, default 20; 0: only heard). */
  seen?: number;
  /** How threatening, 0..1 (default 0). */
  danger?: number;
  /** Tags rules can match with '#tag' ('loud', 'danger', 'spectacle', 'camera', 'alarm'...). */
  tags?: readonly string[];
  /** Seconds it goes on (default 0: a moment). Anyone who comes into range meanwhile notices it too. */
  lasts?: number;
  /** Everyone (with a body) perceives it, on any floor, as heard clearly: a fire alarm, a tannoy. */
  everyone?: boolean;
  /**
   * Overhead (a plane, fireworks): everyone outdoors sees and hears it, however far away; nobody
   * indoors does. `distance` is measured on the ground from (x, z).
   */
  sky?: boolean;
}

/** Who a rule applies to: an expression, or these (all must hold). */
export interface WhoDef {
  /** Their record's role starts with one of these ('visitor', 'staff'). */
  role?: string | readonly string[];
  notRole?: string | readonly string[];
  /** Has authority (0.7 or more). */
  staff?: boolean;
  /** Within this many metres of it. */
  within?: number;
  /** Must have seen it / heard it. */
  sees?: boolean;
  hears?: boolean;
  /** Only the one it was done to (or not them). */
  target?: boolean;
  seated?: boolean;
  /** People in an event (or held by something else) too. Default false. */
  inEvent?: boolean;
  /** An expression that must be true. */
  if?: string;
}

/** A step: 'flee 12 run', or { flee: 12 }, or { flee: { distance: 12, run: true }, for: 10 }. */
export type StepDef = string | Record<string, unknown>;
/** What they do: steps in order, or a weighted pick among options. */
export type DoDef = string | readonly StepDef[] | { pick: ReadonlyArray<{ weight?: number | string; if?: string; do: string | readonly StepDef[] }> };

export interface BehaviourDef {
  id: string;
  /** Stimulus kinds ('bang'), tags ('#danger'), or '*' for anything. */
  on: string | readonly string[];
  who?: string | WhoDef;
  /** Chance of acting, given they're among `who`: a number or an expression. Default 1. */
  chance?: number | string;
  /** Mood changes for everyone among `who` who perceives it (acting or not): '+0.5 * danger'. */
  mood?: Partial<Record<Mood, number | string>>;
  do: DoDef;
  /** A reaction with a higher priority interrupts a lower one. Default 1. */
  priority?: number;
  /** Not the same rule again for the same person within this many seconds. Default 20. */
  cooldown?: number;
  /** Reaction time (s): a number or [min, max]. Default [0.25, 0.7], plus 0.02 s a metre. */
  delay?: number | readonly [number, number];
  /** At most this many people act on one stimulus (the nearest first). */
  max?: number;
  /** A reaction is cut short after this long (s), whatever step it's on. Default 120. */
  maxSeconds?: number;
  /** What it's for, in words (shown when explaining). */
  note?: string;
}

export type Mood = 'fear' | 'anger' | 'excitement';
const MOODS: readonly Mood[] = ['fear', 'anger', 'excitement'];
/** Half-life of each mood (s). */
export const MOOD_HALF_LIFE: Record<Mood, number> = { fear: 30, anger: 45, excitement: 20 };

/** The names an expression may use. */
export const BEHAVIOUR_NAMES = [
  'patience',
  'boldness',
  'politeness',
  'curiosity',
  'conformity',
  'temperament',
  'fear',
  'anger',
  'excitement',
  'distance',
  'loud',
  'danger',
  'hears',
  'sees',
  'authority',
  'staff',
  'seated',
  'target',
  'friend',
  'enemy',
  'opinion',
  'random',
  'hour',
] as const;

const NAME_HELP: Record<(typeof BEHAVIOUR_NAMES)[number], string> = {
  patience: 'temperament, 0..1',
  boldness: 'temperament, 0..1',
  politeness: 'temperament, 0..1',
  curiosity: 'temperament, 0..1',
  conformity: 'temperament, 0..1',
  temperament: 'temperament (hot-headed 1, even-tempered 0), 0..1',
  fear: 'mood now, 0..1',
  anger: 'mood now, 0..1',
  excitement: 'mood now, 0..1',
  distance: 'metres from it',
  loud: 'how loud it is to them (0 not heard .. its loudness, halved if muffled)',
  danger: "the stimulus's danger, 0..1",
  hears: '1 heard clearly, 0.5 muffled, 0 not',
  sees: '1 if they can see it',
  authority: '0..1 (staff 0.7 or more)',
  staff: '1 if authority is 0.7 or more',
  seated: '1 if sitting down',
  target: '1 if it was done to them',
  friend: '1 if a friend of whoever set it off',
  enemy: 'if they have fallen out with whoever set it off',
  opinion: 'what they think of the player, -1..1',
  random: 'a fresh random number 0..1',
  hour: 'time of day, 0..24',
};

/** Every verb: what it does and its parameters (in the order a step string gives them). */
export const BEHAVIOUR_VERBS: Record<string, { about: string; params: ReadonlyArray<readonly [string, string, unknown]> }> = {
  look: { about: 'turn their head to it (keep going)', params: [['seconds', 'how long', 2]] },
  freeze: { about: 'stop dead, facing it (startled)', params: [['seconds', 'how long', 1]] },
  watch: { about: 'stop where they are and watch it', params: [['seconds', 'how long', 10]] },
  approach: { about: 'walk over and watch it from a distance', params: [['distance', 'metres from it', 4], ['seconds', 'how long to watch', 10], ['run', 'run there', false]] },
  runTo: { about: 'run to it', params: [['distance', 'metres from it', 2]] },
  flee: { about: 'get away from it, out of its sight if they can', params: [['distance', 'metres', 12], ['run', 'run', true]] },
  hide: { about: 'get out of its sight (round a corner, into a room) and stay there', params: [['distance', 'metres, at most', 18], ['seconds', 'how long to stay', 20]] },
  cower: { about: 'crouch, arms over the head', params: [['seconds', 'how long', 6]] },
  fight: { about: 'go to whoever set it off and shove them', params: [['hits', 'how many shoves', 1]] },
  follow: { about: 'follow whoever set it off (the player too)', params: [['seconds', 'how long', 20], ['distance', 'how close', 1.5]] },
  film: { about: 'stop and film it with their phone', params: [['seconds', 'how long', 8]] },
  call: { about: 'phone someone (phone to the ear)', params: [['seconds', 'how long', 6], ['words', 'what they say first', '']] },
  say: { about: 'say something: words, or a line kind from speech.ts', params: [['words', 'words or a line kind', 'What was that?'], ['loud', 'shout it', false]] },
  gesture: { about: 'play an animation (keep going): any gesture name, yours too', params: [['name', 'gesture', 'wave'], ['seconds', 'how long', 3]] },
  emit: { about: 'set off another stimulus where they are (a scream: panic spreads)', params: [['kind', 'its kind', 'scream'], ['loud', 'how loud', 0.7], ['danger', 'how dangerous', 0.3], ['tags', "tags, joined by '+'", '']] },
  mood: { about: 'change how they feel (fear=+0.3 anger=-0.2)', params: [] },
  goTo: { about: 'go to somewhere in a place (its id), e.g. out to the yard', params: [['place', 'place id', ''], ['run', 'run', false], ['seconds', 'give up after', 300]] },
  wait: { about: 'stand still', params: [['seconds', 'how long', 2], ['together', 'count from when it was set off, not from now: everyone goes at once (an all-clear)', false]] },
  resume: { about: 'go back to what they were doing (every reaction ends with this anyway)', params: [] },
};

/** A step, parsed. */
interface Step {
  verb: string;
  args: Record<string, string | number | boolean>;
}

interface Option {
  weight: Compiled;
  cond: Compiled | null;
  steps: Step[];
}

interface Rule {
  def: BehaviourDef;
  id: string;
  on: string[];
  who: (env: Record<string, number>, ctx: PerceiveCtx) => boolean;
  inEvent: boolean;
  chance: Compiled;
  mood: Array<[Mood, Compiled, boolean]>;
  options: Option[];
  priority: number;
  cooldown: number;
  delay: [number, number];
  max: number;
  maxSeconds: number;
  /** Started by act() with takeOver: may move someone their schedule is holding (not an event's). */
  takeOver?: boolean;
}

interface PerceiveCtx {
  r: number;
  role: string;
  dist: number;
  hears: number;
  sees: boolean;
  target: boolean;
  seated: boolean;
}

interface Live extends Stimulus {
  id: number;
  t: number;
  until: number;
  reacted: Set<number>;
}

interface Active {
  rule: Rule;
  stim: Live;
  steps: Step[];
  k: number;
  stepStart: number;
  started: boolean;
  /** Per-step working state. */
  s: { until?: number; spot?: Vec3; next?: number; hits?: number; phase?: number };
  priority: number;
  begun: number;
}

/** What the engine gives behaviours besides the natives. */
export interface BehaviourHost {
  /** In an event, or held by something other than a behaviour: leave alone. */
  busy(r: number): boolean;
  /** What r thinks of the player, -1..1. */
  opinion(r: number): number;
}

const num = (v: unknown, d: number) => (typeof v === 'number' ? v : typeof v === 'string' && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : v === 'true' || v === 'yes' ? true : v === 'false' || v === 'no' ? false : d);

/** Parses one step: 'flee 12 run', "say 'Watch out!' loud", 'gesture wave 3', { flee: 12 }. */
export function parseStep(def: StepDef): Step {
  if (typeof def === 'string') {
    const toks = def.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
    const verb = toks.shift() ?? '';
    const spec = BEHAVIOUR_VERBS[verb];
    if (!spec) throw new ExprError(`unknown step '${verb}' (steps: ${Object.keys(BEHAVIOUR_VERBS).join(', ')})`);
    const args: Step['args'] = {};
    let pos = 0;
    for (const t of toks) {
      const eq = /^([A-Za-z]+)=(.*)$/.exec(t);
      if (eq) {
        args[eq[1]!] = unquote(eq[2]!);
        continue;
      }
      // A bare word naming a true/false parameter ('run', 'loud') switches it on.
      const flag = spec.params.find((p) => typeof p[2] === 'boolean' && p[0] === t);
      if (flag) {
        args[flag[0]] = true;
        continue;
      }
      const p = spec.params.filter((q) => typeof q[2] !== 'boolean')[pos++];
      if (!p) throw new ExprError(`'${verb}' takes ${spec.params.length ? spec.params.map((q) => q[0]).join(', ') : 'nothing'}: too many values in '${def}'`);
      args[p[0]] = typeof p[2] === 'number' ? num(unquote(t), NaN) : unquote(t);
      if (typeof p[2] === 'number' && Number.isNaN(args[p[0]] as number)) throw new ExprError(`'${verb}': ${p[0]} must be a number in '${def}'`);
    }
    return { verb, args };
  }
  const keys = Object.keys(def).filter((k) => k !== 'for');
  if (keys.length !== 1 || !BEHAVIOUR_VERBS[keys[0]!]) throw new ExprError(`a step is one of ${Object.keys(BEHAVIOUR_VERBS).join(', ')} (plus 'for'), got ${JSON.stringify(def)}`);
  const verb = keys[0]!;
  const v = def[verb];
  const spec = BEHAVIOUR_VERBS[verb]!;
  const args: Step['args'] = {};
  if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (verb !== 'mood' && !spec.params.some((p) => p[0] === k)) throw new ExprError(`'${verb}' has no '${k}' (has: ${spec.params.map((p) => p[0]).join(', ') || 'nothing'})`);
      args[k] = x as string | number | boolean;
    }
  } else if (v !== true && v !== undefined && spec.params[0]) args[spec.params[0][0]] = v as string | number;
  if (def.for !== undefined) args.seconds = num(def.for, 0);
  return { verb, args };
}

function unquote(t: string): string {
  return /^(['"]).*\1$/.test(t) ? t.slice(1, -1) : t;
}

function parseSteps(d: string | readonly StepDef[]): Step[] {
  const list = typeof d === 'string' ? splitSteps(d) : d;
  const steps = list.map(parseStep);
  if (!steps.length) throw new ExprError('needs at least one step');
  return steps;
}

/** Splits 'freeze 1, say "Hi, you", flee' on commas outside quotes. */
function splitSteps(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = '';
  for (const c of s) {
    if (q) {
      if (c === q) q = '';
      cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === ',') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const roles = (v: string | readonly string[] | undefined) => (v === undefined ? null : typeof v === 'string' ? [v] : [...v]);

/** Compiles a rule, or throws an error saying what's wrong with it. */
export function compileBehaviour(def: BehaviourDef): Rule {
  if (!def || typeof def !== 'object') throw new ExprError('a behaviour is an object: { id, on, do, ... }');
  const known = ['id', 'on', 'who', 'chance', 'mood', 'do', 'priority', 'cooldown', 'delay', 'max', 'maxSeconds', 'note'];
  for (const k of Object.keys(def)) if (!known.includes(k)) throw new ExprError(`unknown field '${k}' (fields: ${known.join(', ')})`);
  if (!def.id || typeof def.id !== 'string') throw new ExprError("needs an 'id' (a name for it)");
  if (!def.on || (typeof def.on !== 'string' && !Array.isArray(def.on))) throw new ExprError("needs 'on': a stimulus kind ('bang'), a tag ('#danger'), '*', or a list of them");
  if (def.do === undefined) throw new ExprError("needs 'do': what they do, e.g. 'flee 12, cower 5'");
  const names = BEHAVIOUR_NAMES as readonly string[];
  // Who.
  let whoFn: Rule['who'] = () => true;
  let inEvent = false;
  if (typeof def.who === 'string') {
    const f = compile(def.who, names);
    whoFn = (env) => f(env) !== 0;
  } else if (def.who) {
    const w = def.who;
    const okKeys = ['role', 'notRole', 'staff', 'within', 'sees', 'hears', 'target', 'seated', 'inEvent', 'if'];
    for (const k of Object.keys(w)) if (!okKeys.includes(k)) throw new ExprError(`'who' has no '${k}' (has: ${okKeys.join(', ')})`);
    const inRoles = roles(w.role);
    const outRoles = roles(w.notRole);
    const cond = w.if ? compile(w.if, names) : null;
    inEvent = !!w.inEvent;
    whoFn = (env, c) =>
      (!inRoles || inRoles.some((x) => c.role.startsWith(x))) &&
      (!outRoles || !outRoles.some((x) => c.role.startsWith(x))) &&
      (w.staff === undefined || (env.staff === 1) === w.staff) &&
      (w.within === undefined || c.dist <= w.within) &&
      (w.sees === undefined || c.sees === w.sees) &&
      (w.hears === undefined || c.hears > 0 === w.hears) &&
      (w.target === undefined || c.target === w.target) &&
      (w.seated === undefined || c.seated === w.seated) &&
      (!cond || cond(env) !== 0);
  }
  // What they do.
  const options: Option[] = [];
  const d = def.do;
  if (typeof d === 'object' && !Array.isArray(d) && 'pick' in d) {
    for (const o of (d as { pick: ReadonlyArray<{ weight?: number | string; if?: string; do: string | readonly StepDef[] }> }).pick) {
      options.push({ weight: compile(o.weight ?? 1, names), cond: o.if ? compile(o.if, names) : null, steps: parseSteps(o.do) });
    }
    if (!options.length) throw new ExprError("'pick' needs at least one option: { weight, if?, do }");
  } else options.push({ weight: () => 1, cond: null, steps: parseSteps(d as string | readonly StepDef[]) });
  // Mood.
  const mood: Rule['mood'] = [];
  for (const [k, v] of Object.entries(def.mood ?? {})) {
    if (!MOODS.includes(k as Mood)) throw new ExprError(`unknown mood '${k}' (moods: ${MOODS.join(', ')})`);
    const s = String(v).trim();
    // '+0.4' and '-0.2' change it; '=0.5' or a bare number set it... a bare number adds, like '+'.
    const set = s.startsWith('=');
    mood.push([k as Mood, compile(set ? s.slice(1) : s.replace(/^\+/, ''), names), set]);
  }
  const dl = def.delay;
  return {
    def,
    id: def.id,
    on: typeof def.on === 'string' ? [def.on] : [...def.on],
    who: whoFn,
    inEvent,
    chance: compile(def.chance ?? 1, names),
    mood,
    options,
    priority: def.priority ?? 1,
    cooldown: def.cooldown ?? 20,
    delay: typeof dl === 'number' ? [dl, dl] : dl ? [dl[0], dl[1]] : [0.25, 0.7],
    max: def.max ?? Infinity,
    maxSeconds: def.maxSeconds ?? 120,
  };
}

/** The whole rule language, in words: for a person or an AI agent writing rules. */
export function describeBehaviours(): string {
  const lines = [
    'A behaviour: { id, on, who?, chance?, mood?, do, priority?, cooldown?, delay?, max?, maxSeconds?, note? }',
    "  on: stimulus kinds ('bang'), tags ('#danger'), '*'",
    "  who: an expression, or { role, notRole, staff, within, sees, hears, target, seated, inEvent, if }",
    "  chance: number or expression; mood: { fear: '+0.5 * danger' } for everyone among who who perceives it",
    "  do: 'step, step, ...' | [steps] | { pick: [{ weight, if?, do }] }",
    '',
    'Expression names:',
    ...BEHAVIOUR_NAMES.map((n) => `  ${n}: ${NAME_HELP[n]}`),
    '  functions: min(a,b) max(a,b) clamp(x,lo,hi) abs(x); and or not; < > <= >= == !=',
    '',
    'Steps (a string "verb values key=value", or { verb: value } / { verb: { key: value } }, plus for: seconds):',
    ...Object.entries(BEHAVIOUR_VERBS).map(([v, s]) => `  ${v} ${s.params.map((p) => `${p[0]}${p[2] !== '' ? `=${String(p[2])}` : ''}`).join(' ')}: ${s.about}`),
    '',
    `Gestures: ${GESTURES.slice(1).join(', ')} (and any added with defineGesture)`,
    `Line kinds for say: ${Object.keys(LINES).join(', ')}`,
  ];
  return lines.join('\n');
}

export class Behaviours {
  private readonly rules: Rule[] = [];
  private queue: Live[] = [];
  private lasting: Live[] = [];
  private pending: Array<{ at: number; r: number; rule: Rule; stim: Live; steps: Step[] }> = [];
  private readonly active = new Map<number, Active>();
  private readonly cooldowns = new Map<string, number>();
  private readonly mood = new Map<number, { fear: number; anger: number; excitement: number; t: number }>();
  private readonly why = new Map<number, { t: number; text: string }>();
  private nextId = 0;
  private lastLasting = -Infinity;
  private readonly env: Record<string, number> = {};
  private readonly p = new Float64Array(3);
  readonly stats = { stimuli: 0, perceived: 0, reactions: 0 };

  constructor(
    private readonly rng: Rng,
    private readonly host: BehaviourHost,
  ) {}

  /** The rules in use, by id. */
  get ids(): string[] {
    return this.rules.map((r) => r.id);
  }

  /**
   * Adds rules (an object, a list, or JSON text); one with an id already in use replaces it.
   * Returns the ids added and, for each rule that couldn't be, what's wrong with it.
   */
  add(defs: BehaviourDef | readonly BehaviourDef[] | string): { added: string[]; errors: string[] } {
    let list: unknown;
    try {
      list = typeof defs === 'string' ? JSON.parse(defs) : defs;
    } catch (e) {
      return { added: [], errors: [`not valid JSON: ${(e as Error).message}`] };
    }
    const arr = (Array.isArray(list) ? list : [list]) as BehaviourDef[];
    const added: string[] = [];
    const errors: string[] = [];
    for (const def of arr) {
      try {
        const rule = compileBehaviour(def);
        this.remove(rule.id);
        this.rules.push(rule);
        this.rules.sort((a, b) => b.priority - a.priority);
        added.push(rule.id);
      } catch (e) {
        errors.push(`${(def as { id?: string })?.id ?? '(no id)'}: ${(e as Error).message}`);
      }
    }
    return { added, errors };
  }

  /** Adds a ready-made pack (see BEHAVIOUR_PACKS). */
  use(pack: keyof typeof BEHAVIOUR_PACKS | string): { added: string[]; errors: string[] } {
    const defs = BEHAVIOUR_PACKS[pack];
    if (!defs) return { added: [], errors: [`no pack '${pack}' (packs: ${Object.keys(BEHAVIOUR_PACKS).join(', ')})`] };
    return this.add(defs);
  }

  remove(id: string): boolean {
    const k = this.rules.findIndex((r) => r.id === id);
    if (k < 0) return false;
    this.rules.splice(k, 1);
    return true;
  }

  /** Something happened (at clock time t): perceived next step. */
  emit(s: Stimulus, t = this.nowT): void {
    this.nowT = Math.max(this.nowT, t);
    const live: Live = { ...s, id: this.nextId++, t, until: t + (s.lasts ?? 0), reacted: new Set() };
    this.queue.push(live);
    this.stats.stimuli++;
  }
  private nowT = 0;

  /** Whether r has felt anything lately (moodOf is all zeros if not). */
  hasMood(r: number): boolean {
    return this.mood.has(r);
  }

  /** Mood now (decayed), 0..1 each. */
  moodOf(r: number, t = this.nowT): { fear: number; anger: number; excitement: number } {
    const m = this.mood.get(r);
    if (!m) return { fear: 0, anger: 0, excitement: 0 };
    const dt = t - m.t;
    return {
      fear: m.fear * 0.5 ** (dt / MOOD_HALF_LIFE.fear),
      anger: m.anger * 0.5 ** (dt / MOOD_HALF_LIFE.anger),
      excitement: m.excitement * 0.5 ** (dt / MOOD_HALF_LIFE.excitement),
    };
  }

  private setMood(r: number, mood: Mood, v: number, t: number): void {
    const now = this.moodOf(r, t);
    now[mood] = Math.min(1, Math.max(0, v));
    this.mood.set(r, { ...now, t });
  }

  /** Changes r's mood by `d` (kept within 0..1). */
  feel(r: number, mood: Mood, d: number, t = this.nowT): void {
    if (!d) return;
    this.setMood(r, mood, this.moodOf(r, t)[mood] + d, t);
  }

  /**
   * Starts a reaction for r now with these steps (the same verbs as a rule's `do`), about someone
   * (`about.from`: a record, or BEHAVIOUR_PLAYER) or a point: for systems that decide for
   * themselves when and how people react (src/social/agitation.ts). `why` is what explain()
   * says. False if r has no body, is busy with something else (an event), or is already doing
   * something at least as pressing. With `takeOver`, someone their schedule is holding (sat
   * down, waiting) counts as free: the caller has checked they're not in an event. They stay
   * where their schedule put them for steps that don't move them; one that moves them ends that
   * part of their day (they get up and go).
   */
  act(w: EventWorld, r: number, steps: string, about: { from: number; x: number; y: number; z: number; kind?: string }, opts: { id: string; priority?: number; why?: string; maxSeconds?: number; takeOver?: boolean }): boolean {
    const key = `${opts.id}|${opts.priority ?? 2}|${opts.maxSeconds ?? 60}|${opts.takeOver ? 1 : 0}|${steps}`;
    let rule = this.acts.get(key);
    if (!rule) {
      rule = compileBehaviour({ id: opts.id, on: about.kind ?? opts.id, do: steps, priority: opts.priority ?? 2, maxSeconds: opts.maxSeconds ?? 60 });
      rule.takeOver = !!opts.takeOver;
      if (this.acts.size > 400) this.acts.clear();
      this.acts.set(key, rule);
    }
    if (!w.hasBody(r) || (!rule.takeOver && this.host.busy(r))) return false;
    const cur = this.active.get(r);
    if (cur && cur.priority >= rule.priority) return false;
    const t = w.time;
    const stim: Live = { kind: about.kind ?? opts.id, x: about.x, y: about.y, z: about.z, from: about.from, id: this.nextId++, t, until: t, reacted: new Set() };
    if (opts.why) this.why.set(r, { t, text: opts.why });
    this.begin(w, r, rule, stim, rule.options[0]!.steps);
    return this.active.has(r);
  }
  private readonly acts = new Map<string, Rule>();

  /** Why r did what they last did (within `within` seconds), or null. */
  explain(r: number, within = 15): string | null {
    const w = this.why.get(r);
    return w && this.nowT - w.t <= within ? w.text : null;
  }

  /** True while r is reacting to something. */
  reacting(r: number): boolean {
    return this.active.has(r);
  }

  /** Stops everyone's reactions (the clock jumped): they go back to their schedules. */
  stopAll(w: EventWorld): void {
    for (const r of this.active.keys()) this.finish(w, r);
    this.pending = [];
    this.queue = [];
    this.lasting = [];
  }

  /** Perceives what happened, starts reactions, runs them. Call every tick. */
  step(w: EventWorld): void {
    const t = w.time;
    this.nowT = t;
    if (this.queue.length) {
      const q = this.queue;
      this.queue = [];
      for (const s of q) {
        this.perceive(w, s);
        if (s.until > t) this.lasting.push(s);
      }
    }
    // Things that go on: newcomers notice them, once a second.
    if (this.lasting.length && t - this.lastLasting >= 1) {
      this.lastLasting = t;
      this.lasting = this.lasting.filter((s) => s.until > t);
      for (const s of this.lasting) this.perceive(w, s);
    }
    if (this.pending.length) {
      const due = this.pending.filter((p) => p.at <= t);
      if (due.length) {
        this.pending = this.pending.filter((p) => p.at > t);
        for (const d of due) this.begin(w, d.r, d.rule, d.stim, d.steps);
      }
    }
    for (const [r, a] of this.active) this.run(w, r, a);
  }

  /**
   * Who would react to `s` now, and how, without anything happening (no moods, cooldowns or
   * reactions; its own random stream): for trying rules out before setting something off.
   */
  preview(w: EventWorld, s: Stimulus): { perceived: number; byRule: Record<string, number>; examples: string[] } {
    const rows: Array<{ r: number; rule: string; text: string }> = [];
    const live: Live = { ...s, id: -1, t: w.time, until: w.time, reacted: new Set() };
    const perceived = this.perceive(w, live, rows);
    const byRule: Record<string, number> = {};
    for (const x of rows) byRule[x.rule] = (byRule[x.rule] ?? 0) + 1;
    return { perceived, byRule, examples: rows.slice(0, 6).map((x) => `${w.records[x.r]?.name ?? x.r}: ${x.rule}: ${x.text}`) };
  }
  private previewRng: Rng | null = null;

  /** Who perceives `s` and reacts; with `dry`, only collects who would (see preview). Returns how many perceived it. */
  private perceive(w: EventWorld, s: Live, dry?: Array<{ r: number; rule: string; text: string }>): number {
    if (!this.rules.length) return 0;
    const rng = dry ? (this.previewRng ??= this.rng.fork('preview')) : this.rng;
    const rules = this.rules.filter((r) => r.on.some((o) => o === '*' || o === s.kind || (o.startsWith('#') && s.tags?.includes(o.slice(1)))));
    if (!rules.length) return 0;
    const t = w.time;
    const loud = s.loud ?? 0.6;
    const seen = s.seen ?? 20;
    const radius = Math.max(30 * loud, seen, 2);
    // Everyone in range who notices it, nearest first.
    const cands: Array<{ r: number; d: number; hears: number; sees: boolean }> = [];
    if (s.everyone || s.sky) {
      for (let r = 0; r < w.records.length; r++) {
        if (r === s.from || s.reacted.has(r) || !w.hasBody(r)) continue;
        w.positionOf(r, this.p);
        if (s.sky) {
          if (w.outdoors(this.p[0]!, this.p[1]!, this.p[2]!)) cands.push({ r, d: Math.hypot(this.p[0]! - s.x, this.p[2]! - s.z), hears: 1, sees: true });
        } else cands.push({ r, d: Math.hypot(this.p[0]! - s.x, this.p[1]! - s.y, this.p[2]! - s.z), hears: 1, sees: false });
      }
    } else w.forEachNear(s.x, s.y, s.z, radius, (r) => {
      if (r === s.from || s.reacted.has(r) || !w.hasBody(r)) return;
      w.positionOf(r, this.p);
      const d = Math.hypot(this.p[0]! - s.x, this.p[2]! - s.z);
      const target = r === s.target;
      const h = loud > 0 ? w.hearsAt(s.x, s.y, s.z, r, loud) : 'no';
      const hears = h === 'clear' ? 1 : h === 'muffled' ? 0.5 : 0;
      const sees = seen > 0 && d <= seen && w.sees(r, s.x, s.y, s.z, seen);
      if (!target && !hears && !sees) return;
      cands.push({ r, d, hears, sees });
    });
    cands.sort((a, b) => a.d - b.d || a.r - b.r);
    const used = new Map<Rule, number>();
    const env = this.env;
    const hour = (t / 3600) % 24;
    for (const c of cands) {
      const r = c.r;
      if (!dry) {
        s.reacted.add(r);
        this.stats.perceived++;
      }
      const rec = w.records[r]!;
      const p = w.personality(r);
      const m = this.moodOf(r, t);
      const auth = w.authority(r);
      const rel = s.from !== undefined && s.from >= 0 ? w.relation(r, s.from) : 0;
      env.patience = p.patience;
      env.boldness = p.boldness;
      env.politeness = p.politeness;
      env.curiosity = p.curiosity;
      env.conformity = p.conformity;
      env.temperament = p.temperament;
      env.fear = m.fear;
      env.anger = m.anger;
      env.excitement = m.excitement;
      env.distance = c.d;
      env.loud = loud * c.hears;
      env.danger = s.danger ?? 0;
      env.hears = c.hears;
      env.sees = c.sees ? 1 : 0;
      env.authority = auth;
      env.staff = auth >= 0.7 ? 1 : 0;
      env.seated = w.isSeated(r) ? 1 : 0;
      env.target = r === s.target ? 1 : 0;
      env.friend = rel >= 0.4 ? 1 : 0;
      env.enemy = rel <= -0.5 ? 1 : 0;
      env.opinion = this.host.opinion(r);
      env.hour = hour;
      const ctx: PerceiveCtx = { r, role: rec.role, dist: c.d, hears: c.hears, sees: c.sees, target: r === s.target, seated: env.seated === 1 };
      const busy = this.host.busy(r);
      let acted = false;
      const feltNow = this.moodOf(r, t);
      for (const rule of rules) {
        if (busy && !rule.inEvent) continue;
        env.random = rng.next();
        if (!rule.who(env, ctx)) continue;
        // How it makes them feel (everyone among who, acting or not).
        for (const [mood, f, set] of rule.mood) {
          feltNow[mood] = Math.min(1, Math.max(0, set ? f(env) : feltNow[mood] + f(env)));
          if (!dry) this.setMood(r, mood, feltNow[mood], t);
          env[mood] = feltNow[mood];
        }
        if (acted) continue;
        if ((used.get(rule) ?? 0) >= rule.max) continue;
        const key = `${rule.id}:${r}`;
        if (t < (this.cooldowns.get(key) ?? -Infinity)) continue;
        env.random = rng.next();
        if (rng.next() >= rule.chance(env)) continue;
        const steps = this.choose(rule, env, rng);
        if (!steps) continue;
        // Something more pressing already under way: leave them to it.
        const cur = this.active.get(r);
        if (cur && cur.priority >= rule.priority) continue;
        acted = true;
        used.set(rule, (used.get(rule) ?? 0) + 1);
        if (dry) {
          dry.push({ r, rule: rule.id, text: steps.map(stepText).join(', ') });
          continue;
        }
        this.cooldowns.set(key, t + rule.cooldown);
        const delay = this.rng.range(rule.delay[0], rule.delay[1]) + 0.02 * c.d;
        const how = `${c.sees ? 'saw' : c.hears === 1 ? 'heard' : c.hears ? 'heard (muffled)' : 'felt'} ${s.kind} ${c.d.toFixed(0)} m away`;
        const mood = this.moodOf(r, t);
        const feel = (['fear', 'anger', 'excitement'] as const)
          .filter((k) => mood[k] > 0.2)
          .map((k) => `${k} ${mood[k].toFixed(2)}`)
          .join(', ');
        this.why.set(r, { t, text: `${how}${feel ? ` (${feel})` : ''} → ${rule.id}: ${steps.map(stepText).join(', ')}` });
        this.pending.push({ at: t + delay, r, rule, stim: s, steps });
      }
    }
    return cands.length;
  }

  private choose(rule: Rule, env: Record<string, number>, rng: Rng = this.rng): Step[] | null {
    const ok = rule.options.filter((o) => !o.cond || o.cond(env) !== 0);
    if (!ok.length) return null;
    if (ok.length === 1) return ok[0]!.steps;
    const ws = ok.map((o) => Math.max(0, o.weight(env)));
    const sum = ws.reduce((a, b) => a + b, 0);
    if (sum <= 0) return null;
    let u = rng.next() * sum;
    for (let k = 0; k < ok.length; k++) {
      u -= ws[k]!;
      if (u <= 0) return ok[k]!.steps;
    }
    return ok[ok.length - 1]!.steps;
  }

  private begin(w: EventWorld, r: number, rule: Rule, stim: Live, steps: Step[]): void {
    if (!w.hasBody(r)) return;
    const cur = this.active.get(r);
    if (cur) {
      if (cur.priority >= rule.priority) return;
      this.finish(w, r);
    }
    if (this.host.busy(r) && !rule.inEvent && !rule.takeOver) return;
    this.stats.reactions++;
    this.active.set(r, { rule, stim, steps, k: 0, stepStart: w.time, started: false, s: {}, priority: rule.priority, begun: w.time });
  }

  /** Ends r's reaction: back to their schedule. */
  private finish(w: EventWorld, r: number): void {
    const a = this.active.get(r);
    this.active.delete(r);
    if (a && w.isHeld(r) && this.held.has(r)) w.release(r);
    this.held.delete(r);
  }
  /** People a behaviour is holding (so it can let them go, and nobody else's holds are touched). */
  private readonly held = new Set<number>();

  /** True if r is being held by a behaviour (not by an event). */
  holds(r: number): boolean {
    return this.held.has(r);
  }

  private run(w: EventWorld, r: number, a: Active): void {
    const t = w.time;
    if (!w.hasBody(r) || t - a.begun > a.rule.maxSeconds || (this.host.busy(r) && !this.held.has(r) && !a.rule.inEvent && !a.rule.takeOver)) {
      this.finish(w, r);
      return;
    }
    // Steps that take no time run straight on, a few at most a tick.
    for (let guard = 0; guard < 6; guard++) {
      const step = a.steps[a.k];
      if (!step) {
        this.finish(w, r);
        return;
      }
      if (!a.started) {
        a.started = true;
        a.stepStart = t;
        a.s = {};
        this.startStep(w, r, a, step);
      }
      if (!this.stepDone(w, r, a, step)) return;
      a.k++;
      a.started = false;
    }
  }

  /** Where the stimulus is now (someone it came from may have moved). */
  private source(w: EventWorld, a: Active): Vec3 {
    const s = a.stim;
    if (s.from === BEHAVIOUR_PLAYER && w.viewer) return { x: w.viewer.x, y: w.viewer.y, z: w.viewer.z };
    if (s.from !== undefined && s.from >= 0 && w.hasBody(s.from)) {
      w.positionOf(s.from, this.p);
      return { x: this.p[0]!, y: this.p[1]!, z: this.p[2]! };
    }
    return { x: s.x, y: s.y, z: s.z };
  }

  private here(w: EventWorld, r: number): Vec3 {
    w.positionOf(r, this.p);
    return { x: this.p[0]!, y: this.p[1]!, z: this.p[2]! };
  }

  /** Holds r at `spot` facing `face` (a behaviour's hold). */
  private hold(w: EventWorld, r: number, spot: Vec3, face: Vec3): void {
    if (w.isSeated(r)) w.standUp(r);
    const yaw = Math.atan2(-(face.x - spot.x), -(face.z - spot.z));
    if (w.goTo(r, spot, yaw)) this.held.add(r);
  }

  /** A walkable point about `d` m from `from`, away from `src`; out of its sight if possible. */
  private away(w: EventWorld, r: number, src: Vec3, d: number, hidden: boolean): Vec3 | null {
    const me = this.here(w, r);
    let dx = me.x - src.x;
    let dz = me.z - src.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.1) {
      const a0 = this.rng.range(0, Math.PI * 2);
      dx = Math.cos(a0);
      dz = Math.sin(a0);
    } else {
      dx /= len;
      dz /= len;
    }
    const o = new Float64Array(3);
    let best: Vec3 | null = null;
    let bestScore = -Infinity;
    for (const turn of [0, 0.5, -0.5, 1, -1, 1.5, -1.5]) {
      for (const f of [1, 0.7, 0.45]) {
        const c = Math.cos(turn);
        const sn = Math.sin(turn);
        const ux = dx * c - dz * sn;
        const uz = dx * sn + dz * c;
        const x = me.x + ux * d * f;
        const z = me.z + uz * d * f;
        if (!w.walkableNear(x, me.y, z, 1.2, o) || Math.abs(o[1]! - me.y) > 1) continue;
        const far = Math.hypot(o[0]! - src.x, o[2]! - src.z);
        const out = w.lineOfSight ? !w.lineOfSight(src.x, src.y, src.z, o[0]!, o[2]!) : false;
        const score = far + (out ? 8 : 0) - Math.abs(turn) * 2;
        if (hidden && !out && bestScore > 0) continue;
        if (score > bestScore) {
          bestScore = score;
          best = { x: o[0]!, y: o[1]!, z: o[2]! };
        }
      }
    }
    return best;
  }

  private startStep(w: EventWorld, r: number, a: Active, st: Step): void {
    const A = st.args;
    // Someone an event (or anything else) is holding: only what doesn't move them.
    if (this.host.busy(r) && !this.held.has(r) && !a.rule.takeOver && !['look', 'say', 'gesture', 'emit', 'mood', 'call', 'resume'].includes(st.verb)) {
      a.s.until = w.time;
      a.s.spot = undefined;
      a.s.hits = 0;
      return;
    }
    const src = this.source(w, a);
    const t = w.time;
    const secs = (d: number) => num(A.seconds, d);
    switch (st.verb) {
      case 'look':
        w.lookAt(r, src.x, src.z, secs(2), a.stim.kind === 'agitation');
        a.s.until = t + secs(2);
        break;
      case 'freeze':
      case 'watch':
      case 'wait': {
        const me = this.here(w, r);
        // (Someone their schedule is holding, taken over, is standing still already: they just look.)
        if (!w.isSeated(r) && !(a.rule.takeOver && w.isHeld(r) && !this.held.has(r))) this.hold(w, r, me, st.verb === 'wait' ? { x: me.x, y: me.y, z: me.z - 1 } : src);
        else w.lookAt(r, src.x, src.z, secs(1), a.stim.kind === 'agitation');
        a.s.until = st.verb === 'wait' && bool(A.together, false) ? Math.max(t, a.stim.t + secs(2)) : t + secs(st.verb === 'freeze' ? 1 : st.verb === 'watch' ? 10 : 2);
        break;
      }
      case 'approach':
      case 'runTo': {
        const me = this.here(w, r);
        const d = num(A.distance, st.verb === 'runTo' ? 2 : 4);
        const dx = me.x - src.x;
        const dz = me.z - src.z;
        const len = Math.hypot(dx, dz) || 1;
        const o = new Float64Array(3);
        const spot = w.walkableNear(src.x + (dx / len) * d, src.y, src.z + (dz / len) * d, 1.5, o) ? { x: o[0]!, y: o[1]!, z: o[2]! } : me;
        this.hold(w, r, spot, src);
        if (st.verb === 'runTo' || bool(A.run, false)) w.hurry(r, 1.7, 25);
        a.s.spot = spot;
        a.s.until = t + 20;
        a.s.phase = 0;
        break;
      }
      case 'flee':
      case 'hide': {
        const spot = this.away(w, r, src, num(A.distance, st.verb === 'flee' ? 12 : 18), st.verb === 'hide');
        if (spot) {
          const me = this.here(w, r);
          this.hold(w, r, spot, { x: spot.x + (spot.x - me.x), y: spot.y, z: spot.z + (spot.z - me.z) });
          if (bool(A.run, st.verb === 'flee')) w.hurry(r, 1.7, 25);
        }
        a.s.spot = spot ?? undefined;
        a.s.until = t + 25;
        a.s.phase = 0;
        break;
      }
      case 'cower':
      case 'film': {
        const me = this.here(w, r);
        this.hold(w, r, me, src);
        w.gesture(r, st.verb === 'cower' ? 'cower' : 'phone', secs(st.verb === 'cower' ? 6 : 8));
        a.s.until = t + secs(st.verb === 'cower' ? 6 : 8);
        break;
      }
      case 'call': {
        w.gesture(r, 'callPhone', secs(6));
        const words = String(A.words ?? '');
        if (words) w.say(r, 'remark' as LineKind, undefined, words);
        a.s.until = t + secs(6);
        break;
      }
      case 'fight':
        a.s.hits = num(A.hits, 1);
        a.s.next = t;
        a.s.until = t + 15;
        break;
      case 'follow':
        a.s.until = t + secs(20);
        a.s.next = t;
        break;
      case 'say': {
        const words = String(A.words ?? 'What was that?');
        const loud = bool(A.loud, false);
        if ((LINES as Record<string, unknown>)[words]) w.say(r, words as LineKind);
        else w.say(r, (loud ? 'yell' : 'remark') as LineKind, undefined, words);
        break;
      }
      case 'gesture': {
        const name = String(A.name ?? 'wave');
        if (gestureIndex(name) > 0) w.gesture(r, name, secs(3));
        break;
      }
      case 'emit': {
        const me = this.here(w, r);
        const tags = String(A.tags ?? '')
          .split('+')
          .filter(Boolean);
        this.emit({ kind: String(A.kind ?? 'scream'), x: me.x, y: me.y, z: me.z, from: r, loud: num(A.loud, 0.7), danger: num(A.danger, 0.3), tags: tags.length ? tags : ['danger'] });
        break;
      }
      case 'mood':
        for (const m of MOODS) {
          if (A[m] === undefined) continue;
          const v = String(A[m]);
          const now = this.moodOf(r, t)[m];
          this.setMood(r, m, v.startsWith('=') ? num(v.slice(1), now) : now + num(v.replace(/^\+/, ''), 0), t);
        }
        break;
      case 'goTo': {
        // Somewhere in the place (not all on its entry point: an evacuation spreads out).
        const place = w.place(String(A.place ?? ''));
        const o = new Float64Array(3);
        const m = 1.5;
        const px = place ? this.rng.range(place.min.x + m, Math.max(place.min.x + m, place.max.x - m)) : 0;
        const pz = place ? this.rng.range(place.min.z + m, Math.max(place.min.z + m, place.max.z - m)) : 0;
        if (place && (w.walkableNear(px, place.min.y, pz, 2, o) || w.walkableNear(place.entry.x, place.entry.y, place.entry.z, 2, o))) {
          const spot = { x: o[0]!, y: o[1]!, z: o[2]! };
          this.hold(w, r, spot, { x: spot.x, y: spot.y, z: spot.z - 1 });
          if (bool(A.run, false)) w.hurry(r, 1.7, 60);
          a.s.spot = spot;
        }
        a.s.until = t + num(A.seconds, 300);
        break;
      }
      case 'resume':
        a.k = a.steps.length - 1;
        break;
    }
  }

  /** r has got to the step's spot (pinned there; not just still pinned where they were sitting). */
  private there(w: EventWorld, r: number, a: Active): boolean {
    if (w.time - a.stepStart < 0.5 || !w.arrived(r)) return false;
    if (!a.s.spot) return true;
    w.positionOf(r, this.p);
    return Math.hypot(this.p[0]! - a.s.spot.x, this.p[2]! - a.s.spot.z) < 2.5;
  }

  private stepDone(w: EventWorld, r: number, a: Active, st: Step): boolean {
    const t = w.time;
    const A = st.args;
    switch (st.verb) {
      case 'approach': {
        // Get there (or give up after 20 s), then watch for a while.
        if (a.s.phase === 0) {
          if (this.there(w, r, a) || t > a.s.until!) {
            a.s.phase = 1;
            a.s.until = t + num(A.seconds, 10);
          }
          return false;
        }
        return t >= a.s.until!;
      }
      case 'runTo':
      case 'flee':
        return !a.s.spot || this.there(w, r, a) || t > a.s.until!;
      case 'hide':
        if (a.s.phase === 0) {
          if (!a.s.spot || this.there(w, r, a) || t > a.s.until!) {
            a.s.phase = 1;
            a.s.until = t + num(A.seconds, 20);
          }
          return false;
        }
        return t >= a.s.until!;
      case 'goTo':
        return !a.s.spot || this.there(w, r, a) || t > a.s.until!;
      case 'fight': {
        const target = a.stim.from;
        if (target === undefined || target === -1 || a.s.hits! <= 0 || t > a.s.until!) return true;
        const me = this.here(w, r);
        const them = this.source(w, a);
        const d = Math.hypot(them.x - me.x, them.z - me.z);
        if (d > 1.15) {
          if (t >= a.s.next!) {
            a.s.next = t + 0.5;
            const dx = me.x - them.x;
            const dz = me.z - them.z;
            const len = Math.hypot(dx, dz) || 1;
            this.hold(w, r, { x: them.x + (dx / len) * 0.8, y: them.y, z: them.z + (dz / len) * 0.8 }, them);
            w.hurry(r, 1.4, 5);
          }
          return false;
        }
        if (t < a.s.next!) return false;
        a.s.next = t + 1.2;
        a.s.hits!--;
        w.gesture(r, 'shove', 1.2);
        const dx = them.x - me.x;
        const dz = them.z - me.z;
        if (target === BEHAVIOUR_PLAYER) w.pushPlayer?.(dx, dz, 0.9);
        else w.stagger(target, dx, dz, 0.8);
        return false;
      }
      case 'follow': {
        if (t >= a.s.until!) return true;
        if (t >= a.s.next!) {
          a.s.next = t + 0.5;
          const them = this.source(w, a);
          const me = this.here(w, r);
          const d = Math.hypot(them.x - me.x, them.z - me.z);
          const keep = num(A.distance, 1.5);
          if (d > keep + 0.5) {
            const k = (d - keep) / d;
            this.hold(w, r, { x: me.x + (them.x - me.x) * k, y: them.y, z: me.z + (them.z - me.z) * k }, them);
            if (d > 5) w.hurry(r, 1.5, 2);
          }
        }
        return false;
      }
      case 'say':
      case 'gesture':
      case 'emit':
      case 'mood':
      case 'resume':
        return true;
      default:
        return t >= (a.s.until ?? t);
    }
  }
}

function stepText(s: Step): string {
  const vals = Object.entries(s.args)
    .map(([k, v]) => (typeof v === 'boolean' ? (v ? k : '') : k === 'words' ? `"${v}"` : String(v)))
    .filter(Boolean);
  return [s.verb, ...vals].join(' ');
}

/** Ready-made rules to start from (`sim.behaviours.use('panic')`), and to copy. */
export const BEHAVIOUR_PACKS: Record<string, readonly BehaviourDef[]> = {
  /** A loud noise: everyone who hears it starts and looks. */
  startle: [
    {
      id: 'startle',
      on: '#loud',
      who: 'hears > 0 or sees',
      mood: { fear: '+0.15 * danger', excitement: '+0.2' },
      chance: 'clamp(1.2 - distance / 25, 0, 1)',
      do: 'gesture flinch 1, look 3',
      cooldown: 4,
      delay: [0.1, 0.4],
      note: 'a start and a look round',
    },
  ],
  /**
   * A horn (a 'horn' stimulus, from traffic): people nearby glance at it, fewer the further off; the
   * one it's at starts and looks. People hear horns all day, so it's a glance, not a stop.
   */
  horn: [
    {
      id: 'horn-at-me',
      on: '#horn',
      who: { target: true },
      do: 'gesture flinch 1, look 2',
      cooldown: 4,
      delay: [0.15, 0.4],
      note: 'honked at: a start and a look',
    },
    {
      id: 'horn-glance',
      on: '#horn',
      who: 'hears > 0 and not target',
      chance: 'clamp(0.7 - distance / 40, 0, 1)',
      do: 'look 1.5',
      cooldown: 8,
      delay: [0.2, 0.8],
      note: 'a glance at a horn',
    },
  ],
  /** Danger: the frightened get away (and may scream, which spreads it), the rest keep clear. */
  panic: [
    {
      id: 'panic',
      on: '#danger',
      who: { if: 'danger * (1.3 - boldness) + fear > 0.45', inEvent: false },
      mood: { fear: '+0.6 * danger * (1.2 - boldness) * clamp(1.4 - distance / 25, 0, 1)' },
      chance: 'clamp(fear * 1.5, 0, 1)',
      do: {
        pick: [
          { weight: 'fear', do: "say 'Run!' loud, emit scream loud=0.7 danger=0.35, flee 16 run, cower 4" },
          { weight: '1 - fear', do: 'flee 10, watch 6' },
        ],
      },
      priority: 3,
      cooldown: 30,
      note: 'the frightened run, some scream',
    },
  ],
  /** Something to see: the curious go and look (from a distance), the rest glance. */
  curious: [
    {
      id: 'curious',
      on: ['#spectacle', '#loud'],
      who: 'curiosity > 0.55 and fear < 0.35 and danger < 0.5',
      chance: '0.3 + 0.6 * curiosity',
      do: 'approach 5 12',
      max: 25,
      note: 'the curious go to look',
    },
  ],
  /** Danger: those with authority, and the very bold, go towards it. */
  brave: [
    {
      id: 'brave',
      on: '#danger',
      who: 'staff or boldness > 0.8',
      chance: '0.5 + 0.5 * staff',
      do: 'runTo 3, say "What\'s going on?", watch 12',
      priority: 2,
      max: 3,
      note: 'staff and the very bold go to it',
    },
  ],
  /** Being filmed: the shy hide their face, the bold wave, some tell you to stop. */
  'camera-shy': [
    {
      id: 'camera-shy',
      on: '#camera',
      who: { within: 6, sees: true },
      chance: 0.7,
      do: {
        pick: [
          { weight: '1 - boldness', do: "gesture coverFace 3, say 'Stop filming me!'" },
          { weight: 'boldness', do: 'gesture wave 2' },
        ],
      },
      cooldown: 30,
      note: 'reacting to being filmed',
    },
  ],
  /**
   * A plane low overhead (a 'sky' stimulus): most people are used to them and don't look; the
   * curious and the excited look up, a few point it out or film it. Once in a while, not every plane.
   */
  aircraft: [
    {
      id: 'plane-overhead',
      on: '#aircraft',
      who: { inEvent: false },
      chance: '0.04 + 0.3 * curiosity * curiosity + 0.15 * excitement',
      do: {
        pick: [
          { weight: 1, do: 'gesture lookUp 5, look 5' },
          { weight: '0.4 * curiosity', do: 'gesture pointUp 3, look 3, gesture lookUp 3, look 3' },
          { weight: '0.25 * curiosity * (1 - seated)', do: 'gesture filmUp 7, watch 7' },
        ],
      },
      cooldown: 900,
      delay: [0.5, 8],
      note: 'a plane overhead: the curious look up, a few point or film it',
    },
  ],
  /** Shoved: the angry or bold shove back; the rest get away from whoever did it. */
  'fight-back': [
    {
      id: 'fight-back',
      on: 'shove',
      who: { target: true, inEvent: true },
      mood: { anger: '+0.5', fear: '+0.2 * (1 - boldness)' },
      do: {
        pick: [
          { weight: 'anger + boldness - 0.6', do: "say 'Oi!' loud, fight 1" },
          { weight: '1 - boldness', do: "say 'Get off me!', flee 4" },
        ],
      },
      priority: 4,
      cooldown: 5,
      delay: [0.15, 0.4],
      note: 'shoved: shove back or get away',
    },
    {
      id: 'saw-a-shove',
      on: 'shove',
      who: { target: false, within: 8 },
      chance: '0.4 + 0.4 * curiosity',
      do: 'look 3',
      cooldown: 10,
    },
  ],
};

/**
 * Everyone goes to `place` (an alarm), the calm walk or the frightened run, and stays there until
 * `stay` seconds after it went off: the all-clear, for everyone at once, so nobody heads back in
 * while others are still coming out.
 */
export function evacuate(place: string, on: string | readonly string[] = '#alarm', stay = 600): BehaviourDef {
  return {
    id: `evacuate-${place}`,
    on,
    who: { inEvent: false },
    mood: { fear: '+0.2' },
    do: { pick: [{ weight: '1 - fear', do: `goTo ${place}, wait ${stay} together` }, { weight: 'fear', do: `goTo ${place} run, wait ${stay} together` }] },
    priority: 5,
    cooldown: 120,
    maxSeconds: 900,
    delay: [0.5, 4],
    note: `everyone out to ${place}`,
  };
}

/** Ready-made stimuli (the engine panel's "Set off" tool). */
export const STIMULUS_PRESETS: Record<string, Omit<Stimulus, 'x' | 'y' | 'z'>> = {
  bang: { kind: 'bang', loud: 1, danger: 0.7, tags: ['loud', 'danger'] },
  scream: { kind: 'scream', loud: 0.8, danger: 0.4, tags: ['danger'] },
  crash: { kind: 'crash', loud: 0.75, danger: 0.15, tags: ['loud', 'spectacle'] },
  busker: { kind: 'busker', loud: 0.5, danger: 0, seen: 25, tags: ['spectacle'], lasts: 60 },
  alarm: { kind: 'alarm', loud: 1, danger: 0.3, tags: ['alarm', 'loud'], lasts: 30, everyone: true },
};
