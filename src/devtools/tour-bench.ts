/**
 * Tour benchmark: loads a map from cold, jumps to a moment, then walks, drives and flies the
 * route the map declares (`MapDef.tour`), recording every frame.
 *
 * It reports each phase (frame rate, frame-time percentiles, frames over 50 ms, main-thread and
 * GPU time, draw calls) and lists every frame over 50 ms with what happened in it: shader
 * pipelines made, bodies added, time spent on simulation messages, rendering or other script.
 * "From cold" means the page is reloaded first, so shaders are compiled from scratch as when the
 * page is first opened. Results can be copied locally.
 */
import type { Vec3 } from '../core/math';
import type { MapDef } from '../world/map';

/** A frame longer than this is a visible hitch. */
export const HITCH_MS = 50;
/** Main-thread work over this in one frame is named as a hitch's cause. */
const CAUSE_MS = 16;
/** So many bodies added in one frame are named as a cause (one or two cost nothing to see). */
const BODIES_AT_ONCE = 20;
export const TOUR_LEGS = {
  walk: { speed: 1.4, eye: 1.6, pitch: -0.05 },
  drive: { speed: 10, eye: 1.2, pitch: -0.03 },
  fly: { speed: 15, eye: 40, pitch: -0.5 },
} as const;
export type TourLeg = keyof typeof TOUR_LEGS;
const WALK_SEC = 30;
/** After the map is ready: until the number of bodies holds still for 2 s, at most this long. */
const SETTLE_MAX_SEC = 15;
const JUMP_SEC = 10;
/** The camera looks this far ahead along the route, so it turns before a corner, not at it. */
const LOOK_AHEAD = 8;

/** One frame, recorded by the game while a tour runs. */
export interface FrameSample {
  /** When the frame started (performance.now()). */
  t: number;
  /** Time until the next frame started (ms); NaN for the last frame. */
  ms: number;
  /** Main-thread script before rendering (ms). */
  cpu: number;
  /** The render call on the main thread (ms). */
  render: number;
  /** Simulation messages handled after this frame, before the next (ms). */
  msg: number;
  /** GPU ms of a recent frame, or -1. */
  gpu: number;
  /** Shader pipelines made during this frame. */
  pipes: number;
  /** Bodies added since the previous frame. */
  spawned: number;
  bodies: number;
  draws: number;
  tris: number;
  x: number;
  z: number;
}

export interface TourView {
  position: Vec3;
  yaw: number;
  pitch: number;
}

/** A route as a function of distance travelled: camera position and heading. */
export interface TourPath {
  length: number;
  at(distance: number): TourView;
}

/**
 * The route at a leg's eye height (above each point, or at that height for flying), facing
 * along it. Yaw follows the map convention: yaw θ faces (−sin θ, −cos θ).
 */
export function tourPath(route: Vec3[], leg: TourLeg): TourPath {
  const { eye, pitch } = TOUR_LEGS[leg];
  const cum = [0];
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]!;
    const b = route[i]!;
    cum.push(cum[i - 1]! + Math.hypot(b.x - a.x, b.z - a.z));
  }
  const length = cum[cum.length - 1]!;
  const point = (d: number): Vec3 => {
    const s = Math.max(0, Math.min(length, d));
    let i = 1;
    while (i < cum.length - 1 && cum[i]! < s) i++;
    const a = route[i - 1]!;
    const b = route[i] ?? a;
    const span = cum[i]! - cum[i - 1]!;
    const f = span > 0 ? (s - cum[i - 1]!) / span : 0;
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
  };
  return {
    length,
    at(distance) {
      const p = point(distance);
      // Near the end there is nothing ahead: look along the last stretch instead.
      const ahead = point(Math.min(length, distance + LOOK_AHEAD));
      const back = distance + LOOK_AHEAD > length ? point(length - LOOK_AHEAD) : p;
      const dx = ahead.x - back.x;
      const dz = ahead.z - back.z;
      const yaw = dx === 0 && dz === 0 ? 0 : Math.atan2(-dx, -dz);
      const y = leg === 'fly' ? eye : p.y + eye;
      return { position: { x: p.x, y, z: p.z }, yaw, pitch };
    },
  };
}

export interface TourPhaseMark {
  name: string;
  t0: number;
  t1: number;
  /** The page was hidden at some point (screen locked, app in background). */
  interrupted: boolean;
}

export interface TourPhase {
  name: string;
  interrupted: boolean;
  seconds: number;
  frames: number;
  fps: number;
  /** Frame rate of the slowest 1% of frames. */
  low1Fps: number;
  worstSecondFps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  /** Frames over HITCH_MS. */
  hitches: number;
  /** Averages per frame (ms). */
  cpuMs: number;
  renderMs: number;
  msgMs: number;
  /** -1 when the browser doesn't report GPU time. */
  gpuMs: number;
  draws: number;
  triangles: number;
  bodies: number;
  /** Shader pipelines made and bodies added during the phase. */
  pipelines: number;
  spawned: number;
}

export interface TourHitch {
  /** Seconds from the start of loading. */
  at: number;
  phase: string;
  ms: number;
  cpu: number;
  render: number;
  msg: number;
  pipes: number;
  spawned: number;
  x: number;
  z: number;
  /** What happened in the frame: shaders, bodies, messages, render, script; or unaccounted. */
  causes: string[];
}

export interface TourMilestones {
  /** Seconds from the start of loading until the navmesh was ready, the first body appeared,
   * and the number of bodies held still. -1: didn't happen. */
  navReadySec: number;
  firstBodiesSec: number;
  settledSec: number;
}

export interface TourResult {
  kind: 'tour';
  build: string;
  createdAt: string;
  map: string;
  /** Loaded from a fresh page (shaders compiled from scratch). */
  cold: boolean;
  graphics: string;
  device: Record<string, string | number>;
  milestones: TourMilestones;
  phases: TourPhase[];
  hitches: TourHitch[];
  /** One row a second: [s, frames, worst frame ms, cpu ms, render ms, msg ms, gpu ms, bodies, draw calls]. */
  timeline: number[][];
}

const pct = (sorted: number[], p: number): number =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! : NaN;
const avg = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const r1 = (x: number): number => (Number.isFinite(x) ? Math.round(x * 10) / 10 : -1);

/** Why a frame was slow, from what ran in it. */
export function hitchCauses(s: FrameSample): string[] {
  const c: string[] = [];
  if (s.pipes > 0) c.push('shaders');
  if (s.spawned >= BODIES_AT_ONCE) c.push('bodies');
  if (s.msg >= CAUSE_MS) c.push('messages');
  if (s.render >= CAUSE_MS) c.push('render');
  if (s.cpu >= CAUSE_MS) c.push('script');
  // None of those: the GPU, garbage collection, or the browser itself.
  if (c.length === 0) c.push('unaccounted');
  return c;
}

/** Phases, hitches and a per-second timeline from the recorded frames. */
export function summariseTour(
  samples: FrameSample[],
  marks: TourPhaseMark[],
  milestones: TourMilestones,
  meta: Omit<TourResult, 'milestones' | 'phases' | 'hitches' | 'timeline'>,
): TourResult {
  const start = marks[0]?.t0 ?? samples[0]?.t ?? 0;
  const phases: TourPhase[] = [];
  const hitches: TourHitch[] = [];
  for (const m of marks) {
    const fr = samples.filter((s) => s.t >= m.t0 && s.t < m.t1 && Number.isFinite(s.ms));
    const ms = fr.map((s) => s.ms).sort((a, b) => a - b);
    const total = ms.reduce((a, b) => a + b, 0);
    // The worst one-second stretch: frames counted in each whole second of the phase.
    let worstSecondFps = Infinity;
    for (let t = m.t0; t + 1000 <= m.t1; t += 1000) worstSecondFps = Math.min(worstSecondFps, fr.filter((s) => s.t >= t && s.t < t + 1000).length);
    const gpu = fr.map((s) => s.gpu).filter((g) => g > 0);
    phases.push({
      name: m.name,
      interrupted: m.interrupted,
      seconds: r1((m.t1 - m.t0) / 1000),
      frames: fr.length,
      fps: r1(total > 0 ? (fr.length * 1000) / total : 0),
      low1Fps: r1(1000 / pct(ms, 0.99)),
      worstSecondFps: Number.isFinite(worstSecondFps) ? worstSecondFps : -1,
      p50Ms: r1(pct(ms, 0.5)),
      p95Ms: r1(pct(ms, 0.95)),
      p99Ms: r1(pct(ms, 0.99)),
      maxMs: r1(ms[ms.length - 1] ?? NaN),
      hitches: ms.filter((x) => x > HITCH_MS).length,
      cpuMs: r1(avg(fr.map((s) => s.cpu))),
      renderMs: r1(avg(fr.map((s) => s.render))),
      msgMs: r1(avg(fr.map((s) => s.msg))),
      gpuMs: gpu.length ? r1(avg(gpu)) : -1,
      draws: Math.round(avg(fr.map((s) => s.draws)) || 0),
      triangles: Math.round(avg(fr.map((s) => s.tris)) || 0),
      bodies: Math.round(avg(fr.map((s) => s.bodies)) || 0),
      pipelines: fr.reduce((a, s) => a + s.pipes, 0),
      spawned: fr.reduce((a, s) => a + s.spawned, 0),
    });
    for (const s of fr) {
      if (s.ms <= HITCH_MS) continue;
      hitches.push({
        at: r1((s.t - start) / 1000),
        phase: m.name,
        ms: r1(s.ms),
        cpu: r1(s.cpu),
        render: r1(s.render),
        msg: r1(s.msg),
        pipes: s.pipes,
        spawned: s.spawned,
        x: Math.round(s.x),
        z: Math.round(s.z),
        causes: hitchCauses(s),
      });
    }
  }
  const timeline: number[][] = [];
  const end = marks[marks.length - 1]?.t1 ?? start;
  for (let t = start, sec = 0; t < end; t += 1000, sec++) {
    const fr = samples.filter((s) => s.t >= t && s.t < t + 1000 && Number.isFinite(s.ms));
    if (!fr.length) continue;
    const gpu = fr.map((s) => s.gpu).filter((g) => g > 0);
    timeline.push([
      sec,
      fr.length,
      r1(Math.max(...fr.map((s) => s.ms))),
      r1(avg(fr.map((s) => s.cpu))),
      r1(avg(fr.map((s) => s.render))),
      r1(avg(fr.map((s) => s.msg))),
      gpu.length ? r1(avg(gpu)) : -1,
      fr[fr.length - 1]!.bodies,
      fr[fr.length - 1]!.draws,
    ]);
  }
  return { ...meta, milestones, phases, hitches, timeline };
}

/** What the tour needs from the game. */
export interface TourHost {
  /** Loads the tour's map afresh and resolves when its navmesh is ready (warm runs only). */
  load(): Promise<void>;
  navReady(): boolean;
  bodies(): number;
  /** Jumps the world clock to a time (s since midnight). */
  jump(time: number): void;
  /** Moves the camera every frame; null gives it back to the player. */
  setView(view: ((now: number) => TourView) | null): void;
  /** The frames recorded so far. */
  samples(): FrameSample[];
  meta(): Omit<TourResult, 'milestones' | 'phases' | 'hitches' | 'timeline'>;
  onProgress(text: string): void;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs the tour. `loadStart` is when loading began: the page's start for a cold run (the map is
 * already loading), or null to load the map now.
 */
export async function runTour(host: TourHost, tour: NonNullable<MapDef['tour']>, loadStart: number | null): Promise<TourResult> {
  let hidden = false;
  const onVis = () => {
    if (document.visibilityState !== 'visible') hidden = true;
  };
  document.addEventListener('visibilitychange', onVis);
  const marks: TourPhaseMark[] = [];
  const phase = (name: string, t0: number) => {
    marks.push({ name, t0, t1: performance.now(), interrupted: hidden });
    hidden = false;
  };
  const milestones: TourMilestones = { navReadySec: -1, firstBodiesSec: -1, settledSec: -1 };
  try {
    host.onProgress('Loading the map…');
    const t0 = loadStart ?? performance.now();
    if (loadStart === null) await host.load();
    const deadline = t0 + 120000;
    while (!host.navReady()) {
      if (performance.now() > deadline) throw new Error('the map did not load within 2 minutes');
      await wait(50);
    }
    const sec = () => Math.round((performance.now() - t0) / 100) / 10;
    milestones.navReadySec = sec();
    const bodiesBy = performance.now() + 20000;
    while (host.bodies() === 0 && performance.now() < bodiesBy) await wait(50);
    if (host.bodies() > 0) milestones.firstBodiesSec = sec();
    // Settled: the number of bodies hasn't changed for 2 s.
    let last = host.bodies();
    let since = performance.now();
    const settleBy = performance.now() + SETTLE_MAX_SEC * 1000;
    while (performance.now() < settleBy) {
      await wait(100);
      const b = host.bodies();
      if (b !== last) {
        last = b;
        since = performance.now();
      } else if (performance.now() - since >= 2000) {
        milestones.settledSec = sec();
        break;
      }
    }
    phase('load', t0);

    if (tour.at !== undefined) {
      host.onProgress('Jumping to the moment…');
      const tj = performance.now();
      host.jump(tour.at);
      await wait(JUMP_SEC * 1000);
      phase('jump', tj);
    }

    for (const leg of ['walk', 'drive', 'fly'] as const) {
      const path = tourPath(tour.route, leg);
      const { speed } = TOUR_LEGS[leg];
      const seconds = leg === 'walk' ? Math.min(WALK_SEC, path.length / speed) : path.length / speed;
      host.onProgress(`Tour: ${leg === 'walk' ? 'walking' : leg === 'drive' ? 'driving' : 'flying'} (${Math.round(seconds)} s)…`);
      const tl = performance.now();
      host.setView((now) => path.at(((now - tl) / 1000) * speed));
      await wait(seconds * 1000);
      phase(leg, tl);
    }
  } finally {
    host.setView(null);
    document.removeEventListener('visibilitychange', onVis);
  }
  return summariseTour(host.samples(), marks, milestones, host.meta());
}

export function formatTour(r: TourResult): string {
  const m = r.milestones;
  const head = 'phase   secs  fps  1%low  worst1s  p50  p95  max  >50ms  cpu  render  msgs  gpu  draws  shaders  bodies+';
  const lines = r.phases.map((p) =>
    [
      p.name.padEnd(6),
      String(p.seconds).padStart(5),
      String(p.fps).padStart(5),
      String(p.low1Fps).padStart(6),
      String(p.worstSecondFps).padStart(8),
      String(p.p50Ms).padStart(5),
      String(p.p95Ms).padStart(5),
      String(p.maxMs).padStart(5),
      String(p.hitches).padStart(6),
      String(p.cpuMs).padStart(5),
      String(p.renderMs).padStart(7),
      String(p.msgMs).padStart(5),
      String(p.gpuMs).padStart(5),
      String(p.draws).padStart(6),
      String(p.pipelines).padStart(8),
      String(p.spawned).padStart(8),
      p.interrupted ? '  (page was hidden)' : '',
    ].join(' '),
  );
  const causes = new Map<string, number>();
  for (const h of r.hitches) for (const c of h.causes) causes.set(c, (causes.get(c) ?? 0) + 1);
  const worst = [...r.hitches].sort((a, b) => b.ms - a.ms).slice(0, 8);
  return [
    `Tour of ${r.map} (${r.cold ? 'from a fresh page' : 'page already warm'}) · ${r.graphics}`,
    `Navmesh ready ${m.navReadySec} s · first people ${m.firstBodiesSec} s · settled ${m.settledSec} s`,
    head,
    ...lines,
    `Frames over ${HITCH_MS} ms: ${r.hitches.length}${causes.size ? ` (${[...causes].map(([c, n]) => `${c} ${n}`).join(', ')})` : ''}`,
    ...worst.map((h) => `  ${h.at} s ${h.phase}: ${h.ms} ms · ${h.causes.join('+')} · script ${h.cpu}, render ${h.render}, msgs ${h.msg}, shaders ${h.pipes}, bodies ${h.spawned}`),
  ].join('\n');
}

