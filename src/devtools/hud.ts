/**
 * The on-screen developer panel: live stats, map/seed/population controls, capability checks
 * and the benchmark.
 */
export interface HudStats {
  fps: number;
  frameMs: number;
  cpuMs: number;
  /** -1 when the browser doesn't report GPU time. */
  gpuMs: number;
  backend: string;
  simMode: string;
  simNote: string | null;
  crowd: string;
  stepAvg: number;
  stepMax: number;
  simSpeed: number;
  agents: number;
  drawn: number;
  near: number;
  mid: number;
  bumpsPerSecond: number;
  area: number | null;
  paths: number;
  queued: number;
  navBuildMs: number | null;
  navTris: number | null;
  unreachable: number | null;
  player: { x: number; y: number; z: number };
  movement: string;
  look: string;
  /** What the NPC under the crosshair is thinking (the inspector), or '' for nobody. */
  thinking: string;
  /** Who they are (name, temperament, friends, memories, what they've heard), or ''. */
  who: string;
  /** The director's latest event, in words, or ''. */
  event: string;
  /** World clock (seconds since midnight) and its speed. */
  clock: number;
  clockSpeed: number;
  schedule: ScheduleStats | null;
  bodies: number;
  records: number;
  /** Bodies added and removed per second (recent). */
  spawnRate: number;
  despawnRate: number;
  playerChunk: string;
}

import { formatTime } from '../population/clock';
import type { ScheduleStats } from '../population/schedule';
import type { ScenarioInfo } from '../sim/protocol';

export type CapState = 'ok' | 'fallback' | 'missing';
export interface Capability {
  name: string;
  state: CapState;
  detail: string;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id} in the page`);
  return el as T;
};

const fmt = (n: number, digits = 1) => (Number.isFinite(n) ? n.toFixed(digits) : '–');
const int = (n: number) => Math.round(n).toLocaleString('en-US');

export class Hud {
  readonly mapSelect = $<HTMLSelectElement>('map-select');
  readonly seedInput = $<HTMLInputElement>('seed');
  readonly reseed = $<HTMLButtonElement>('reseed');
  readonly npcSelect = $<HTMLSelectElement>('npc-select');
  readonly crowdSelect = $<HTMLSelectElement>('crowd-select');
  readonly shadowSelect = $<HTMLSelectElement>('shadow-select');
  readonly navButton = $<HTMLButtonElement>('btn-nav');
  readonly bodiesButton = $<HTMLButtonElement>('btn-bodies');
  readonly flyButton = $<HTMLButtonElement>('btn-fly');
  readonly respawnButton = $<HTMLButtonElement>('btn-respawn');
  readonly armsButton = $<HTMLButtonElement>('btn-arms');
  readonly phoneButton = $<HTMLButtonElement>('btn-phone');
  readonly replayButton = $<HTMLButtonElement>('btn-replay');
  readonly labelsButton = $<HTMLButtonElement>('btn-labels');
  readonly carrySelect = $<HTMLSelectElement>('carry-select');
  readonly wearSelect = $<HTMLSelectElement>('wear-select');
  readonly raiseButton = $<HTMLButtonElement>('btn-raise');
  readonly benchButton = $<HTMLButtonElement>('btn-bench');
  readonly replayBenchButton = $<HTMLButtonElement>('btn-replay-bench');
  readonly tourButton = $<HTMLButtonElement>('btn-tour');
  readonly copyButton = $<HTMLButtonElement>('btn-copy');
  readonly momentSelect = $<HTMLSelectElement>('moment-select');
  /** The scenario's moments, in menu order (the menu's values are indices into this). */
  moments: Array<{ label: string; time: number; event?: string; certainty?: 'fixed' | 'preventable' | 'forced' }> = [];
  readonly speedButtons = [...document.querySelectorAll<HTMLButtonElement>('#clock [data-speed]')];
  readonly pauseButton = $<HTMLButtonElement>('btn-time-pause');
  private readonly dayStrip = $<HTMLElement>('day-strip');
  private readonly needle = this.dayStrip.querySelector<HTMLElement>('.day-needle')!;
  /** The day the strip shows, [start, end] (s since midnight). */
  private day: [number, number] = [0, 86400];
  /** Called with a time when the strip is clicked. */
  onStripJump: (time: number) => void = () => {};
  private paused = false;
  private stripBound = false;
  private readonly clock = $<HTMLElement>('clock');
  private readonly clockTime = $<HTMLElement>('clock-time');
  private readonly clockPeriod = $<HTMLElement>('clock-period');
  private scenario: ScenarioInfo | null = null;
  private readonly benchStatus = $<HTMLElement>('bench-status');
  private readonly benchOut = $<HTMLPreElement>('bench-out');
  private readonly root = $<HTMLElement>('hud');
  private readonly body = $<HTMLElement>('hud-body');
  private readonly toggle = $<HTMLButtonElement>('hud-toggle');
  private readonly status = $<HTMLElement>('status');
  private readonly caps = $<HTMLUListElement>('caps');
  private readonly cells = new Map<string, HTMLElement>();

  constructor(mapIds: Array<{ id: string; name: string }>, npcCounts: number[]) {
    for (const { id, name } of mapIds) this.mapSelect.append(new Option(name, id));
    for (const n of npcCounts) this.npcSelect.append(new Option(n.toLocaleString('en-US'), String(n)));
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-stat]')) this.cells.set(el.dataset.stat!, el);
    this.toggle.addEventListener('click', () => this.toggleCollapsed());
    this.copyButton.addEventListener('click', () => this.copyResults());
  }

  toggleCollapsed(): void {
    const collapsed = !this.body.hidden;
    this.body.hidden = collapsed;
    this.toggle.textContent = collapsed ? 'Show' : 'Hide';
    this.toggle.setAttribute('aria-expanded', String(!collapsed));
  }

  setPressed(button: HTMLButtonElement, on: boolean): void {
    button.setAttribute('aria-pressed', String(on));
  }

  /** Shows a message over the view; `null` hides it. */
  setStatus(text: string | null, kind: 'info' | 'error' = 'info'): void {
    this.status.hidden = text === null;
    this.status.textContent = text ?? '';
    this.status.dataset.kind = kind;
  }

  /** Shows the NPC count in the menu, adding it if it isn't one of the presets. */
  setNpcCount(n: number): void {
    const v = String(n);
    if (![...this.npcSelect.options].some((o) => o.value === v)) {
      this.npcSelect.append(new Option(n.toLocaleString('en-US'), v));
    }
    this.npcSelect.value = v;
  }

  /** Shows the clock controls for a scenario map, or hides them (null). */
  setScenario(info: ScenarioInfo | null): void {
    this.scenario = info;
    this.clock.hidden = !info;
    this.npcSelect.disabled = !!info;
    this.npcSelect.title = info ? `${info.name}: the population is set by the scenario` : '';
    const placeholder = new Option('a moment…', '');
    placeholder.disabled = true;
    this.moments = info?.moments ?? [];
    this.momentSelect.replaceChildren(placeholder, ...this.moments.map((m, k) => new Option(m.label, String(k))));
    this.momentSelect.value = '';
    this.buildStrip(info);
  }

  /** The day strip: hours, moments (yellow) and timed events such as planes (blue), and a needle. */
  private buildStrip(info: ScenarioInfo | null): void {
    const strip = this.dayStrip;
    strip.replaceChildren(this.needle);
    if (!info) return;
    this.day = info.day;
    const [a, b] = this.day;
    const at = (t: number) => `${((t - a) / (b - a)) * 100}%`;
    for (let h = Math.ceil(a / 3600); h * 3600 <= b; h++) {
      const tick = document.createElement('div');
      tick.className = 'tick';
      tick.style.left = at(h * 3600);
      const label = document.createElement('div');
      label.className = 'hour';
      label.style.left = at(h * 3600);
      label.textContent = `${h}:00`;
      strip.append(tick, label);
    }
    for (const m of info.markers) {
      const el = document.createElement('div');
      el.className = `mark ${m.kind}`;
      el.style.left = at(m.at);
      el.title = `${formatTime(m.at).slice(0, 5)} ${m.label}`;
      strip.append(el);
    }
    if (!this.stripBound) {
      this.stripBound = true;
      strip.addEventListener('click', (e) => {
        const r = strip.getBoundingClientRect();
        const f = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
        this.onStripJump(Math.round(this.day[0] + f * (this.day[1] - this.day[0])));
      });
    }
  }

  /** Moves the strip's needle to a time. */
  setNeedle(time: number): void {
    const [a, b] = this.day;
    this.needle.style.left = `${Math.max(0, Math.min(1, (time - a) / (b - a))) * 100}%`;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.setPressed(this.pauseButton, paused);
  }

  setSpeed(factor: number): void {
    for (const b of this.speedButtons) this.setPressed(b, Number(b.dataset.speed) === factor);
  }

  setBenchStatus(text: string): void {
    this.benchStatus.textContent = text;
  }

  showBenchResult(text: string): void {
    this.benchOut.textContent = text;
    this.benchOut.hidden = false;
    this.copyButton.hidden = false;
  }

  private copyResults(): void {
    const text = this.benchOut.textContent ?? '';
    const selectIt = () => {
      const range = document.createRange();
      range.selectNodeContents(this.benchOut);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      this.setBenchStatus('Selected: copy with Ctrl+C / Cmd+C, or long-press on a phone.');
    };
    try {
      navigator.clipboard.writeText(text).then(
        () => this.setBenchStatus('Copied to the clipboard.'),
        selectIt,
      );
    } catch {
      selectIt();
    }
  }

  setCapabilities(list: Capability[]): void {
    this.caps.replaceChildren(
      ...list.map((c) => {
        const li = document.createElement('li');
        li.dataset.state = c.state;
        li.title = c.detail;
        li.textContent = `${c.name}: ${c.detail}`;
        return li;
      }),
    );
  }

  private set(key: string, text: string, state?: 'ok' | 'warn' | 'bad'): void {
    const el = this.cells.get(key);
    if (!el) return;
    el.textContent = text;
    if (state) el.dataset.state = state;
    else delete el.dataset.state;
  }

  update(s: HudStats): void {
    this.set(
      'fps',
      `${fmt(s.fps, 0)} fps · ${fmt(s.frameMs)} ms · JS ${fmt(s.cpuMs)} ms${s.gpuMs > 0 ? ` · GPU ${fmt(s.gpuMs)} ms` : ''}`,
      s.fps >= 55 ? 'ok' : s.fps >= 30 ? 'warn' : 'bad',
    );
    this.set('renderer', s.backend);
    this.set('sim', s.simNote ? `${s.simMode} (${s.simNote})` : s.simMode, s.simMode === 'worker' ? 'ok' : 'warn');
    this.set(
      'step',
      `${s.crowd} · ${fmt(s.stepAvg, 2)} ms avg · ${fmt(s.stepMax, 1)} ms max`,
      s.stepMax < 20 ? 'ok' : s.stepMax < 33 ? 'warn' : 'bad',
    );
    this.set(
      'speed',
      Number.isFinite(s.simSpeed) ? `${fmt(s.simSpeed, 0)}% of real time` : '–',
      !Number.isFinite(s.simSpeed) ? undefined : s.simSpeed >= 97 ? 'ok' : s.simSpeed >= 80 ? 'warn' : 'bad',
    );
    this.set('agents', `${int(s.agents)} · ${int(s.drawn)} drawn (${int(s.near)} detailed, ${int(s.mid)} mid)`);
    this.set('bumps', `${fmt(s.bumpsPerSecond, 1)} per second`);
    const sc = s.schedule;
    this.set(
      'schedule',
      sc ? `${int(sc.atSlot)} at their spot · ${int(sc.atPlace)} in place · ${int(sc.travelling + sc.waiting)} on the move · ${int(sc.late)} late` : 'none (ambient wanderers)',
      sc ? (sc.late === 0 ? 'ok' : sc.late < sc.scheduled * 0.1 ? 'warn' : 'bad') : undefined,
    );
    this.set(
      'bodies',
      this.scenario
        ? `${int(s.bodies)} of ${int(s.records)} have bodies · ${fmt(s.spawnRate, 0)}/s added, ${fmt(s.despawnRate, 0)}/s removed${s.playerChunk ? ` · you: ${s.playerChunk}` : ''}`
        : `${int(s.bodies)} (everyone)`,
    );
    if (this.scenario) {
      this.clockTime.textContent = formatTime(s.clock).slice(0, 5);
      const p = this.scenario.periods.find((q) => s.clock >= q.start && s.clock < q.end);
      // The speed asked for, and what the simulation is managing when it can't keep up.
      const asked = s.clockSpeed;
      const got = Number.isFinite(s.simSpeed) ? s.simSpeed / 100 : asked;
      const behind = !this.paused && got < asked * 0.85 ? ` (managing ×${got < 10 ? got.toFixed(1) : Math.round(got)})` : '';
      const speed = this.paused ? ' · paused' : asked !== 1 ? ` · ×${asked === 0.5 ? '½' : asked}${behind}` : behind;
      this.clockPeriod.textContent = `${p?.label ?? ''}${speed}`;
    }
    this.set(
      'density',
      s.area ? `${fmt(s.agents / s.area, 2)} people/m² over ${int(s.area)} m²` : '–',
      s.area ? (s.agents / s.area < 1 ? 'ok' : s.agents / s.area < 2 ? 'warn' : 'bad') : undefined,
    );
    this.set('paths', `${int(s.paths)} planned/tick · ${int(s.queued)} waiting`);
    this.set(
      'nav',
      s.navBuildMs === null ? 'building…' : `${fmt(s.navBuildMs, 0)} ms build · ${int(s.navTris ?? 0)} input triangles`,
    );
    this.set(
      'reach',
      s.unreachable === null ? '–' : s.unreachable === 0 ? 'all test points connected' : `${s.unreachable} unreachable pairs`,
      s.unreachable === null ? undefined : s.unreachable === 0 ? 'ok' : 'bad',
    );
    this.set('player', `${fmt(s.player.x)}, ${fmt(s.player.y)}, ${fmt(s.player.z)} · ${s.movement}`);
    this.set('look', s.look);
    this.set('thinking', s.thinking || '– (look at an NPC)');
    this.set('who', s.who || '–');
    this.set('event', s.event || '–');
  }

  /** The day's events, newest first, each with a Go button (onGo: its id); hidden while there are none. */
  setTimeline(rows: ReadonlyArray<{ id: number; t: number; label: string; where: string; status: string; certainty: string; nearMisses: number; canGo: boolean; stages: string }>, onGo: (id: number) => void): void {
    const box = document.getElementById('timeline');
    const list = document.getElementById('timeline-list');
    if (!box || !list) return;
    box.hidden = rows.length === 0;
    list.replaceChildren(
      ...rows.map((r) => {
        const li = document.createElement('li');
        const what = document.createElement('span');
        what.className = 'what';
        const hh = Math.floor(r.t / 3600) % 24;
        const mm = Math.floor(r.t / 60) % 60;
        const sure = r.certainty === 'preventable' ? '' : ` · ${r.certainty}`;
        const near = r.nearMisses ? ` · ${r.nearMisses} near miss${r.nearMisses > 1 ? 'es' : ''}` : '';
        what.textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} ${r.label}${r.where ? `, ${r.where}` : ''} · ${r.status}${sure}${near}`;
        // Hover: how it went, stage by stage.
        what.title = r.stages;
        li.append(what);
        if (r.canGo) {
          const go = document.createElement('button');
          go.type = 'button';
          go.textContent = 'Go';
          go.addEventListener('click', () => {
            onGo(r.id);
            go.blur();
          });
          li.append(go);
        }
        return li;
      }),
    );
  }

  /**
   * The behaviours box: what can be set off, the packs, and the help text; `onSetOff(preset, dry)`
   * (dry: only who would react), `onRules(text)` when asked.
   */
  setupBehaviours(stimuli: readonly string[], packs: readonly string[], help: string, onSetOff: (preset: string, dry: boolean) => void, onRules: (text: string) => void): void {
    const sel = document.getElementById('stim-select') as HTMLSelectElement | null;
    const packSel = document.getElementById('pack-select') as HTMLSelectElement | null;
    const text = document.getElementById('behave-text') as HTMLTextAreaElement | null;
    const helpBtn = document.getElementById('btn-behave-help');
    const helpBox = document.getElementById('behave-help');
    if (!sel || !packSel || !text || !helpBtn || !helpBox) return;
    sel.replaceChildren(...stimuli.map((s) => new Option(s, s)));
    packSel.replaceChildren(new Option('add a pack…', ''), ...packs.map((p) => new Option(p, p)));
    helpBox.textContent = help;
    document.getElementById('btn-stim')?.addEventListener('click', (e) => {
      onSetOff(sel.value, false);
      (e.currentTarget as HTMLElement).blur();
    });
    document.getElementById('btn-stim-dry')?.addEventListener('click', (e) => {
      onSetOff(sel.value, true);
      (e.currentTarget as HTMLElement).blur();
    });
    document.getElementById('btn-behave')?.addEventListener('click', (e) => {
      onRules(text.value);
      (e.currentTarget as HTMLElement).blur();
    });
    packSel.addEventListener('change', () => {
      if (packSel.value) onRules(`pack:${packSel.value}`);
      packSel.value = '';
      packSel.blur();
    });
    helpBtn.addEventListener('click', () => {
      helpBox.hidden = !helpBox.hidden;
      helpBtn.setAttribute('aria-pressed', String(!helpBox.hidden));
      helpBtn.blur();
    });
  }

  /** The selected stimulus preset. */
  get stimulus(): string {
    return (document.getElementById('stim-select') as HTMLSelectElement | null)?.value ?? 'bang';
  }

  /** What came of adding rules: the rules in use, what was added, and any errors. */
  setBehaviours(rules: readonly string[], added: readonly string[], errors: readonly string[]): void {
    const out = document.getElementById('behave-out');
    if (!out) return;
    const lines: string[] = [];
    if (added.length) lines.push(`Added: ${added.join(', ')}`);
    for (const e of errors) lines.push(`✗ ${e}`);
    lines.push(`In use: ${rules.length ? rules.join(', ') : 'none'}`);
    out.textContent = lines.join('\n');
  }

  /** Who would react to a stimulus ahead of the player, by rule, with a few examples. */
  setPreview(preset: string, perceived: number, byRule: Record<string, number>, examples: readonly string[]): void {
    const out = document.getElementById('behave-out');
    if (!out) return;
    const acting = Object.values(byRule).reduce((a, b) => a + b, 0);
    const rules = Object.entries(byRule)
      .sort((a, b) => b[1] - a[1])
      .map(([id, n]) => `  ${id}: ${n}`);
    out.textContent = [`A ${preset} ahead of you: ${perceived} would notice, ${acting} would react (nothing happened).`, ...rules, ...examples.map((e) => `· ${e}`)].join('\n');
  }
}
