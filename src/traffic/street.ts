/**
 * The street's lights and the people at them, stepped together (docs/engine/traffic.md): signal
 * plans with stages on demand (SignalBank), what each crossing with lights shows (the green
 * figure, the countdown, the red figure; its "wait" lamp), which crossings people may walk on,
 * and who presses the button or goes on red (CrossingBehaviour). The simulation steps one of
 * these each tick before the crowd; tests can drive one directly.
 */
import type { MapDef } from '../world/map';
import { allPlans, crossingLights, type CrossingLight } from './lanes';
import { CrossingBehaviour, type CrossingCrowd } from './pedestrians';
import { figureAt, SignalBank } from './signals';

/** What a pedestrian head shows, as a number: 0 the red figure, 1 the green figure, 2 the countdown. */
export const FIGURE_WAIT = 0;
export const FIGURE_WALK = 1;
export const FIGURE_CLEAR = 2;

export class StreetLights {
  /** Crossings with lights, in crossingLights order (the crowd's setCrossings indices). */
  readonly lights: CrossingLight[];
  readonly bank: SignalBank;
  /** Per crossing: may people start to walk (1/0), what it shows (FIGURE_*), the countdown or the wait (s), the "wait" lamp lit. */
  readonly walk: Uint8Array;
  readonly figure: Uint8Array;
  readonly left: Float32Array;
  readonly lamp: Uint8Array;
  readonly people: CrossingBehaviour;
  private readonly fig = { figure: 'wait' as 'walk' | 'clear' | 'wait', left: 0 };

  constructor(map: Pick<MapDef, 'roads' | 'junctions' | 'signals' | 'crossings'>, keyOf: (i: number) => number, seed = 1) {
    this.lights = crossingLights(map);
    this.bank = new SignalBank(allPlans(map));
    const n = this.lights.length;
    this.walk = new Uint8Array(n);
    this.figure = new Uint8Array(n);
    this.left = new Float32Array(n);
    this.lamp = new Uint8Array(n);
    this.people = new CrossingBehaviour(keyOf, seed);
  }

  /** Crossings with lights as rectangles for the crowd (CrowdLine.setCrossings). */
  rects(): Float32Array {
    return new Float32Array(this.lights.flatMap((c) => [Math.min(c.rect[0], c.rect[2]), Math.min(c.rect[1], c.rect[3]), Math.max(c.rect[0], c.rect[2]), Math.max(c.rect[1], c.rect[3])]));
  }

  /** Back to the plans as given (after a jump in time). */
  reset(): void {
    this.bank.reset();
    this.lamp.fill(0);
    this.people.reset();
  }

  /** Someone presses the button at crossing k: its stage is called and its "wait" lamp lights. */
  press(k: number): void {
    const c = this.lights[k];
    if (!c) return;
    this.bank.call(c.plan);
    // The lamp lights at every crossing the plan controls (they all wait for the same stage).
    for (let j = 0; j < this.lights.length; j++) if (this.lights[j]!.plan === c.plan && this.figure[j] !== FIGURE_WALK) this.lamp[j] = 1;
  }

  /** Lights only (no people): plans on demand, and what each crossing shows at time t. */
  stepLights(dt: number, t: number): void {
    this.bank.step(t, dt);
    for (let k = 0; k < this.lights.length; k++) {
      const c = this.lights[k]!;
      const f = figureAt(c.plan, c.axis, t, c.clearance, this.fig);
      this.figure[k] = f.figure === 'walk' ? FIGURE_WALK : f.figure === 'clear' ? FIGURE_CLEAR : FIGURE_WAIT;
      this.left[k] = f.left;
      this.walk[k] = f.figure === 'walk' ? 1 : 0;
      if (f.figure === 'walk') this.lamp[k] = 0;
    }
  }

  /**
   * One step: the lights, then the people held at them (presses, going on red). Set the crowd's
   * walk flags from `walk` afterwards (CrowdLine.setWalk).
   */
  step(dt: number, t: number, crowd: CrossingCrowd | null, player?: { x: number; z: number; against: number }): void {
    this.stepLights(dt, t);
    if (crowd) this.people.step(dt, t, crowd, this.figure, (k) => this.lamp[k] === 1, (k) => this.press(k), player);
  }

  /**
   * The lights' state for a renderer in another thread: per plan (allPlans order) its offset and
   * whether it's been called, then per crossing what it shows, the countdown and the lamp.
   */
  write(): Float32Array {
    const plans = this.bank.plans;
    const out = new Float32Array(1 + plans.length * 2 + this.lights.length * 3);
    out[0] = plans.length;
    plans.forEach((p, k) => {
      out[1 + k * 2] = p.offset;
      out[2 + k * 2] = p.called ? 1 : 0;
    });
    const o = 1 + plans.length * 2;
    for (let k = 0; k < this.lights.length; k++) {
      out[o + k * 3] = this.figure[k]!;
      out[o + k * 3 + 1] = this.left[k]!;
      out[o + k * 3 + 2] = this.lamp[k]!;
    }
    return out;
  }
}

/** Applies a state from StreetLights.write to plans in this thread (allPlans order); returns where the crossings' part starts. */
export function readLights(state: Float32Array, plans: ReturnType<typeof allPlans>): number {
  const n = Math.min(plans.length, state[0] ?? 0);
  for (let k = 0; k < n; k++) {
    plans[k]!.offset = state[1 + k * 2]!;
    plans[k]!.called = state[2 + k * 2]! > 0;
  }
  return 1 + (state[0] ?? 0) * 2;
}
