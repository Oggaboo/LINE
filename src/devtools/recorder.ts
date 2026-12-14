/**
 * Records frame and simulation timings, and turns them into the numbers that describe lag:
 * average and 1%-low frame rate, the worst one-second stretch, frame-time percentiles,
 * hitches, main-thread and GPU work, sim tick cost, whether the simulation keeps up with real
 * time, and how many NPCs are stuck waiting for a route.
 */

export interface PerfSummary {
  frames: number;
  seconds: number;
  fps: number;
  /** Frame rate of the slowest 1% of frames. */
  low1Fps: number;
  /** Frame rate of the worst one-second stretch (catches dips like a loading slowdown). */
  worstSecondFps: number;
  frameP50Ms: number;
  frameP95Ms: number;
  frameP99Ms: number;
  /** Frames longer than 50 ms (visible stutter). */
  hitches: number;
  /** Longest single frame. Over a second usually means the page was paused, not slow. */
  maxFrameMs: number;
  /** Main-thread JavaScript per frame (input, physics, NPC upload), excluding GPU waits. */
  cpuMs: number;
  /** GPU time per frame, when the browser reports it (-1 otherwise). */
  gpuMs: number;
  simAvgMs: number;
  simP95Ms: number;
  simMaxMs: number;
  /** Simulated time / real time. Below 100% the simulation is falling behind (slow motion). */
  simSpeedPct: number;
  /** Average share of NPCs waiting for a route. High means route planning can't keep up. */
  waitingPct: number;
}

const pct = (sorted: number[], p: number): number =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! : NaN;

export class PerfRecorder {
  private frames: number[] = [];
  private cpu: number[] = [];
  private gpu: number[] = [];
  private sim: number[] = [];
  private waiting: number[] = [];
  private startReal = 0;
  private startSim: number | null = null;
  private lastSim = 0;
  private lastSimReal = 0;

  reset(): void {
    this.frames = [];
    this.cpu = [];
    this.gpu = [];
    this.sim = [];
    this.waiting = [];
    this.startReal = performance.now();
    this.startSim = null;
  }

  frame(deltaMs: number, cpuMs: number, gpuMs: number): void {
    this.frames.push(deltaMs);
    this.cpu.push(cpuMs);
    if (gpuMs > 0) this.gpu.push(gpuMs);
  }

  /** `realTime` is the simulation thread's own clock (seconds), so delivery delays don't skew it. */
  simSnapshot(stepMs: number[], simTime: number, realTime: number, queued: number, npcs: number): void {
    for (const t of stepMs) this.sim.push(t);
    if (npcs > 0) this.waiting.push(queued / npcs);
    const now = realTime * 1000;
    if (this.startSim === null) {
      this.startSim = simTime;
      this.startReal = now;
    }
    this.lastSim = simTime;
    this.lastSimReal = now;
  }

  /** Frame rate of the worst consecutive one-second stretch. */
  private worstSecond(): number {
    let worst = Infinity;
    let acc = 0;
    let count = 0;
    for (const f of this.frames) {
      acc += f;
      count++;
      if (acc >= 1000) {
        worst = Math.min(worst, (count * 1000) / acc);
        acc = 0;
        count = 0;
      }
    }
    return Number.isFinite(worst) ? worst : this.frames.length / (acc / 1000 || 1);
  }

  summary(): PerfSummary {
    const frames = [...this.frames].sort((a, b) => a - b);
    const sim = [...this.sim].sort((a, b) => a - b);
    const total = this.frames.reduce((s, v) => s + v, 0);
    const slowest = frames.slice(Math.floor(frames.length * 0.99));
    const slowAvg = slowest.reduce((s, v) => s + v, 0) / Math.max(1, slowest.length);
    const realSpan = (this.lastSimReal - this.startReal) / 1000;
    const simSpan = this.startSim === null ? 0 : this.lastSim - this.startSim;
    const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / Math.max(1, x.length);
    const r = (v: number, d = 1) => (Number.isFinite(v) ? +v.toFixed(d) : -1);
    return {
      frames: frames.length,
      seconds: r(total / 1000, 2),
      fps: r(frames.length / (total / 1000)),
      low1Fps: r(1000 / slowAvg),
      worstSecondFps: r(this.worstSecond()),
      frameP50Ms: r(pct(frames, 0.5), 2),
      frameP95Ms: r(pct(frames, 0.95), 2),
      frameP99Ms: r(pct(frames, 0.99), 2),
      hitches: this.frames.filter((f) => f > 50).length,
      maxFrameMs: r(frames[frames.length - 1] ?? NaN, 0),
      cpuMs: r(mean(this.cpu), 2),
      gpuMs: this.gpu.length ? r(mean(this.gpu), 2) : -1,
      simAvgMs: r(mean(sim), 2),
      simP95Ms: r(pct(sim, 0.95), 2),
      simMaxMs: r(sim[sim.length - 1] ?? NaN, 2),
      simSpeedPct: realSpan > 0.5 ? r((simSpan / realSpan) * 100, 0) : -1,
      waitingPct: r(mean(this.waiting) * 100, 1),
    };
  }
}
