import { describe, expect, it } from 'vitest';
import { FixedStepper } from '../src/core/fixed-step';

describe('FixedStepper', () => {
  it('takes the same number of fixed steps regardless of frame rate', () => {
    const run = (frameSeconds: number) => {
      const s = new FixedStepper(1 / 30, 1000);
      let steps = 0;
      for (let t = 0; t < 10 - 1e-9; t += frameSeconds) s.advance(frameSeconds, () => steps++);
      return steps;
    };
    // 10 seconds at 30 Hz = 300 steps, whether frames come at 144, 60 or 20 fps.
    for (const fps of [144, 60, 20]) expect(Math.abs(run(1 / fps) - 300)).toBeLessThanOrEqual(1);
  });

  it('always passes the fixed dt', () => {
    const s = new FixedStepper(0.05);
    const seen = new Set<number>();
    for (let i = 0; i < 50; i++) s.advance(Math.random() * 0.08, (dt) => seen.add(dt));
    expect([...seen]).toEqual([0.05]);
  });

  it('drops time after a long stall instead of spiralling', () => {
    const s = new FixedStepper(1 / 30, 5);
    let steps = 0;
    s.advance(10, () => steps++);
    expect(steps).toBe(5);
    expect(s.alpha).toBeLessThan(1);
  });
});
