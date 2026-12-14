/**
 * Event scripts as coroutines. A script is a generator: it does a little (moves someone, has
 * them say something), then yields what it is waiting for, and the director resumes it when
 * that has happened, once per simulation tick at most:
 *
 *   function* argument(w, run, cast) {
 *     run.stage('instruction');
 *     w.approach(cast.authority, cast.subject, 1.2);
 *     // Up to 30 s to get there; `false` if they didn't (the failure path).
 *     if (!(yield run.until(() => w.near(cast.authority, cast.subject, 1.6), 30))) {
 *       run.stage('spoke from where they were');
 *     }
 *     yield run.wait(2);
 *     return 'complied';
 *   }
 *
 * Every wait has a deadline, so no script waits for ever; a script returns its outcome. Scripts
 * use only the world's clock and their run's own random stream, so an event replays exactly
 * with the same seed.
 */

/** What a script waits for. */
export type Wait =
  /** Until the clock reaches `at`. Resumed with true. */
  | { kind: 'time'; at: number }
  /** Until `test()` holds (resumed with true) or the clock reaches `deadline` (false). */
  | { kind: 'until'; test: () => boolean; deadline: number };

/** A running script: yields waits, is resumed with whether the wait was met, returns its outcome. */
export type Script = Generator<Wait, string, boolean>;

/** Steps one script. Returns the outcome once it has finished, else undefined. */
export class ScriptRunner {
  private wait: Wait | null = null;
  private result: string | undefined;
  private started = false;

  constructor(private readonly script: Script) {}

  /** True once the script has returned (or been stopped). */
  get done(): boolean {
    return this.result !== undefined;
  }

  /** The outcome it returned, once done. */
  get outcome(): string | undefined {
    return this.result;
  }

  /** Resumes the script if what it waits for has happened (or its deadline has passed). */
  step(time: number): string | undefined {
    if (this.result !== undefined) return this.result;
    let resume: boolean;
    if (!this.started) {
      this.started = true;
      resume = true;
    } else {
      const w = this.wait!;
      if (w.kind === 'time') {
        if (time < w.at) return undefined;
        resume = true;
      } else if (w.test()) resume = true;
      else if (time >= w.deadline) resume = false;
      else return undefined;
    }
    // A script may get through several instant steps (a wait already met) in one tick.
    for (let k = 0; k < 16; k++) {
      const r = this.script.next(resume);
      if (r.done) {
        this.result = r.value || 'done';
        return this.result;
      }
      this.wait = r.value;
      if (this.wait.kind === 'time' ? time < this.wait.at : !this.wait.test()) return undefined;
      resume = true; // already met: carry on this tick
    }
    return undefined;
  }

  /** Stops the script where it is (it gets to run its `finally` blocks). */
  stop(outcome: string): void {
    if (this.result !== undefined) return;
    this.script.return(outcome);
    this.result = outcome;
  }
}
