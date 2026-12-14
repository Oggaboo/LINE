/**
 * Timed events: things that happen at a time of day, once or every so often (a bus every 8
 * minutes, a plane overhead every 3 from 8:00, the shops opening at 9:00). The simulation fires
 * them in time order as its clock passes them, at any speed; a jump skips the world forward
 * without replaying what it skipped. See docs/engine/time.md.
 */

export interface TimedDef {
  id: string;
  /** First time it happens (s since midnight). */
  at: number;
  /** Then again every this many seconds... */
  every?: number;
  /** ...until this time (inclusive; default: the end of the day). */
  until?: number;
  /** What to call it on the page's timeline. */
  label?: string;
  /** Shown on the page's timeline (default true). */
  marker?: boolean;
  /** What happens, at the tick its time is passed. */
  run?: (t: number, occurrence: number) => void;
}

/** One occurrence of a timed event. */
export interface Occurrence {
  id: string;
  at: number;
  label: string;
  /** Its number (0 for the first). */
  n: number;
}

const DAY = 86400;

export class Timeline {
  private readonly defs: TimedDef[] = [];
  /** Everything up to this time has fired. */
  private done: number;

  constructor(now: number, defs: readonly TimedDef[] = []) {
    this.done = now;
    for (const d of defs) this.add(d);
  }

  add(def: TimedDef): void {
    if (def.every !== undefined && def.every <= 0) throw new Error(`Timed event '${def.id}': 'every' must be positive`);
    this.defs.push(def);
  }

  /** Occurrences in [from, to] (with `after`, in (from, to]), in time order. */
  occurrences(from: number, to: number, after = false): Occurrence[] {
    const out: Occurrence[] = [];
    for (const d of this.defs) {
      const end = Math.min(to, d.until ?? DAY);
      if (d.every === undefined) {
        if ((after ? d.at > from : d.at >= from) && d.at <= end) out.push({ id: d.id, at: d.at, label: d.label ?? d.id, n: 0 });
        continue;
      }
      let n = from < d.at ? 0 : after ? Math.floor((from - d.at) / d.every) + 1 : Math.ceil((from - d.at) / d.every);
      for (let t = d.at + n * d.every; t <= end; t = d.at + ++n * d.every) out.push({ id: d.id, at: t, label: d.label ?? d.id, n });
    }
    return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** The markers to show between two times. */
  markers(from: number, to: number): Occurrence[] {
    const show = new Set(this.defs.filter((d) => d.marker !== false).map((d) => d.id));
    return this.occurrences(from, to).filter((o) => show.has(o.id));
  }

  /** Fires everything due after the last call, up to and including `now`, in time order. */
  advance(now: number): number {
    if (now <= this.done) {
      this.done = Math.min(this.done, now);
      return 0;
    }
    const due = this.occurrences(this.done, now, true);
    this.done = now;
    for (const o of due) this.defs.find((d) => d.id === o.id)?.run?.(o.at, o.n);
    return due.length;
  }

  /** After a jump: what lies between isn't replayed; firing carries on from `now`. */
  jumpTo(now: number): void {
    this.done = now;
  }
}
