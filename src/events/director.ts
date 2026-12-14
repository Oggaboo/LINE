/**
 * The event director: decides what happens and when. A scenario registers event types; the
 * director starts them on request (a moment in the jump menu, a test) or on its own, within each
 * type's time window and pacing, casts them from the records, reserves the cast (nobody is in
 * two events at once), runs each one's script, and logs what happened.
 *
 * Near the viewer, an event plays out with bodies (its script). Away from the viewer, where
 * people have no bodies, a type may settle it abstractly instead (`resolve`: the outcome and its
 * consequences, without anyone moving), so the rest of the world has a history too.
 *
 * Once an event is playing out with bodies it keeps them till it's over: its cast, and anyone
 * its script involves, keep their bodies wherever the viewer goes, and so does everyone round
 * its scene (`scenes`), so the population LOD doesn't take it apart behind the viewer's back.
 *
 * How sure an event is to happen is its **certainty** (`Certainty`): `fixed` (it always happens:
 * nothing prevents it, and the director keeps trying to cast it), `preventable` (the world may
 * stop it before it happens, as it would) or `forced` (the world tries, and fails: what would
 * have stopped it becomes a near miss, until it has happened). A script asks before anything ends
 * it early (`run.prevent(reason)`) and says when the thing itself has happened (`run.happened()`).
 *
 * Everything is seeded: the director's choices come from its own random stream and each event
 * gets a stream of its own, so the same seed gives the same events, casts and outcomes.
 */
import type { Rng } from '../core/rng';
import { ScriptRunner, type Script, type Wait } from './script';
import type { EventWorld } from './world';

/**
 * How sure an event is to happen:
 *
 * - `fixed`: it always happens. Nothing in the world prevents it, it is cast whatever it takes
 *   (retried for up to 10 minutes, its cast given bodies if they have none), and it may start
 *   at set times (`EventType.times`). Once it has happened it runs its course as usual (people
 *   may still move a blockage on, say: that's how it ends).
 * - `preventable`: as it would really go. It may not find a cast, may be prevented before it
 *   happens (someone with authority notices) and may fizzle out.
 * - `forced`: would realistically be prevented, but the story needs it. The world still tries:
 *   whatever would have prevented it before it happened becomes a near miss (logged), and the
 *   script is told it must get there (`run.mustHappen`). Once it has happened, it can be stopped
 *   as usual.
 */
export type Certainty = 'fixed' | 'preventable' | 'forced';

/** What a running event's script gets besides the world: its log, random stream and waits. */
export interface EventRun {
  /** Running number (0, 1, 2, ... in the order events started). */
  readonly id: number;
  readonly type: string;
  /** Clock time it started. */
  readonly started: number;
  /** This event's own random stream. */
  readonly rng: Rng;
  /** How sure it is to happen (see Certainty). */
  readonly certainty: Certainty;
  /** Not `preventable` and hasn't happened yet: the script must get it there (no fizzling out). */
  readonly mustHappen: boolean;
  /** The thing itself has happened (the first blow, the doorway blocked): see `prevent`. */
  readonly hasHappened: boolean;
  /** Marks the moment the thing itself happens (logged). */
  happened(): void;
  /**
   * Something would end it before its time (someone noticed, someone said move on): may it?
   * True if so (end it). False if it can't be prevented yet (`fixed`, or `forced` before it has
   * happened): it's logged as a near miss and the script carries on.
   */
  prevent(reason: string): boolean;
  /** Marks a stage (logged with the time). */
  stage(label: string): void;
  /** Records something about how it went (logged). */
  note(key: string, value: number | string): void;
  /** Wait this long. */
  wait(seconds: number): Wait;
  /** Wait until `test()` holds, at most `timeout` seconds; resumed with false if it didn't. */
  until(test: () => boolean, timeout: number): Wait;
  /**
   * Someone besides the cast now has a part (a helper, someone fetched): they keep their body
   * till it's over, wherever the viewer is. Not reserved: other events may still use them.
   */
  involve(r: number): void;
  /**
   * Where it's happening, for the population LOD and the viewer (see EventDirector.scenes).
   * Default: the middle of the cast.
   */
  setScene(x: number, y: number, z: number): void;
  /** What the player has done about it since the last call (see EventType.player). */
  takePlayerActs(): PlayerAct[];
}

/**
 * Something the player did about an event (E on someone): to someone in it (`member`: stepping
 * in), or to someone with authority nearby (`authority`: telling them about it).
 */
export interface PlayerAct {
  kind: 'member' | 'authority';
  /** Which of the type's player options (its id). */
  action: string;
  /** Who they did it to (record). */
  record: number;
  t: number;
}

/**
 * Something the player can do about an event: on someone in it (`member`) or on someone with
 * authority near it (`authority`), with E (`use`, the default) or G (`alt`). `label` is the
 * prompt's words ("step in").
 */
export interface PlayerOption {
  id: string;
  on: 'member' | 'authority';
  label: string;
  key?: 'use' | 'alt';
}

/** Where an event is happening. */
export interface EventScene {
  /** The event (log entry id). */
  id: number;
  x: number;
  y: number;
  z: number;
  /** Set by the script (true) or the middle of the cast. */
  fixed: boolean;
}

/** Given to casting: who is taken, and whether the event must play out with bodies. */
export interface CastContext {
  /** True for someone already in another event. */
  reserved(r: number): boolean;
  readonly rng: Rng;
  /** Whatever the request passed (see EventDirector.start), e.g. a place to set it in. */
  readonly request?: unknown;
  /** How sure it is to happen (see Certainty). */
  readonly certainty: Certainty;
  /** Asked for (a moment, a test), rather than the director's own: it should happen now if it can. */
  readonly requested: boolean;
}

/** A kind of event a scenario can have. `C` is its cast (who plays what). */
export interface EventType<C = unknown> {
  id: string;
  label: string;
  /**
   * How often the director starts one on its own while allowed: expected starts per hour of
   * world time. 0 or absent: only on request.
   */
  rate?: number;
  /** When it may happen on its own (clock time); absent: any time. */
  window?(time: number): boolean;
  /** How sure it is to happen (default `preventable`); a request may say otherwise. */
  certainty?: Certainty;
  /** Clock times (seconds into the day) it starts by itself every day, whatever its rate. */
  times?: readonly number[];
  /**
   * What the player can do about it (see PlayerOption): E or G on someone in it, or on someone
   * with authority within 60 m of it. The script gets them from `run.takePlayerActs()`. Absent:
   * nothing (E says hello and G shoves, as anywhere).
   */
  player?: readonly PlayerOption[];
  /** At most this many a day (on its own and on request together). Default unlimited. */
  maxPerDay?: number;
  /** At least this long (s) between two of them. Default 0. */
  minGap?: number;
  /** Longest it may run (s): then its script is stopped and everyone released. Default 600. */
  maxSeconds?: number;
  /**
   * When it ends, having happened in full detail, a line goes in the feed: "Ana: <label> (<outcome>)",
   * about the first of its cast. Default false.
   */
  feed?: boolean;
  /** Picks the cast, or null when it can't happen now (nobody suitable, preconditions not met). */
  cast(w: EventWorld, ctx: CastContext): C | null;
  /** Everyone in the cast (reserved while it runs). */
  members(cast: C): number[];
  /** Plays it out with bodies; returns the outcome. */
  script(w: EventWorld, run: EventRun, cast: C): Script;
  /** Settles it away from the viewer, without anyone moving; returns the outcome. */
  resolve?(w: EventWorld, run: EventRun, cast: C): string;
}

/** One event, as it went. */
export interface EventLogEntry {
  id: number;
  type: string;
  start: number;
  end: number | null;
  /** Played out with bodies (true) or settled abstractly (false). */
  live: boolean;
  cast: number[];
  /** Where it was happening (its scene), last seen. */
  where?: { x: number; y: number; z: number };
  stages: Array<{ t: number; label: string }>;
  data: Record<string, number | string>;
  outcome: string | null;
}

interface Running {
  type: EventType<unknown>;
  certainty: Certainty;
  happened: boolean;
  entry: EventLogEntry;
  runner: ScriptRunner;
  members: number[];
  /** Others the script involved (see EventRun.involve). */
  involved: Set<number>;
  /** What the player did, not yet taken by the script. */
  acts: PlayerAct[];
  scene: EventScene;
  deadline: number;
}

export interface DirectorParams {
  /** Starts events on its own (see EventType.rate). */
  auto: boolean;
  /** Starts events at their set times (see EventType.times). */
  scheduled: boolean;
  /** How long a `fixed` or `forced` event that can't be cast yet keeps being tried (s). */
  persist: number;
  /** How often it considers starting one (s). */
  checkEvery: number;
  /** At most this many running at once (on its own; requests always start). */
  maxRunning: number;
}

export class EventDirector {
  readonly params: DirectorParams = { auto: true, scheduled: true, persist: 600, checkEvery: 5, maxRunning: 2 };
  readonly log: EventLogEntry[] = [];
  /** Starting on its own: rolls that came up, and of those, how many could be cast. */
  readonly stats = { rolled: 0, cast: 0 };
  private readonly types = new Map<string, EventType<unknown>>();
  private readonly running: Running[] = [];
  private readonly reservedBy = new Map<number, number>();
  private readonly lastStart = new Map<string, number>();
  private readonly perDay = new Map<string, number>();
  /** Requests that couldn't be cast yet: tried again until their deadline. */
  private pending: Array<{ id: string; request: unknown; until: number; certainty?: Certainty }> = [];
  /** Clock time at the last step (for set times; -Infinity after a jump). */
  private lastT = -Infinity;
  private day = -1;
  private nextCheck = -Infinity;
  private count = 0;

  constructor(private readonly rng: Rng) {}

  /** Adds an event type. */
  register<C>(type: EventType<C>): void {
    this.types.set(type.id, type as EventType<unknown>);
  }

  has(id: string): boolean {
    return this.types.has(id);
  }

  /** An event type's label (its id if unknown). */
  label(id: string): string {
    return this.types.get(id)?.label ?? id;
  }

  /** Whether an event type puts a line in the feed when it ends (EventType.feed). */
  feeds(id: string): boolean {
    return this.types.get(id)?.feed ?? false;
  }

  get typeIds(): string[] {
    return [...this.types.keys()];
  }

  /** Events running now. */
  get active(): readonly EventLogEntry[] {
    return this.running.map((r) => r.entry);
  }

  /** True for someone with a part in an event playing out with bodies: keep their body. */
  involves(r: number): boolean {
    if (this.reservedBy.has(r)) return true;
    for (const run of this.running) if (run.involved.has(r)) return true;
    return false;
  }

  /** Where events are playing out with bodies now. */
  scenes(): readonly EventScene[] {
    return this.running.map((r) => r.scene);
  }

  /**
   * Something in the world would take r out of the event they're in (someone with authority
   * says move on): may it? False while that event can't be prevented (`fixed`, or `forced`
   * before it has happened): logged as a near miss, and r stays. True otherwise.
   */
  allows(r: number, reason: string, t: number): boolean {
    const id = this.reservedBy.get(r);
    const run = id === undefined ? undefined : this.running.find((x) => x.entry.id === id);
    if (!run || run.certainty === 'preventable' || run.happened) return true;
    this.nearMiss(run, reason, t);
    return false;
  }

  /** What E (`use`) and G (`alt`) on record r would do about an event under way: see EventType.player. */
  playerOptions(r: number, w: EventWorld): Partial<Record<'use' | 'alt', { run: number; option: PlayerOption }>> {
    const out: Partial<Record<'use' | 'alt', { run: number; option: PlayerOption }>> = {};
    const id = this.reservedBy.get(r);
    const mine = id === undefined ? undefined : this.running.find((x) => x.entry.id === id);
    if (mine && mine.members.includes(r)) {
      for (const o of mine.type.player ?? []) if (o.on === 'member') out[o.key ?? 'use'] ??= { run: mine.entry.id, option: o };
      return out;
    }
    if (w.authority(r) < 0.5 || (w.isHeld(r) && !w.isCasual?.(r))) return out;
    w.positionOf(r, this.pos);
    for (const run of this.running) {
      if (run.members.includes(r) || run.involved.has(r)) continue;
      if (Math.hypot(this.pos[0]! - run.scene.x, this.pos[2]! - run.scene.z) >= 60) continue;
      for (const o of run.type.player ?? []) if (o.on === 'authority') out[o.key ?? 'use'] ??= { run: run.entry.id, option: o };
    }
    return out;
  }

  /** The player did E (`use`) or G (`alt`) on record r: passed to the event it's about. False if there is none. */
  playerAct(r: number, w: EventWorld, key: 'use' | 'alt' = 'use'): boolean {
    const o = this.playerOptions(r, w)[key];
    const run = o && this.running.find((x) => x.entry.id === o.run);
    if (!o || !run) return false;
    run.acts.push({ kind: o.option.on, action: o.option.id, record: r, t: w.time });
    return true;
  }

  /** The event (log entry) a record is in, or null. */
  eventOf(r: number): EventLogEntry | null {
    const id = this.reservedBy.get(r);
    return id === undefined ? null : (this.running.find((x) => x.entry.id === id)?.entry ?? null);
  }

  /**
   * Starts an event of type `id` now (pacing ignored, apart from maxPerDay), cast as its type
   * decides; `request` is passed to casting. Returns its log entry, or null if it couldn't be cast.
   */
  start(id: string, w: EventWorld, request?: unknown, retry = 0, certainty?: Certainty): EventLogEntry | null {
    const type = this.types.get(id);
    if (!type) return null;
    this.newDay(w.time);
    const sure = certainty ?? type.certainty ?? 'preventable';
    if (sure === 'preventable' && type.maxPerDay !== undefined && (this.perDay.get(id) ?? 0) >= type.maxPerDay) return null;
    const entry = this.launch(type, w, request, true, sure);
    // Not castable this instant (everyone still sitting down after a jump, say): keep trying;
    // something that must happen, for longer.
    const keep = sure === 'preventable' ? retry : Math.max(retry, this.params.persist);
    if (!entry && keep > 0) this.pending.push({ id, request, until: w.time + keep, certainty: sure });
    return entry;
  }

  /** Requests waiting to be cast (see start's `retry`). */
  get waiting(): number {
    return this.pending.length;
  }

  /** Steps every running event, and now and then considers starting one. */
  step(w: EventWorld): void {
    const t = w.time;
    this.newDay(t);
    // Set times passed since the last step (not across a jump).
    if (this.params.scheduled && t - this.lastT < 5) {
      for (const type of this.types.values()) {
        for (const at of type.times ?? []) {
          const when = Math.floor(t / 86400) * 86400 + at;
          if (this.lastT < when && when <= t) this.start(type.id, w, undefined, this.params.persist, type.certainty ?? 'fixed');
        }
      }
    }
    this.lastT = t;
    for (let k = 0; k < this.running.length; k++) {
      const run = this.running[k]!;
      // Someone in it lost their body (out of view, far off): it can't go on as it was.
      let outcome: string | undefined;
      if (run.entry.live && run.members.some((r) => !w.hasBody(r))) {
        run.runner.stop('interrupted');
        outcome = 'interrupted';
      } else if (t >= run.deadline) {
        run.runner.stop('ran out of time');
        outcome = 'ran out of time';
      } else outcome = run.runner.step(t);
      if (outcome === undefined) {
        this.placeScene(run, w);
        continue;
      }
      this.finish(run, outcome, w);
      this.running.splice(k--, 1);
    }
    if (this.pending.length && this.running.length < 8) {
      this.pending = this.pending.filter((p) => {
        if (t > p.until) return false;
        const type = this.types.get(p.id)!;
        return !this.launch(type, w, p.request, true, p.certainty ?? type.certainty ?? 'preventable');
      });
    }
    if (!this.params.auto || t < this.nextCheck) return;
    this.nextCheck = t + this.params.checkEvery;
    if (this.running.length >= this.params.maxRunning) return;
    for (const type of this.types.values()) {
      if (!type.rate) continue;
      if (type.window && !type.window(t)) continue;
      if (type.maxPerDay !== undefined && (this.perDay.get(type.id) ?? 0) >= type.maxPerDay) continue;
      if (t - (this.lastStart.get(type.id) ?? -Infinity) < (type.minGap ?? 0)) continue;
      // A Poisson process: `rate` per hour, rolled every checkEvery seconds.
      if (this.rng.next() >= 1 - Math.exp((-type.rate * this.params.checkEvery) / 3600)) continue;
      this.stats.rolled++;
      if (this.launch(type, w, undefined, false, type.certainty ?? 'preventable')) {
        this.stats.cast++;
        break;
      }
    }
  }

  private launch(type: EventType<unknown>, w: EventWorld, request: unknown, requested: boolean, certainty: Certainty): EventLogEntry | null {
    const t = w.time;
    const id = this.count;
    const rng = this.rng.fork(`event:${type.id}:${id}`);
    const cast = type.cast(w, { reserved: (r) => this.reservedBy.has(r), rng, request, requested, certainty });
    if (cast === null) return null;
    const members = type.members(cast);
    // Something that must happen is played out with bodies if it can be: its cast gets them.
    if (certainty !== 'preventable' && w.embody) for (const r of members) if (!w.hasBody(r)) w.embody(r);
    const live = members.every((r) => w.hasBody(r));
    if (!live && !type.resolve) return null; // can only play out with bodies, and they have none
    this.count++;
    const entry: EventLogEntry = { id, type: type.id, start: t, end: null, live, cast: members, stages: [], data: {}, outcome: null };
    if (requested) entry.data.requested = 1;
    entry.data.certainty = certainty;
    let happened = false;
    let running: Running | undefined;
    this.log.push(entry);
    this.lastStart.set(type.id, t);
    this.perDay.set(type.id, (this.perDay.get(type.id) ?? 0) + 1);
    const run: EventRun = {
      id,
      type: type.id,
      started: t,
      rng,
      stage: (label) => entry.stages.push({ t: w.time, label }),
      note: (key, value) => {
        entry.data[key] = value;
      },
      wait: (seconds) => ({ kind: 'time', at: w.time + seconds }),
      until: (test, timeout) => ({ kind: 'until', test, deadline: w.time + timeout }),
      certainty,
      get mustHappen() {
        return certainty !== 'preventable' && !happened;
      },
      get hasHappened() {
        return happened;
      },
      happened: () => {
        if (happened) return;
        happened = true;
        if (running) running.happened = true;
        entry.data.happenedAt = Math.round((w.time - t) * 10) / 10;
      },
      prevent: (reason) => {
        if (certainty === 'preventable' || happened) return true;
        if (running) this.nearMiss(running, reason, w.time);
        else entry.stages.push({ t: w.time, label: `near miss: ${reason}` });
        return false;
      },
      involve: (r) => {
        if (!members.includes(r)) involved.add(r);
      },
      setScene: (x, y, z) => {
        Object.assign(scene, { x, y, z, fixed: true });
        entry.where = { x, y, z };
      },
      takePlayerActs: () => (running ? running.acts.splice(0) : []),
    };
    const involved = new Set<number>();
    const scene: EventScene = { id, x: 0, y: 0, z: 0, fixed: false };
    if (!live) {
      // Away from the viewer: just the outcome and its consequences.
      entry.outcome = type.resolve!(w, run, cast);
      entry.end = t;
      return entry;
    }
    for (const r of members) this.reservedBy.set(r, id);
    // (Made before the script starts: its first step may call happened() or prevent().)
    running = { type, certainty, happened, entry, runner: null as unknown as ScriptRunner, members, involved, acts: [], scene, deadline: t + (type.maxSeconds ?? 600) };
    running.runner = new ScriptRunner(type.script(w, run, cast));
    this.placeScene(running, w);
    this.running.push(running);
    // Its first step now, so a requested event is visibly under way at once.
    const outcome = running.runner.step(t);
    if (outcome !== undefined) {
      this.finish(running, outcome, w);
      this.running.pop();
    }
    return entry;
  }

  /** A near miss: something would have prevented it, and couldn't (logged). */
  private nearMiss(run: Running, reason: string, t: number): void {
    run.entry.stages.push({ t, label: `near miss: ${reason}` });
    run.entry.data.nearMisses = (Number(run.entry.data.nearMisses) || 0) + 1;
  }

  /** Stops every running event (the clock jumped, say); everyone in them is released. */
  stopAll(w: EventWorld): void {
    this.pending = [];
    this.lastT = -Infinity;
    for (const run of this.running) {
      run.runner.stop('stopped');
      this.finish(run, 'stopped', w);
    }
    this.running.length = 0;
  }

  private finish(run: Running, outcome: string, w: EventWorld): void {
    run.entry.outcome = outcome;
    run.entry.end = w.time;
    // Anyone the script left held goes back to their schedule.
    for (const r of run.members) {
      if (w.isHeld(r)) w.release(r);
      this.reservedBy.delete(r);
    }
  }

  /** Unless the script set it, the scene is the middle of the cast. */
  private placeScene(run: Running, w: EventWorld): void {
    if (run.scene.fixed) return;
    let x = 0, y = 0, z = 0, n = 0;
    for (const r of run.members) {
      if (!w.hasBody(r)) continue;
      w.positionOf(r, this.pos);
      x += this.pos[0]!;
      y += this.pos[1]!;
      z += this.pos[2]!;
      n++;
    }
    if (n) {
      Object.assign(run.scene, { x: x / n, y: y / n, z: z / n });
      run.entry.where = { x: x / n, y: y / n, z: z / n };
    }
  }
  private readonly pos = new Float64Array(3);

  private newDay(t: number): void {
    const d = Math.floor(t / 86400);
    if (d === this.day) return;
    this.day = d;
    this.perDay.clear();
  }
}
