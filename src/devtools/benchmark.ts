/**
 * Ceiling benchmark: on the City map, from a fixed viewpoint, adds NPCs step by step until the
 * frame rate, the simulation or route planning gives out.
 *
 * Each step has two phases, recorded separately:
 *  - loading: from adding the NPCs until all of them have a route (the dip you see while a
 *    crowd "loads in"),
 *  - steady: six seconds once everyone is walking.
 * A per-second timeline of the whole run can be copied from the local benchmark UI.
 */
import type { PerfSummary } from './recorder';

export const BENCH_MAP = 'city';
export const BENCH_COUNTS = [1000, 5000, 10000, 20000, 30000, 40000, 50000, 65000, 80000, 100000];
const SETTLE_MS = 2000;
const MEASURE_MS = 6000;
const ROUTING_TIMEOUT_MS = 25000;

/** A step "fails" below this frame rate or simulation speed, or with this many NPCs waiting. */
const FAIL_FPS = 24;
const FAIL_SIM_SPEED = 90;
const FAIL_WAITING_PCT = 10;

export interface LoadPhase {
  /** The page was paused during loading, so its frame numbers don't count. */
  interrupted: boolean;
  /** Seconds until every new NPC had a route (-1: didn't finish within 25 s). */
  routingSec: number;
  worstSecondFps: number;
  hitches: number;
  fps: number;
}

export interface BenchRow extends PerfSummary {
  npcs: number;
  /** True if the page was paused (screen locked, app in background) and the retry was too. */
  interrupted: boolean;
  drawn: number;
  detailed: number;
  mid: number;
  bumpsPerSecond: number;
  load: LoadPhase;
}

export interface BenchSummary {
  /** Most NPCs at 55+ fps with 1% lows of 40+ fps. */
  smoothMax: number;
  /** Most NPCs at 30+ fps with the simulation at full speed. */
  playableMax: number;
  /** First count that failed, or null if every step passed. */
  ceiling: number | null;
  /** What gave out first at the ceiling. */
  limitedBy: 'frame rate' | 'simulation' | 'route planning' | 'none';
  /** Worst one-second frame rate seen while any step was loading. */
  worstLoadingFps: number;
  /**
   * The last passing step measured again at the end. A much slower simulation the second time
   * means the device throttled (usually heat), not that the engine slowed down.
   */
  heatCheck: { npcs: number; simMsBefore: number; simMsAfter: number; slowdownPct: number } | null;
  /**
   * The frame rate the device held the page to, when it did: frames waiting for a fixed slot
   * (about 33 ms for 30 fps) while the frame's own work took well under half of it. iOS does
   * this to web pages in Low Power Mode and when the phone is hot. Null when frames ran free.
   */
  frameCap?: number | null;
}

export interface BenchResult {
  build: string;
  createdAt: string;
  map: string;
  crowd: string;
  simThread: string;
  graphics: string;
  device: Record<string, string | number>;
  summary: BenchSummary;
  rows: BenchRow[];
  /** One sample per second: [seconds, NPCs, fps, JS ms, GPU ms (-1 n/a), sim ms, NPCs waiting]. */
  timeline: number[][];
}

export interface LiveCounters {
  frames: number;
  cpuMs: number;
  gpuMs: number;
  gpuFrames: number;
  simMs: number;
  queued: number;
  npcs: number;
}

/** What the benchmark needs from the game. */
export interface BenchHost {
  /** Loads the benchmark map if needed and resolves once it is ready. */
  prepare(): Promise<void>;
  setPopulation(n: number): void;
  /** Current NPC count reported by the simulation. */
  simCount(): number;
  /** NPCs currently waiting for a route. */
  queued(): number;
  startRecording(which: 'load' | 'steady'): void;
  summary(which: 'load' | 'steady'): PerfSummary;
  counters(): LiveCounters;
  drawStats(): { drawn: number; detailed: number; mid: number; bumpsPerSecond: number };
  info(): { map: string; crowd: string; simThread: string; graphics: string; gpu: string };
  onProgress(text: string): void;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > timeoutMs) return false;
    await wait(50);
  }
  return true;
}

export function deviceInfo(gpu: string): Record<string, string | number> {
  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    userAgent: nav.userAgent,
    cores: nav.hardwareConcurrency ?? -1,
    memoryGB: nav.deviceMemory ?? -1,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    pixelRatio: +window.devicePixelRatio.toFixed(2),
    gpu,
  };
}

function failure(r: BenchRow): BenchSummary['limitedBy'] | null {
  if (r.interrupted) return null; // a paused page says nothing about the engine
  if (r.simSpeedPct >= 0 && r.simSpeedPct < FAIL_SIM_SPEED) return 'simulation';
  if (r.waitingPct > FAIL_WAITING_PCT) return 'route planning';
  if (r.fps < FAIL_FPS) return 'frame rate';
  return null;
}

export function summarise(rows: BenchRow[]): BenchSummary {
  let smoothMax = 0;
  let playableMax = 0;
  let ceiling: number | null = null;
  let limitedBy: BenchSummary['limitedBy'] = 'none';
  let worstLoadingFps = Infinity;
  for (const r of rows) {
    if (r.interrupted) continue;
    const healthy = r.simSpeedPct >= 95 && r.waitingPct <= FAIL_WAITING_PCT;
    if (r.fps >= 55 && r.low1Fps >= 40 && healthy) smoothMax = r.npcs;
    if (r.fps >= 30 && healthy) playableMax = r.npcs;
    if (!r.load.interrupted) worstLoadingFps = Math.min(worstLoadingFps, r.load.worstSecondFps);
    const why = failure(r);
    if (ceiling === null && why) {
      ceiling = r.npcs;
      limitedBy = why;
    }
  }
  return {
    smoothMax,
    playableMax,
    ceiling,
    limitedBy,
    worstLoadingFps: Number.isFinite(worstLoadingFps) ? worstLoadingFps : -1,
    heatCheck: null,
    frameCap: frameCap(rows),
  };
}

/**
 * Whether the device held the page below the display's rate: on the lightest step, frames sit at
 * a fixed interval well above what the frame's work takes (JavaScript plus GPU, under 40% of the
 * interval). Returns the capped rate (e.g. 30) or null.
 */
export function frameCap(rows: BenchRow[]): number | null {
  // The lightest step: there the frame's own work is smallest, so a fixed slot shows clearest.
  const r = rows.find((x) => !x.interrupted && x.frameP50Ms > 0);
  if (!r) return null;
  const work = r.cpuMs + Math.max(0, r.gpuMs);
  const steady = r.frameP95Ms - r.frameP50Ms <= 3;
  return r.frameP50Ms >= 22 && steady && work < 0.4 * r.frameP50Ms ? Math.round(1000 / r.frameP50Ms) : null;
}

/** Keeps the screen on during the run (phones lock after a minute or so, pausing the page). */
export async function keepAwake(): Promise<() => void> {
  type Lock = { release(): Promise<void> };
  const wl = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<Lock> } }).wakeLock;
  if (!wl) return () => {};
  let lock: Lock | null = null;
  const acquire = async () => {
    try {
      lock = await wl.request('screen');
    } catch {
      lock = null; // refused: pause detection still protects the results
    }
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') void acquire();
  };
  await acquire();
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    void lock?.release().catch(() => {});
  };
}

/** Tracks whether the page was hidden (locked screen, other app) since the last reset. */
function pauseWatch() {
  let hidden = document.visibilityState !== 'visible';
  const on = () => {
    if (document.visibilityState !== 'visible') hidden = true;
  };
  document.addEventListener('visibilitychange', on);
  return {
    reset: () => {
      hidden = document.visibilityState !== 'visible';
    },
    wasHidden: () => hidden,
    stop: () => document.removeEventListener('visibilitychange', on),
  };
}

/**
 * Was the page paused (not just slow)? Hidden, drew nothing, or one long gap inside an otherwise
 * healthy frame rate. Consistently slow frames are a real result and are not treated as a pause.
 */
const paused = (s: PerfSummary, hidden: boolean) => hidden || s.frames === 0 || (s.maxFrameMs > 1000 && s.fps >= 20);

export async function runBenchmark(host: BenchHost, counts = BENCH_COUNTS): Promise<BenchResult> {
  host.onProgress('Loading the City map…');
  const release = await keepAwake();
  const watch = pauseWatch();
  const rows: BenchRow[] = [];
  const timeline: number[][] = [];
  const t0 = performance.now();
  let sampler: ReturnType<typeof setInterval> | null = null;

  /** Loads `npcs` and measures it; one retry if the page was paused. */
  const measure = async (npcs: number, label: string): Promise<BenchRow> => {
    let row: BenchRow | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      host.onProgress(`${label}, loading…${attempt ? ' (again: the page was paused)' : ''}`);
      watch.reset();
      host.startRecording('load');
      const loadStart = performance.now();
      host.setPopulation(npcs);
      await waitFor(() => host.simCount() === npcs, 30000);
      // People keep finishing trips and asking for new routes, so the queue is rarely empty at
      // large counts: "routed" means at most 1% (or 50) still waiting.
      const routed = await waitFor(() => host.queued() <= Math.max(50, npcs * 0.01), ROUTING_TIMEOUT_MS);
      const routingSec = routed ? +((performance.now() - loadStart) / 1000).toFixed(1) : -1;
      await wait(SETTLE_MS);
      const load = host.summary('load');
      const loadPaused = paused(load, watch.wasHidden());

      host.onProgress(`${label}, measuring…`);
      watch.reset();
      host.startRecording('steady');
      await wait(MEASURE_MS);
      const steady = host.summary('steady');
      const draw = host.drawStats();
      row = {
        npcs,
        interrupted: paused(steady, watch.wasHidden()),
        drawn: draw.drawn,
        detailed: draw.detailed,
        mid: draw.mid,
        bumpsPerSecond: +draw.bumpsPerSecond.toFixed(1),
        ...steady,
        load: {
          interrupted: loadPaused,
          routingSec,
          worstSecondFps: load.worstSecondFps,
          hitches: load.hitches,
          fps: load.fps,
        },
      };
      if (!row.interrupted) break;
    }
    return row!;
  };

  try {
    await host.prepare();
    let last = host.counters();
    sampler = setInterval(() => {
      const c = host.counters();
      const frames = c.frames - last.frames;
      timeline.push([
        Math.round((performance.now() - t0) / 1000),
        c.npcs,
        frames,
        +((c.cpuMs - last.cpuMs) / Math.max(1, frames)).toFixed(2),
        c.gpuFrames > last.gpuFrames ? +((c.gpuMs - last.gpuMs) / (c.gpuFrames - last.gpuFrames)).toFixed(2) : -1,
        +c.simMs.toFixed(2),
        c.queued,
      ]);
      last = c;
    }, 1000);

    for (const [k, npcs] of counts.entries()) {
      const row = await measure(npcs, `Step ${k + 1}/${counts.length}: ${npcs.toLocaleString('en-US')} NPCs`);
      rows.push(row);
      if (failure(row)) break; // found the ceiling
    }
    const summary = summarise(rows);
    // Heat check: measure the last passing step again and compare.
    const passing = rows.filter((r) => !r.interrupted && !failure(r));
    const lastPass = passing[passing.length - 1];
    if (lastPass && rows.length > 1) {
      const again = await measure(lastPass.npcs, `Heat check: ${lastPass.npcs.toLocaleString('en-US')} NPCs again`);
      if (!again.interrupted) {
        summary.heatCheck = {
          npcs: lastPass.npcs,
          simMsBefore: lastPass.simAvgMs,
          simMsAfter: again.simAvgMs,
          slowdownPct: Math.round((again.simAvgMs / Math.max(0.01, lastPass.simAvgMs) - 1) * 100),
        };
      }
    }
    const info = host.info();
    return {
      build: 'sprint-6a',
      createdAt: new Date().toISOString(),
      map: info.map,
      crowd: info.crowd,
      simThread: info.simThread,
      graphics: info.graphics,
      device: deviceInfo(info.gpu),
      summary,
      rows,
      timeline,
    };
  } finally {
    if (sampler) clearInterval(sampler);
    watch.stop();
    release();
  }
}

const n = (v: number) => v.toLocaleString('en-US');
const ms = (v: number) => (v < 0 ? '  n/a' : String(v).padStart(5));

/** A plain-text report, for the panel and for copying. */
export function formatResult(r: BenchResult): string {
  const s = r.summary;
  const head = '   NPCs  drawn   fps 1%low  jsMs gpuMs simMs simSpd wait% | load: worst1s hitch routed';
  const lines = r.rows.map((x) =>
    [
      n(x.npcs).padStart(7),
      n(x.drawn).padStart(6),
      String(x.fps).padStart(5),
      String(x.low1Fps).padStart(5),
      String(x.cpuMs).padStart(5),
      ms(x.gpuMs),
      String(x.simAvgMs).padStart(5),
      `${x.simSpeedPct}%`.padStart(6),
      `${x.waitingPct}%`.padStart(5),
      '|',
      String(x.load.worstSecondFps).padStart(13),
      String(x.load.hitches).padStart(5),
      (x.load.routingSec < 0 ? '>25s' : `${x.load.routingSec}s`).padStart(6),
      x.interrupted ? ' (page was paused: not counted)' : x.load.interrupted ? ' (paused while loading)' : '',
    ].join(' '),
  );
  const heat = s.heatCheck;
  const cap = s.frameCap;
  return [
    ...(cap
      ? [
          `Device frame cap: the page was held to ${cap} fps while each frame's work took a fraction of that (iOS does this in Low Power Mode or when the phone is hot), so "Smooth" can't be measured on this run`,
        ]
      : []),
    `Smooth (55+ fps): up to ${n(s.smoothMax)} NPCs`,
    `Playable (30+ fps): up to ${n(s.playableMax)} NPCs`,
    s.ceiling === null ? 'Ceiling: above the largest step tested' : `Ceiling: ${n(s.ceiling)} NPCs (limited by ${s.limitedBy})`,
    `Worst 1-second frame rate while NPCs were loading: ${s.worstLoadingFps} fps`,
    heat
      ? `Heat check: ${n(heat.npcs)} NPCs again at the end: simulation ${heat.simMsBefore} → ${heat.simMsAfter} ms per tick (${heat.slowdownPct >= 0 ? '+' : ''}${heat.slowdownPct}%)${heat.slowdownPct > 25 ? ': the device throttled' : ''}`
      : 'Heat check: not run',
    'GPU ms adds up render passes; Apple GPUs overlap passes, so on iPhone treat it as a trend only.',
    '',
    `CROWDLINE ${r.build} · ${r.map} · ${r.crowd} · sim ${r.simThread} · ${r.graphics}`,
    `${r.device.gpu} · ${r.device.cores} cores · ${r.device.viewport}@${r.device.pixelRatio}x`,
    head,
    ...lines,
  ].join('\n');
}

