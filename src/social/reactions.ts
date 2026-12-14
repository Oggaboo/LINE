/**
 * Reactions: how people respond when their way is blocked by someone standing in it.
 *
 * Nobody is scripted. Each person who is held up looks at what is holding them up: a person
 * standing still in their way (directly, or at the head of the queue they're in), or the
 * player. Then, every second or two, they choose what to do from a ladder of options, each
 * scored from their personality, how annoyed they are and the situation:
 *
 *   wait · ask ("Excuse me") · squeeze past · complain · go another way · fetch someone
 *
 * The choice is a softmax over the scores (two similar people don't do the same thing), with
 * a bonus for what they're already doing (hysteresis: nobody flickers between options).
 * Annoyance grows while they're held up, faster for impatient people, and fades once moving.
 *
 * The people asked answer: make room (step aside), make room grudgingly, or ignore it, by
 * their own politeness and boldness and by who is asking. Someone with authority who sees or
 * hears a backup (several people held up behind the same person for a while) comes over and
 * tells them to move; they do, some slowly.
 *
 * Every choice is kept for the inspector: for any NPC, what held them up, how annoyed they are,
 * the options with their scores and probabilities, and what they chose.
 *
 * See docs/engine/reactions.md.
 */
import type { Rng } from '../core/rng';
import type { CrowdBackend } from '../crowd/types';
import type { Personality } from '../population/records';
import type { LineKind } from './speech';

export const REACTION_PARAMS = {
  /** Seconds between a held-up person's choices: uniform in [thinkMin, thinkMax]. */
  thinkMin: 1,
  thinkMax: 2.5,
  /** Held up this long (s) before reacting at all. */
  heldAfter: 1.5,
  /** Someone standing still this close ahead (m) is in your way. */
  blockRange: 1.5,
  /** Queues are followed this many people deep to find who is in the way. */
  maxDepth: 25,
  /** Softmax temperature on the scores, and the bonus for the option already chosen. */
  temperature: 0.1,
  stick: 0.12,
  /** Annoyance (0..1) per second held up, for a person of middling patience; and its fall per second moving. */
  annoyRate: 0.025,
  annoyFall: 0.02,
  /** Least time (s) between one person's "excuse me"s, and between their complaints. */
  askEvery: 4,
  complainEvery: 7,
  /** Squeezing past lasts this long (s) each time it's chosen. */
  squeezeSeconds: 3,
  /** People asked to move step this far aside (m)... */
  makeRoom: 0.7,
  /** ...and, if they're held there (absorbed in something), drift back after this long (s). */
  driftBack: [10, 25] as [number, number],
  /** A backup: at least this many people held up behind the same person for this long (s)... */
  backupPeople: 4,
  backupSeconds: 8,
  /** ...draws someone with authority who can see it from this far (m), or hears it. */
  seeRange: 15,
  /**
   * A backup is noisy: people talking, complaining, calling to friends ahead. Its loudness (a
   * shout is 1) is `noiseBase`, plus `noisePerPerson` for each person held up and `noiseAnnoyed`
   * times how annoyed they are on average, up to `noiseMax`.
   */
  noiseBase: 0.3,
  noisePerPerson: 0.04,
  noiseAnnoyed: 0.3,
  noiseMax: 0.9,
  /** Seconds before someone with authority deals with the same backup again. */
  backupCooldown: 30,
  /**
   * Fetching help: once an obstruction has gone on this long (s), someone at least this
   * annoyed may go and tell someone with authority within this distance (m) on their storey.
   */
  fetchAfter: 20,
  fetchAnnoyance: 0,
  fetchRange: 30,
};

/** The options on the ladder for a blocked path, in order of involvement. */
export const OPTIONS = ['wait', 'ask', 'squeeze', 'complain', 'otherWay', 'fetch'] as const;
export type ReactionOption = (typeof OPTIONS)[number];
const WAIT = 0;
const ASK = 1;
const SQUEEZE = 2;
const COMPLAIN = 3;
const OTHER = 4;
const FETCH = 5;

/** The player, in `heldBy` and speech targets. */
export const PLAYER = -2;

/** What the reaction system needs from the simulation. */
export interface ReactionHost {
  readonly crowd: CrowdBackend;
  /** Agent `a` complained at whoever is in their way (an agent, or PLAYER): see src/social/agitation.ts. */
  complained?(a: number, head: number): void;
  /** World clock (s). */
  readonly time: number;
  personality(agent: number): Personality;
  /** How readily others do what this person says, 0..1. */
  authority(agent: number): number;
  /** Friend group of an agent's record (-1: none). */
  groupOf(agent: number): number;
  /**
   * Held out of its schedule (see ScheduleSystem.hold), and if so, absorbed in what it's doing.
   * (Someone an event has sent somewhere, still on their way, is just someone walking.)
   */
  isHeld(agent: number): boolean;
  /** Moves a held agent's spot, or (not held) walks it to `x, z` and stops there. */
  stepAside(agent: number, x: number, y: number, z: number): void;
  /**
   * Lets a held agent go back to its schedule. An event that's about to happen may keep someone
   * it has cast (telling them to move on is a near miss), unless it's a hold the reactions made
   * themselves (`own`: someone back from fetching help), which always ends.
   */
  release(agent: number, own?: boolean): void;
  /** Says a line (see speech.ts) to `to` (agent, PLAYER, or -1). */
  say(agent: number, kind: LineKind, to: number): void;
  /** True if the agent could take another way (another stair core) from here. */
  canGoOtherWay(agent: number): boolean;
  /** Takes another way; true if it did. */
  goOtherWay(agent: number): boolean;
  /** The player's feet and velocity, or null. */
  readonly player: { x: number; y: number; z: number; vx: number; vz: number } | null;
  /** Whether a line said at `from` with loudness `loud` is heard at `to`. */
  hears(fx: number, fy: number, fz: number, tx: number, ty: number, tz: number, loud: number): boolean;
  /** True if `a` can see the point (a clear line of sight on the floor). */
  sees(a: number, x: number, z: number): boolean;
  /** Agents with authority who are free to step in (settled, not already busy). */
  authorities(): number[];
  /** Sends an agent to (x, y, z); `done` runs once it's there. False if it can't go now. */
  sendTo(agent: number, x: number, y: number, z: number, done: () => void): boolean;
  /**
   * Takes someone out of what they're doing to walk to (x, y, z) (fetching help); `release`
   * gives them back. False if it can't.
   */
  goTo(agent: number, x: number, y: number, z: number): boolean;
  /** True if the point is on walkable floor near height y. */
  walkable(x: number, y: number, z: number): boolean;
}

/** One person's last choice, for the inspector. */
export interface Inspection {
  t: number;
  /** Who is in the way at the head of their queue (agent, PLAYER), and how many people deep they are. */
  heldBy: number;
  depth: number;
  /** Seconds held up so far. */
  held: number;
  annoyance: number;
  options: Array<{ option: ReactionOption; score: number; p: number }>;
  chosen: ReactionOption;
}

/** Counts of what happened (for statistics and tests). */
export interface ReactionStats {
  /** People who went to fetch someone with authority, and who got there and told them. */
  fetched: number;
  reported: number;
  asks: number;
  squeezes: number;
  complaints: number;
  otherWay: number;
  madeRoom: number;
  ignored: number;
  orders: number;
  /** People with authority sent to a backup. */
  sent: number;
  /** Blockers who left when told to. */
  complied: number;
}

interface Backup {
  /** Where the person in the way is. */
  x: number;
  y: number;
  z: number;
  /** When it was first seen with enough people behind it, and how many were held up at the last count. */
  since: number;
  count: number;
  /** When a complaint was last heard from it (position of the complainer). */
  complainT: number;
  cx: number;
  cy: number;
  cz: number;
  /** Someone with authority is on the way, or dealt with it at this time. */
  handling: boolean;
  handledT: number;
  /** Someone has gone to fetch someone with authority. */
  fetching: boolean;
  /** Last time it had people held up behind it. */
  seenT: number;
  /** Where some of the people held up are (x, z pairs): someone who sees them sees the backup. */
  queue: number[];
  /** The noise it makes: where (the middle of the queue) and how loud. */
  nx: number;
  nz: number;
  noise: number;
}

export class Reactions {
  private n = 0;
  private nextThink = new Float64Array(0);
  private choice = new Int8Array(0);
  private annoy = new Float32Array(0);
  private heldBy = new Int32Array(0);
  private depth = new Int16Array(0);
  private asks = new Uint8Array(0);
  /** Who `asks` counts asks of (they start again for someone new). */
  private askedWho = new Int32Array(0);
  /** Squeezes tried past the same people that didn't get them through. */
  private tries = new Uint8Array(0);
  private lastAsk = new Float64Array(0);
  private lastComplain = new Float64Array(0);
  /** Agents currently held up by someone (or still annoyed): checked every tick. */
  private tracked: number[] = [];
  private isTracked = new Uint8Array(0);
  private readonly inspections = new Map<number, Inspection>();
  private readonly backups = new Map<number, Backup>();
  /**
   * How long each obstruction has been holding people up (head -> first and last time anyone
   * was held up behind it), across the comings and goings of its queue.
   */
  private readonly obstruction = new Map<number, { since: number; last: number }>();
  /** Where someone with authority recently dealt with a backup (no second trip there for a while). */
  private recent: Array<{ x: number; y: number; z: number; t: number }> = [];
  /** Things to do after a reaction delay. */
  private pending: Array<{ at: number; run: () => void }> = [];
  private lastBackupCheck = 0;
  private lastTick = NaN;
  readonly stats: ReactionStats = {
    asks: 0,
    squeezes: 0,
    complaints: 0,
    otherWay: 0,
    madeRoom: 0,
    ignored: 0,
    orders: 0,
    sent: 0,
    complied: 0,
    fetched: 0,
    reported: 0,
  };
  /** People gone to fetch someone with authority: who, whom, for which obstruction, since when. */
  private fetches: Array<{ who: number; authority: number; head: number; since: number }> = [];
  private readonly pos = new Float64Array(3);
  private readonly pos2 = new Float64Array(3);
  private readonly scores = new Float64Array(OPTIONS.length);
  private readonly allowed = new Uint8Array(OPTIONS.length);

  constructor(private readonly rng: Rng) {}

  private ensure(n: number): void {
    if (n <= this.n) return;
    const cap = Math.max(n, this.n * 2, 64);
    const f64 = (a: Float64Array) => {
      const b = new Float64Array(cap);
      b.set(a);
      return b;
    };
    this.nextThink = f64(this.nextThink);
    this.lastAsk = f64(this.lastAsk).fill(-1e9, this.n);
    this.lastComplain = f64(this.lastComplain).fill(-1e9, this.n);
    const ch = new Int8Array(cap);
    ch.set(this.choice);
    this.choice = ch;
    const an = new Float32Array(cap);
    an.set(this.annoy);
    this.annoy = an;
    const hb = new Int32Array(cap).fill(-1);
    hb.set(this.heldBy);
    this.heldBy = hb;
    const dp = new Int16Array(cap);
    dp.set(this.depth);
    this.depth = dp;
    const as = new Uint8Array(cap);
    as.set(this.asks);
    this.asks = as;
    const aw = new Int32Array(cap).fill(-1);
    aw.set(this.askedWho);
    this.askedWho = aw;
    const tr = new Uint8Array(cap);
    tr.set(this.tries);
    this.tries = tr;
    const it = new Uint8Array(cap);
    it.set(this.isTracked);
    this.isTracked = it;
    this.n = cap;
  }

  /** How annoyed an agent is, 0..1. */
  annoyance(agent: number): number {
    return agent < this.n ? this.annoy[agent]! : 0;
  }

  /** Who holds an agent up (agent index, PLAYER) or -1. */
  blockerOf(agent: number): number {
    return agent < this.n ? this.heldBy[agent]! : -1;
  }

  /** True if there's a backup (enough people held up behind someone) within r of (x, y, z). */
  backupNear(x: number, y: number, z: number, r: number, yRange: number): boolean {
    const P = REACTION_PARAMS;
    for (const b of this.backups.values()) {
      if (b.count >= P.backupPeople && Math.abs(b.y - y) <= yRange && Math.hypot(b.x - x, b.z - z) < r) return true;
    }
    return false;
  }

  /** True while `agent` is off fetching someone with authority about a hold-up (whose head is `head`, if given; PLAYER for the player). */
  isFetching(agent: number, head?: number): boolean {
    return this.fetches.some((f) => f.who === agent && (head === undefined || f.head === head));
  }

  /** Current backups (for tests and the inspector): where, how many held up, and since when. */
  backupList(): Array<{ head: number; x: number; z: number; count: number; since: number; handling: boolean }> {
    return [...this.backups].map(([head, b]) => ({ head, x: b.x, z: b.z, count: b.count, since: b.since, handling: b.handling }));
  }

  /** An agent's last choice, or null if it hasn't been held up. */
  inspect(agent: number): Inspection | null {
    return this.inspections.get(agent) ?? null;
  }

  /** Forget an agent (it lost its body). */
  forget(agent: number): void {
    if (agent >= this.n) return;
    this.heldBy[agent] = -1;
    this.annoy[agent] = 0;
    this.choice[agent] = WAIT;
    this.asks[agent] = 0;
    this.inspections.delete(agent);
  }

  step(host: ReactionHost): void {
    const crowd = host.crowd;
    const t = host.time;
    const dt = Number.isNaN(this.lastTick) ? 0 : Math.max(0, Math.min(0.5, t - this.lastTick));
    this.lastTick = t;
    const n = crowd.count;
    this.ensure(n);
    const P = REACTION_PARAMS;
    if (!crowd.heldTime || !crowd.frontOfAgent) return;

    // Delayed responses.
    if (this.pending.length) {
      const due = this.pending.filter((p) => p.at <= t);
      if (due.length) {
        this.pending = this.pending.filter((p) => p.at > t);
        for (const p of due) p.run();
      }
    }

    // Newly held-up people: a tenth of everyone each tick (each person every third of a second).
    for (let i = Math.floor(t * 30) % 10; i < n; i += 10) {
      if (this.isTracked[i] || (crowd.isActive && !crowd.isActive(i))) continue;
      if (crowd.heldTime(i) >= P.heldAfter && !host.isHeld(i)) {
        this.isTracked[i] = 1;
        this.tracked.push(i);
        this.nextThink[i] = t;
      }
    }

    // Everyone tracked: annoyance, and a choice when it's time.
    const counts = new Map<number, number>();
    const queues = new Map<number, number[]>();
    /** Mean annoyance of the people held up behind each head. */
    const annoyed = new Map<number, number>();
    let w = 0;
    for (let k = 0; k < this.tracked.length; k++) {
      const i = this.tracked[k]!;
      const active = i < n && (!crowd.isActive || crowd.isActive(i));
      const held = active && crowd.heldTime(i) >= P.heldAfter && !host.isHeld(i);
      const by = held ? this.heldBy[i]! : -1;
      if (by !== -1) {
        const pers = host.personality(i);
        this.annoy[i] = Math.min(1, this.annoy[i]! + P.annoyRate * (1.5 - pers.patience) * dt);
      } else {
        this.annoy[i] = Math.max(0, this.annoy[i]! - P.annoyFall * dt);
      }
      if (!held) {
        this.heldBy[i] = -1;
        this.choice[i] = WAIT;
        if (this.annoy[i]! <= 0 || !active) {
          this.isTracked[i] = 0;
          continue;
        }
      } else if (t >= this.nextThink[i]!) {
        this.nextThink[i] = t + this.rng.range(P.thinkMin, P.thinkMax);
        this.think(i, host);
      }
      this.tracked[w++] = i;
      const b = this.heldBy[i]!;
      if (b !== -1) {
        const c = counts.get(b) ?? 0;
        annoyed.set(b, ((annoyed.get(b) ?? 0) * c + this.annoy[i]!) / (c + 1));
        counts.set(b, c + 1);
        let q = queues.get(b);
        if (!q) queues.set(b, (q = []));
        if (q.length < 12) {
          crowd.position(i, this.pos);
          q.push(this.pos[0]!, this.pos[2]!);
        }
      }
    }
    this.tracked.length = w;

    // Backups: several people held up behind the same person for a while.
    if (t - this.lastBackupCheck >= 1) {
      this.lastBackupCheck = t;
      this.stepFetches(host);
      this.checkBackups(host, counts, queues, annoyed);
    }
  }

  /** Who is in the way at the head of i's queue (and how deep i is), or -1. */
  private findBlocker(i: number, host: ReactionHost): { head: number; depth: number } {
    const crowd = host.crowd;
    const P = REACTION_PARAMS;
    let cur = i;
    for (let d = 0; d <= P.maxDepth; d++) {
      const j = crowd.frontOfAgent!(cur);
      if (j === -1) return { head: -1, depth: 0 };
      const gap = crowd.frontDistance?.(cur) ?? 0;
      if (j === PLAYER) {
        const p = host.player;
        const still = !!p && Math.hypot(p.vx, p.vz) < 0.3;
        return still && gap < P.blockRange + 0.3 ? { head: PLAYER, depth: d } : { head: -1, depth: 0 };
      }
      if (j === i) return { head: -1, depth: 0 };
      // Standing still with nowhere to go: in the way.
      if (crowd.isIdle(j)) return gap < P.blockRange ? { head: j, depth: d } : { head: -1, depth: 0 };
      // Going somewhere but held up too: a queue; look further.
      if (crowd.heldTime!(j) < P.heldAfter * 0.5) return { head: -1, depth: 0 };
      cur = j;
    }
    return { head: -1, depth: 0 };
  }

  private think(i: number, host: ReactionHost): void {
    const P = REACTION_PARAMS;
    const crowd = host.crowd;
    const t = host.time;
    let { head, depth } = this.findBlocker(i, host);
    // Still held up and the person who was in the way is still standing right there: they
    // still are, even if this moment's look ahead (wobbling as i tries to get round) missed them.
    const prev = this.heldBy[i]!;
    if (head === -1 && prev >= 0 && crowd.isIdle(prev)) {
      crowd.position(i, this.pos);
      crowd.position(prev, this.pos2);
      if (Math.hypot(this.pos2[0]! - this.pos[0]!, this.pos2[2]! - this.pos[2]!) < P.blockRange && Math.abs(this.pos2[1]! - this.pos[1]!) < 1) {
        head = prev;
        depth = this.depth[i]!;
      }
    }
    if (head !== -1 && head !== this.askedWho[i]) {
      this.askedWho[i] = head;
      this.asks[i] = 0;
      this.tries[i] = 0;
    }
    this.heldBy[i] = head;
    this.depth[i] = depth;
    if (head === -1) {
      this.choice[i] = WAIT;
      return; // an ordinary jam: nobody to react to
    }
    const pe = host.personality(i);
    const a = this.annoy[i]!;
    const front = depth === 0;
    // Three asks got nowhere: after a while, people try again.
    if (this.asks[i]! >= 3 && t - this.lastAsk[i]! > 30) this.asks[i] = 0;
    const asked = this.asks[i]!;
    const s = this.scores;
    const ok = this.allowed;
    ok.fill(1);
    // Wait: patient people, and people further back (they can't see why).
    s[WAIT] = 0.35 + 0.3 * pe.patience - 0.5 * a + (front ? 0 : 0.25);
    // Ask: at the front; polite people first; less each time it got nowhere.
    s[ASK] = 0.3 + 0.35 * pe.politeness + 0.1 * pe.boldness - 0.15 * asked;
    if (!front || asked >= 3 || t - this.lastAsk[i]! < P.askEvery) ok[ASK] = 0;
    // Squeeze past: bold or annoyed people; polite people ask first. Only past an obstruction
    // (people standing about absorbed in something, or the player): getting past someone who is
    // just standing where they stand is the crowd's ordinary business (see squeezeSeconds).
    // (Less each time it didn't get them through: wedged in, they ask or complain instead.)
    s[SQUEEZE] = 0.05 + 0.4 * pe.boldness + 0.35 * a + (asked > 0 ? 0.15 : -0.25 * pe.politeness) - 0.15 * this.tries[i]!;
    if (!front || (head !== PLAYER && !host.isHeld(head))) ok[SQUEEZE] = 0;
    // Complain: once annoyed.
    s[COMPLAIN] = 0.7 * a + 0.2 * pe.boldness - 0.25 * pe.politeness - 0.1;
    if (a < 0.3 || t - this.lastComplain[i]! < P.complainEvery) ok[COMPLAIN] = 0;
    // Another way: when there is one; more so further back (it's nearer) and when annoyed.
    s[OTHER] = 0.05 + 0.45 * a + 0.04 * Math.min(depth, 8) + 0.15 * (1 - pe.conformity);
    if (!host.canGoOtherWay(i)) ok[OTHER] = 0;
    // Fetch someone with authority: an annoyed, rule-minded person, once the obstruction has
    // gone on for a while and nobody has gone yet (the bold squeeze or complain instead).
    const ob = this.obstruction.get(head);
    const age = ob ? Math.min(1, (t - ob.since) / 60) : 0; // "they've been there for ages"
    s[FETCH] = 0.6 * a + 0.3 * pe.politeness - 0.25 * pe.boldness - 0.1 + 0.35 * age;
    if (a < P.fetchAnnoyance || !this.canFetch(i, head, host)) ok[FETCH] = 0;
    // Softmax with hysteresis.
    const cur = this.choice[i]!;
    let max = -Infinity;
    for (let k = 0; k < OPTIONS.length; k++) {
      if (!ok[k]) continue;
      if (k === cur) s[k] = s[k]! + P.stick;
      max = Math.max(max, s[k]!);
    }
    let sum = 0;
    const ps: number[] = [];
    for (let k = 0; k < OPTIONS.length; k++) {
      const e = ok[k] ? Math.exp((s[k]! - max) / P.temperature) : 0;
      ps.push(e);
      sum += e;
    }
    let u = this.rng.next() * sum;
    let pick = WAIT;
    for (let k = 0; k < OPTIONS.length; k++) {
      if (!ok[k]) continue;
      pick = k;
      u -= ps[k]!;
      if (u <= 0) break;
    }
    this.choice[i] = pick;
    this.inspections.set(i, {
      t,
      heldBy: head,
      depth,
      held: crowd.heldTime!(i),
      annoyance: a,
      options: OPTIONS.map((option, k) => ({ option, score: ok[k] ? s[k]! : NaN, p: ps[k]! / sum })),
      chosen: OPTIONS[pick]!,
    });
    if (this.inspections.size > 4000) this.inspections.delete(this.inspections.keys().next().value!);
    this.act(i, pick, head, front, host);
  }

  private act(i: number, pick: number, head: number, front: boolean, host: ReactionHost): void {
    const P = REACTION_PARAMS;
    const crowd = host.crowd;
    const t = host.time;
    const hx = (agent: number, out: Float64Array) => {
      if (agent === PLAYER) {
        const p = host.player!;
        out[0] = p.x;
        out[1] = p.y;
        out[2] = p.z;
      } else crowd.position(agent, out);
    };
    switch (pick) {
      case ASK: {
        const again = this.asks[i]! > 0;
        this.asks[i] = this.asks[i]! + 1;
        this.lastAsk[i] = t;
        this.stats.asks++;
        host.say(i, again ? 'askAgain' : 'ask', head);
        hx(head, this.pos);
        crowd.lookAt?.(i, this.pos[0]!, this.pos[2]!, 2);
        if (head !== PLAYER) {
          const delay = this.rng.range(0.4, 1.4);
          const asker = i;
          const n = this.asks[i]!;
          this.pending.push({ at: t + delay, run: () => this.answer(head, asker, n, host) });
        }
        break;
      }
      case SQUEEZE: {
        this.stats.squeezes++;
        this.tries[i] = Math.min(255, this.tries[i]! + 1);
        hx(head, this.pos);
        crowd.position(i, this.pos2);
        // Shoulders turned towards the person being passed.
        const side = (this.pos[0]! - this.pos2[0]!) * 1 >= 0 ? 1 : -1;
        crowd.squeezePast?.(i, P.squeezeSeconds, side);
        break;
      }
      case COMPLAIN:
        this.stats.complaints++;
        this.lastComplain[i] = t;
        host.say(i, front ? 'complain' : 'queueComplain', front ? head : -1);
        if (front) host.complained?.(i, head);
        // "Can you move?" said crossly is still asking, with more weight behind it.
        if (front && head !== PLAYER) {
          const asker = i;
          const n = this.asks[i]! + 1;
          this.pending.push({ at: t + this.rng.range(0.4, 1.2), run: () => this.answer(head, asker, n, host, 0.15) });
        }
        {
          const b = this.backups.get(head);
          crowd.position(i, this.pos);
          if (b) {
            b.complainT = t;
            b.cx = this.pos[0]!;
            b.cy = this.pos[1]!;
            b.cz = this.pos[2]!;
          }
        }
        break;
      case FETCH:
        this.fetch(i, head, host);
        break;
      case OTHER:
        if (host.goOtherWay(i)) {
          this.stats.otherWay++;
          if (this.rng.next() < 0.3) host.say(i, 'goRound', -1);
          this.heldBy[i] = -1;
          this.choice[i] = WAIT;
        }
        break;
    }
  }

  /** A fresh backup record for the obstruction `head`, at its position. */
  private newBackup(head: number, t: number, host: ReactionHost): Backup {
    const b: Backup = { x: 0, y: 0, z: 0, since: t, count: 0, complainT: -1e9, cx: 0, cy: 0, cz: 0, handling: false, handledT: -1e9, seenT: t, queue: [], nx: 0, nz: 0, noise: 0, fetching: false };
    if (head === PLAYER) {
      const p = host.player;
      if (p) {
        b.x = p.x;
        b.y = p.y;
        b.z = p.z;
      }
    } else {
      host.crowd.position(head, this.pos);
      b.x = this.pos[0]!;
      b.y = this.pos[1]!;
      b.z = this.pos[2]!;
    }
    b.nx = b.x;
    b.nz = b.z;
    return b;
  }

  /** The backup `head` heads: its own, or one of the people standing with them (see checkBackups). */
  private backupOf(head: number): Backup | undefined {
    return this.backups.get(head);
  }

  /** Whether i could go and fetch someone with authority about the obstruction `head`. */
  private canFetch(i: number, head: number, host: ReactionHost): boolean {
    const P = REACTION_PARAMS;
    const b = this.backupOf(head);
    const ob = this.obstruction.get(head);
    if (!b || !ob || b.handling || b.fetching || host.time - ob.since < P.fetchAfter) return false;
    if (head !== PLAYER && !host.isHeld(head)) return false;
    return this.nearestAuthority(i, host, P.fetchRange) >= 0;
  }

  /** The nearest free person with authority on i's storey within `range` (m), or -1. */
  private nearestAuthority(i: number, host: ReactionHost, range: number): number {
    const crowd = host.crowd;
    crowd.position(i, this.pos);
    const x = this.pos[0]!, y = this.pos[1]!, z = this.pos[2]!;
    let best = -1;
    let bestD = range;
    for (const a of host.authorities()) {
      crowd.position(a, this.pos);
      if (Math.abs(this.pos[1]! - y) > 1.5) continue;
      const d = Math.hypot(this.pos[0]! - x, this.pos[2]! - z);
      if (d < bestD) {
        best = a;
        bestD = d;
      }
    }
    return best;
  }

  /**
   * A spot on the floor 0.9 m from `a`, on the side nearest `from` (trying eight directions
   * round them): never their own spot, and never off the walkable floor (someone pinned there
   * would never move again).
   */
  private beside(a: number, from: number, host: ReactionHost): [number, number, number] | null {
    const crowd = host.crowd;
    crowd.position(a, this.pos);
    crowd.position(from, this.pos2);
    const ax = this.pos[0]!, ay = this.pos[1]!, az = this.pos[2]!;
    const base = Math.atan2(this.pos2[2]! - az, this.pos2[0]! - ax);
    for (let k = 0; k < 8; k++) {
      const ang = base + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (Math.PI / 4);
      const x = ax + Math.cos(ang) * 0.9;
      const z = az + Math.sin(ang) * 0.9;
      if (host.walkable(x, ay, z)) return [x, ay, z];
    }
    return null;
  }

  /** i leaves the queue to tell someone with authority (see the fetch option). */
  private fetch(i: number, head: number, host: ReactionHost): void {
    const a = this.nearestAuthority(i, host, REACTION_PARAMS.fetchRange);
    const b = this.backupOf(head);
    if (a < 0 || !b) return;
    const spot = this.beside(a, i, host);
    if (!spot || !host.goTo(i, spot[0], spot[1], spot[2])) return;
    host.say(i, 'fetch', -1);
    b.fetching = true;
    this.heldBy[i] = -1;
    this.choice[i] = WAIT;
    this.stats.fetched++;
    this.fetches.push({ who: i, authority: a, head, since: host.time });
  }

  /** People fetching help: when they reach the person, they tell them, and that person comes. */
  private stepFetches(host: ReactionHost): void {
    if (!this.fetches.length) return;
    const crowd = host.crowd;
    const t = host.time;
    this.fetches = this.fetches.filter((f) => {
      let b = this.backupOf(f.head);
      const gone = crowd.isActive && (!crowd.isActive(f.who) || !crowd.isActive(f.authority));
      // Someone with authority already on the way (they heard it), or it's over (nobody held up
      // behind them for a while; their queue coming and going doesn't count): back to their own
      // business.
      const over = !this.obstruction.has(f.head) || (f.head !== PLAYER && !host.isHeld(f.head));
      if (gone || t - f.since > 90 || over || b?.handling) {
        if (b) b.fetching = false;
        host.release(f.who, true);
        return false;
      }
      crowd.position(f.who, this.pos);
      crowd.position(f.authority, this.pos2);
      const d = Math.hypot(this.pos[0]! - this.pos2[0]!, this.pos[2]! - this.pos2[2]!);
      if (d > 2) {
        // Follow them (people with authority move about).
        const spot = this.beside(f.authority, f.who, host);
        if (spot) host.stepAside(f.who, spot[0], spot[1], spot[2]);
        return true;
      }
      host.say(f.who, 'report', f.authority);
      crowd.lookAt?.(f.authority, this.pos[0]!, this.pos[2]!, 2);
      host.release(f.who, true);
      this.stats.reported++;
      if (!b) {
        // Its queue has thinned for now; the obstruction is still there.
        b = this.newBackup(f.head, t, host);
        this.backups.set(f.head, b);
      }
      b.fetching = false;
      if (!b.handling) this.dispatch(b, f.head, f.authority, host);
      return false;
    });
  }

  /** Sends someone with authority to the obstruction `head` (see order). */
  private dispatch(b: Backup, head: number, authority: number, host: ReactionHost): void {
    const crowd = host.crowd;
    // Stand just short of them, on the side the authority comes from.
    crowd.position(authority, this.pos);
    let dx = this.pos[0]! - b.x;
    let dz = this.pos[2]! - b.z;
    const d = Math.hypot(dx, dz) || 1;
    dx /= d;
    dz /= d;
    const sx = b.x + dx * 1.1;
    const sz = b.z + dz * 1.1;
    const spotOk = host.walkable(sx, b.y, sz);
    const ok = host.sendTo(authority, spotOk ? sx : b.x + dx * 1.6, b.y, spotOk ? sz : b.z + dz * 1.6, () => this.order(authority, head, host));
    if (ok) {
      b.handling = true;
      this.stats.sent++;
    }
  }

  /** `blocker` was asked to move by `asker` (the asker's `n`th time): make room, or not. */
  private answer(blocker: number, asker: number, n: number, host: ReactionHost, pressure = 0): void {
    const crowd = host.crowd;
    if (crowd.isActive && (!crowd.isActive(blocker) || !crowd.isActive(asker))) return;
    if (!crowd.isIdle(blocker)) return; // moved off already
    const pe = host.personality(blocker);
    const held = host.isHeld(blocker);
    // Absorbed in a conversation: harder to reach. A second, louder ask gets through more.
    const p =
      0.25 + 0.45 * pe.politeness - 0.3 * pe.boldness + 0.5 * host.authority(asker) + 0.12 * (n - 1) - (held ? 0.2 : 0) + 0.1 * pe.conformity + pressure;
    if (this.rng.next() >= Math.max(0.05, Math.min(0.95, p))) {
      this.stats.ignored++;
      crowd.lookAt?.(blocker, ...this.where(asker, crowd));
      return;
    }
    // Not held (at their post, waiting about): they answer and shift where they stand; the crowd
    // sorts out the rest. (Stepping aside into a corner or doorway only moves the obstruction
    // somewhere worse.)
    if (!held) {
      this.stats.madeRoom++;
      host.say(blocker, pe.politeness > 0.45 ? 'giveWay' : 'grudging', asker);
      return;
    }
    // Make room: step aside, away from the asker's line.
    crowd.position(asker, this.pos);
    crowd.position(blocker, this.pos2);
    let dx = this.pos2[0]! - this.pos[0]!;
    let dz = this.pos2[2]! - this.pos[2]!;
    const d = Math.hypot(dx, dz) || 1;
    dx /= d;
    dz /= d;
    const P = REACTION_PARAMS;
    for (const sign of this.rng.next() < 0.5 ? [1, -1] : [-1, 1]) {
      for (const dist of [P.makeRoom, P.makeRoom * 0.6]) {
        const x = this.pos2[0]! - dz * sign * dist;
        const z = this.pos2[2]! + dx * sign * dist;
        if (!host.walkable(x, this.pos2[1]!, z)) continue;
        const ox = this.pos2[0]!, oy = this.pos2[1]!, oz = this.pos2[2]!;
        host.stepAside(blocker, x, oy, z);
        this.stats.madeRoom++;
        host.say(blocker, pe.politeness > 0.45 ? 'giveWay' : 'grudging', asker);
        // Still absorbed in what they're doing: they drift back into the way after a while.
        if (held) {
          const back = host.time + this.rng.range(P.driftBack[0], P.driftBack[1]);
          this.pending.push({ at: back, run: () => host.isHeld(blocker) && host.stepAside(blocker, ox, oy, oz) });
        }
        return;
      }
    }
    this.stats.ignored++; // nowhere to go
  }

  private where(agent: number, crowd: CrowdBackend): [number, number, number] {
    crowd.position(agent, this.pos);
    return [this.pos[0]!, this.pos[2]!, 2];
  }

  private checkBackups(host: ReactionHost, raw: Map<number, number>, queues: Map<number, number[]>, annoyed: Map<number, number>): void {
    const P = REACTION_PARAMS;
    const t = host.time;
    const crowd = host.crowd;
    // People standing together (a group chatting) are one obstruction: count everyone held up
    // by any of them against each.
    const heads = [...raw.keys()];
    const at = heads.map((h) => {
      if (h === PLAYER) {
        const p = host.player;
        return p ? [p.x, p.y, p.z] : [NaN, NaN, NaN];
      }
      crowd.position(h, this.pos);
      return [this.pos[0]!, this.pos[1]!, this.pos[2]!];
    });
    for (const h of heads) {
      const o = this.obstruction.get(h);
      if (o) o.last = t;
      else this.obstruction.set(h, { since: t, last: t });
    }
    for (const [h, o] of this.obstruction) if (t - o.last > 30) this.obstruction.delete(h);
    const counts = new Map<number, number>();
    heads.forEach((h, k) => {
      let c = 0;
      heads.forEach((h2, k2) => {
        const [x, y, z] = at[k]!;
        const [x2, y2, z2] = at[k2]!;
        if (k === k2 || (Math.abs(y! - y2!) < 1.5 && Math.hypot(x! - x2!, z! - z2!) < 3)) c += raw.get(h2)!;
      });
      counts.set(h, c);
    });
    for (const [head, count] of counts) {
      let b = this.backups.get(head);
      if (!b) {
        if (count < P.backupPeople) continue;
        b = this.newBackup(head, t, host);
        b.count = count;
        this.backups.set(head, b);
      }
      b.count = count;
      if (count >= 2) b.seenT = t;
      b.queue = queues.get(head) ?? b.queue;
      {
        const q = b.queue;
        let sx = 0, sz = 0;
        for (let k = 0; k < q.length; k += 2) {
          sx += q[k]!;
          sz += q[k + 1]!;
        }
        const m = Math.max(1, q.length / 2);
        b.nx = q.length ? sx / m : b.x;
        b.nz = q.length ? sz / m : b.z;
        b.noise = Math.min(P.noiseMax, P.noiseBase + P.noisePerPerson * count + P.noiseAnnoyed * (annoyed.get(head) ?? 0));
      }
      if (head === PLAYER) {
        const p = host.player;
        if (!p) continue;
        b.x = p.x;
        b.y = p.y;
        b.z = p.z;
      } else {
        crowd.position(head, this.pos);
        b.x = this.pos[0]!;
        b.y = this.pos[1]!;
        b.z = this.pos[2]!;
      }
    }
    for (const [head, b] of this.backups) {
      const count = counts.get(head) ?? 0;
      // Gone once nobody has been held up behind them for a few seconds (a queue shuffles).
      if (!b.handling && t - b.seenT > 5) {
        this.backups.delete(head);
        continue;
      }
      if (b.handling || count < P.backupPeople || t - b.since < P.backupSeconds || t - b.handledT < P.backupCooldown) continue;
      // Only an obstruction (people standing about absorbed in something, or the player) draws
      // someone with authority; people waiting where they wait are the crowd's ordinary business.
      if (head !== PLAYER && !host.isHeld(head)) continue;
      // One obstruction, one person sent: not again for one of the others standing with them.
      let near = false;
      for (const o of this.backups.values()) {
        if (o !== b && o.handling && Math.abs(o.y - b.y) < 1.5 && Math.hypot(o.x - b.x, o.z - b.z) < 3) near = true;
      }
      this.recent = this.recent.filter((r) => t - r.t < P.backupCooldown);
      for (const r of this.recent) if (Math.abs(r.y - b.y) < 1.5 && Math.hypot(r.x - b.x, r.z - b.z) < 3) near = true;
      if (near) continue;
      // Someone with authority who sees it, or hears the complaints.
      let best = -1;
      let bestD = Infinity;
      for (const a of host.authorities()) {
        if (a === head) continue;
        crowd.position(a, this.pos);
        if (Math.abs(this.pos[1]! - b.y) > 1.5) continue;
        const d = Math.hypot(this.pos[0]! - b.x, this.pos[2]! - b.z);
        // Seeing the people in the way, or the queue they've caused.
        let seen = d < P.seeRange && host.sees(a, b.x, b.z);
        for (let q = 0; !seen && q < b.queue.length; q += 2) {
          const qx = b.queue[q]!, qz = b.queue[q + 1]!;
          crowd.position(a, this.pos);
          if (Math.hypot(this.pos[0]! - qx, this.pos[2]! - qz) < P.seeRange && host.sees(a, qx, qz)) seen = true;
        }
        crowd.position(a, this.pos);
        const heard =
          (t - b.complainT < 10 && host.hears(b.cx, b.cy, b.cz, this.pos[0]!, this.pos[1]!, this.pos[2]!, 0.45)) ||
          host.hears(b.nx, b.y, b.nz, this.pos[0]!, this.pos[1]!, this.pos[2]!, b.noise);
        if ((seen || heard) && d < bestD) {
          best = a;
          bestD = d;
        }
      }
      if (best < 0) continue;
      this.dispatch(b, head, best, host);
    }
  }

  /** Someone with authority tells whoever is in the way to move. */
  private order(authority: number, head: number, host: ReactionHost): void {
    const crowd = host.crowd;
    const t = host.time;
    const b = this.backups.get(head);
    if (b) {
      b.handling = false;
      b.handledT = t;
      this.recent.push({ x: b.x, y: b.y, z: b.z, t });
    }
    this.stats.orders++;
    if (head === PLAYER) {
      host.say(authority, 'orderPlayer', PLAYER);
      return;
    }
    host.say(authority, 'order', head);
    // Everyone standing in the way there: the person at the head, the held people with them,
    // and their friends (spoken to as a group, even if the crowd has spread them out a little).
    crowd.position(head, this.pos);
    const hx = this.pos[0]!, hy = this.pos[1]!, hz = this.pos[2]!;
    const g = host.groupOf(head);
    const who: number[] = [];
    crowd.forEachNear?.(hx, hy, hz, 8, (j) => {
      // Held people count even mid-step (stepping aside, or drifting back into the way).
      if (j === authority || (!crowd.isIdle(j) && !host.isHeld(j))) return;
      crowd.position(j, this.pos2);
      const near = Math.hypot(this.pos2[0]! - hx, this.pos2[2]! - hz) < 3;
      const friend = g >= 0 && host.groupOf(j) === g && host.isHeld(j);
      if (j === head || friend || (near && host.isHeld(j))) who.push(j);
    });
    if (!who.includes(head)) who.push(head);
    let first = true;
    for (const j of who) {
      const pe = host.personality(j);
      // Bold people take their time about it.
      const delay = 0.6 + this.rng.range(0, 1.5) + 2.5 * pe.boldness * this.rng.next();
      const speak = first;
      first = false;
      this.pending.push({
        at: t + delay,
        run: () => {
          if (speak) host.say(j, 'comply', authority);
          if (host.isHeld(j)) host.release(j);
          else {
            // Not held (just standing about): step out of the way.
            crowd.position(j, this.pos);
            crowd.position(authority, this.pos2);
            const dx = this.pos[0]! - this.pos2[0]!;
            const dz = this.pos[2]! - this.pos2[2]!;
            const d = Math.hypot(dx, dz) || 1;
            host.stepAside(j, this.pos[0]! - (dz / d) * 0.8, this.pos[1]!, this.pos[2]! + (dx / d) * 0.8);
          }
          this.stats.complied++;
        },
      });
    }
  }
}
