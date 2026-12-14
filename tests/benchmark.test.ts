/** The ceiling benchmark's reading of a run (src/devtools/benchmark.ts). */
import { describe, expect, it } from 'vitest';
import { frameCap, type BenchRow } from '../src/devtools/benchmark';

// The 1,000-NPC step of two real iPhone runs, a day apart, same phone and app build.
const row = (frameP50Ms: number, frameP95Ms: number, cpuMs: number, gpuMs: number) =>
  ({ npcs: 1000, interrupted: false, frameP50Ms, frameP95Ms, cpuMs, gpuMs }) as unknown as BenchRow;

describe('benchmark', () => {
  it('spots a device frame cap: frames at a fixed 33 ms slot while the work takes 7 ms', () => {
    expect(frameCap([row(33, 34, 0.49, 6.69)])).toBe(30); // Low Power Mode or a hot phone
    expect(frameCap([row(17, 19, 0.16, 7.12)])).toBeNull(); // running free at 60 fps
    expect(frameCap([row(33, 40, 4, 20)])).toBeNull(); // genuinely slow: the work fills the frame
  });
});
