/**
 * Replay ceiling: how many people a replay can show at 30 frames a second, next to how many the
 * live world can. On the benchmark map, from its fixed viewpoint, step by step: add people, let
 * them get going, record six seconds of the live world (its frame rate measured meanwhile), then
 * play those six seconds back on a loop for six seconds and measure that. It stops at the first
 * step whose replay falls under 30 frames a second (or after the last).
 *
 * A replay re-simulates nothing, so it should hold 30 frames a second well past the live world's
 * limit, until drawing (and unpacking frames) gives out instead.
 */
import type { PerfSummary } from './recorder';

export const REPLAY_BENCH_COUNTS = [1000, 5000, 10000, 20000, 30000, 50000, 75000, 100000];
const TARGET_FPS = 30;

export interface ReplayBenchRow {
  npcs: number;
  /** The live world: frame rate, and the simulation's speed (% of real time; -1 unknown). */
  live: Pick<PerfSummary, 'fps' | 'low1Fps' | 'frameP95Ms' | 'simSpeedPct'>;
  replay: Pick<PerfSummary, 'fps' | 'low1Fps' | 'frameP95Ms' | 'cpuMs'>;
  /** Frames kept a second while recording, and per-frame costs (ms). */
  recordHz: number;
  packMs: number;
  unpackMs: number;
  /** Memory for a minute of this (MB). */
  mbPerMinute: number;
  drawn: number;
}

export interface ReplayBenchResult {
  kind: 'replay-ceiling';
  at: string;
  rows: ReplayBenchRow[];
  /**
   * Most people the replay showed at 30+ frames a second; and the live world, at 30+ with the
   * simulation keeping up (95% of real time or more). The engine holds 100,000 at most.
   */
  replayMax: number;
  liveMax: number;
  device: Record<string, string | number>;
}

export interface ReplayBenchHost {
  prepare(): Promise<void>;
  setPopulation(n: number): void;
  simCount(): number;
  queued(): number;
  /** Records the live world for `ms`, measuring its frame rate. */
  record(ms: number): Promise<{ live: PerfSummary; hz: number; packMs: number; bytesPerSecond: number }>;
  /** Plays the recording on a loop for `ms`, measuring the frame rate; back to live after. */
  replay(ms: number): Promise<{ summary: PerfSummary; unpackMs: number; drawn: number }>;
  device(): Record<string, string | number>;
  onProgress(text: string): void;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runReplayBenchmark(host: ReplayBenchHost, counts = REPLAY_BENCH_COUNTS): Promise<ReplayBenchResult> {
  await host.prepare();
  const rows: ReplayBenchRow[] = [];
  for (const n of counts) {
    host.onProgress(`${n.toLocaleString()} people: adding them…`);
    host.setPopulation(n);
    const t0 = performance.now();
    while ((host.simCount() < n * 0.98 || host.queued() > n * 0.05) && performance.now() - t0 < 30000) await wait(100);
    await wait(2000);
    host.onProgress(`${n.toLocaleString()} people: recording the live world…`);
    const rec = await host.record(6000);
    host.onProgress(`${n.toLocaleString()} people: playing it back…`);
    const rp = await host.replay(6000);
    const row: ReplayBenchRow = {
      npcs: n,
      live: { fps: rec.live.fps, low1Fps: rec.live.low1Fps, frameP95Ms: rec.live.frameP95Ms, simSpeedPct: rec.live.simSpeedPct },
      replay: { fps: rp.summary.fps, low1Fps: rp.summary.low1Fps, frameP95Ms: rp.summary.frameP95Ms, cpuMs: rp.summary.cpuMs },
      recordHz: rec.hz,
      packMs: rec.packMs,
      unpackMs: rp.unpackMs,
      mbPerMinute: (rec.bytesPerSecond * 60) / 1e6,
      drawn: rp.drawn,
    };
    rows.push(row);
    host.onProgress(`${n.toLocaleString()} people: live ${row.live.fps.toFixed(0)} fps (simulation ${row.live.simSpeedPct}%), replay ${row.replay.fps.toFixed(0)} fps`);
    if (row.replay.fps < TARGET_FPS) break;
  }
  const best = (ok: (r: ReplayBenchRow) => boolean) => rows.filter(ok).reduce((m, r) => Math.max(m, r.npcs), 0);
  const liveOk = (r: ReplayBenchRow) => r.live.fps >= TARGET_FPS && (r.live.simSpeedPct < 0 || r.live.simSpeedPct >= 95);
  return { kind: 'replay-ceiling', at: new Date().toISOString(), rows, replayMax: best((r) => r.replay.fps >= TARGET_FPS), liveMax: best(liveOk), device: host.device() };
}

export function formatReplayResult(r: ReplayBenchResult): string {
  const lines = [
    `Replay ceiling: ${r.replayMax.toLocaleString()} people at ${TARGET_FPS}+ fps in replay; ${r.liveMax.toLocaleString()} live (${TARGET_FPS}+ fps, simulation keeping up).`,
    '',
    'people   live fps  sim %  replay fps (1% low)  unpack ms  pack ms  frames/s  MB/min',
    ...r.rows.map(
      (x) =>
        `${String(x.npcs).padStart(6)}  ${x.live.fps.toFixed(0).padStart(8)}  ${(x.live.simSpeedPct < 0 ? '?' : String(x.live.simSpeedPct)).padStart(5)}  ${x.replay.fps.toFixed(0).padStart(10)} (${x.replay.low1Fps.toFixed(0).padStart(3)})  ${x.unpackMs.toFixed(1).padStart(9)}  ${x.packMs.toFixed(1).padStart(7)}  ${x.recordHz.toFixed(0).padStart(8)}  ${x.mbPerMinute.toFixed(0).padStart(6)}`,
    ),
    ...(r.rows.length && r.rows[r.rows.length - 1]!.replay.fps >= TARGET_FPS ? ['', `Replay held ${TARGET_FPS}+ fps at every step: the ceiling is above the last one (the engine's most).`] : []),
  ];
  return lines.join('\n');
}

