/**
 * Fixed-timestep accumulator.
 *
 * Real frame times vary; the simulation must not. Feed `advance()` the real elapsed time and
 * it calls `step` a whole number of times with a constant `dt`. `alpha` says how far we are
 * between the last two steps, for smooth rendering.
 */
export class FixedStepper {
  private accumulator = 0;
  /** Total fixed steps taken. */
  steps = 0;

  constructor(
    readonly dt: number,
    /** Caps catch-up work after a stall (a background tab, a debugger pause). */
    readonly maxStepsPerAdvance = 5,
  ) {
    if (!(dt > 0)) throw new Error('FixedStepper: dt must be positive');
  }

  /** Returns the number of steps taken. Time beyond `maxStepsPerAdvance` is dropped. */
  advance(elapsedSeconds: number, step: (dt: number) => void): number {
    this.accumulator += Math.max(0, elapsedSeconds);
    let taken = 0;
    while (this.accumulator >= this.dt && taken < this.maxStepsPerAdvance) {
      step(this.dt);
      this.accumulator -= this.dt;
      taken++;
      this.steps++;
    }
    if (taken === this.maxStepsPerAdvance && this.accumulator >= this.dt) {
      this.accumulator = this.accumulator % this.dt;
    }
    return taken;
  }

  /** Fraction of a step accumulated since the last step, in [0, 1). */
  get alpha(): number {
    return this.accumulator / this.dt;
  }
}
