/**
 * Wires everything together on the main thread: renderer, player, input, HUD, benchmark and
 * the simulation host.
 */
import { BEHAVIOUR_PACKS, describeBehaviours, STIMULUS_PRESETS } from '../social/behaviours';
import type { CrowdKind } from '../crowd/types';
import { BENCH_COUNTS, BENCH_MAP, deviceInfo, formatResult, keepAwake, runBenchmark } from '../devtools/benchmark';
import { Hud, type Capability } from '../devtools/hud';
import { PerfRecorder } from '../devtools/recorder';
import { formatReplayResult, REPLAY_BENCH_COUNTS, runReplayBenchmark } from '../devtools/replay-bench';
import { formatTour, runTour, type FrameSample, type TourView } from '../devtools/tour-bench';
import { formatTime } from '../population/clock';
import { ReplayPlayer, ReplayRecorder } from '../replay/replay';
import { Input } from '../input/input';
import { initPhysics, Player } from '../player/player';
import { SceneView, type ShadowQuality } from '../render/scene';
import { SpeechBubbles } from '../render/speech-bubbles';
import { Labels } from '../render/labels';
import { CARRY, WEAR } from '../social/signals';
import type { ScheduleStats } from '../population/schedule';
import { AGENT_STRIDE, F_RECORD, SIM_DT, type FromSim } from '../sim/protocol';
import { MAP_IDS, loadMap } from '../world/maps';
import type { MapDef } from '../world/map';
import { createSimHost, type SimHost, type SimMode, type WorkerFactory } from './sim-host';
import { StreetSound } from '../audio/street-sound';
import { crossingLights } from '../traffic/lanes';

export interface GameOptions {
  mapId: string;
  seed: number;
  npcs: number;
  crowd: CrowdKind;
  simMode: SimMode;
  forceWebGL: boolean;
  /** Simulation worker for a game with its own maps (registered in the worker too). */
  worker?: WorkerFactory;
}

const PLAYER_SYNC_MS = 100;
export const NPC_PRESETS = [0, 100, 500, 1000, 2000, 5000, 10000, 20000, 30000, 50000, 75000, 100000];

export class Game {
  view!: SceneView;
  private player: Player | null = null;
  private input!: Input;
  private hud!: Hud;
  private sim!: SimHost;
  private map!: MapDef;
  private seed: number;
  private npcs: number;
  private crowd: CrowdKind;
  private last = performance.now();
  private frameTimes: number[] = [];
  private cpuTimes: number[] = [];
  private lastHud = 0;
  private lastPlayerSync = 0;
  private simCount = 0;
  private stats = { stepAvg: NaN, stepMax: NaN, crowd: '', paths: 0, queued: 0 };
  private clock = { time: 0, speed: 1, schedule: null as ScheduleStats | null };
  /** When the clock was last heard from (ms), to carry it on smoothly between snapshots. */
  private clockAt = 0;
  /** Paused by the time controls. */
  private timePaused = false;
  private lod = { bodies: 0, records: 0, chunk: '' };
  /** Latest door and light state from the simulation. */
  private world: { doors: Float32Array; lights: Uint8Array } | null = null;
  /** What the player is looking at: a door or switch index, a person (record id), or null. */
  private target: { kind: 'door' | 'switch' | 'person'; index: number } | null = null;
  private readonly prompt = document.getElementById('prompt') as HTMLElement;
  private bubbles!: SpeechBubbles;
  /** Labels over people and buildings near the player, and the feed. */
  private labels!: Labels;
  /** What the player carries and wears, and whether it's raised (sent to the simulation). */
  private signals = { carry: 'none', wear: 'own', raised: false };
  /** The street's sound (src/audio): starts on the first tap or key; M mutes it. */
  private readonly sound = new StreetSound();
  /** The NPC under the crosshair (record id), what it's thinking, and when we last looked. */
  private inspected: number | null = null;
  /** How far away they are (m), and what E on them would do ("step in", "say hello"). */
  private inspectedDist = Infinity;
  /** What E and G would do to the person under the crosshair (from the simulation), or null. */
  private actLabel: { use: string; alt: string } | null = null;
  private who = '';
  /** People nearby the player can act on about an event (record id, what E does), from the simulation. */
  private actionable: Array<{ record: number; act: string; alt?: string }> = [];
  /** What E and G do to the person targeted (from actionable, or the inspector's actLabel). */
  private targetAct = '';
  private targetAlt = '';
  private thinking = '';
  /** The director's latest event, in words. */
  private event = '';
  private lastInspect = 0;
  private lodWindow: Array<[number, number, number]> = [];
  private bumpWindow: Array<[number, number]> = [];
  private speedWindow: Array<[number, number]> = [];
  private nav: { buildMs: number; tris: number; unreachable: number; area: number } | null = null;
  private recorders = { load: new PerfRecorder(), steady: new PerfRecorder() };
  /** Running totals for the benchmark timeline. */
  private totals = { frames: 0, cpuMs: 0, gpuMs: 0, gpuFrames: 0 };
  private benchmarking = false;
  /** While a tour runs: every frame, and the camera's route. */
  private tourSamples: FrameSample[] | null = null;
  private tourView: ((now: number) => TourView) | null = null;
  private touring = false;
  /** Main-thread time in simulation messages since the last frame, and bodies added (total). */
  private msgMs = 0;
  private spawnedTotal = 0;
  private spawnedAtFrame = 0;
  /** Set once the page is running; read by the browser smoke test. */
  ready = false;
  /** Last benchmark result; read by the browser smoke test. */
  lastBenchmark: unknown = null;
  /** Replay: the live world as it comes (recorded), and, while watching it back, the player. */
  readonly recorder = new ReplayRecorder();
  private replay: ReplayPlayer | null = null;
  /** The last replay player (its frame buffers may still come back from the renderer). */
  private replayPool: ReplayPlayer | null = null;
  private replayTickMs = 100;
  private replayWasFlying = false;
  private replayDragging = false;

  constructor(private readonly opts: GameOptions) {
    this.seed = opts.seed;
    this.npcs = opts.npcs;
    this.crowd = opts.crowd;
  }

  async start(): Promise<void> {
    const canvas = document.getElementById('view') as HTMLCanvasElement;
    this.hud = new Hud(
      MAP_IDS.map((id) => ({ id, name: loadMap(id).name })),
      NPC_PRESETS,
    );
    this.hud.setStatus('Starting the engine…');
    if (window.matchMedia?.('(pointer: coarse)').matches) this.hud.toggleCollapsed();
    this.sound.attach(window);
    window.addEventListener('keydown', (e) => {
      if (e.code === 'KeyM' && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLSelectElement)) this.sound.setMuted(!this.sound.isMuted);
    });

    this.view = await SceneView.create(canvas, { forceWebGL: this.opts.forceWebGL });
    // Phones and tablets start with soft shadows: a quarter of the shadow-map work.
    this.view.shadows = savedShadows() ?? (window.matchMedia?.('(pointer: coarse)').matches ? 'low' : 'high');
    this.hud.shadowSelect.value = this.view.shadows;
    this.bubbles = new SpeechBubbles(document.getElementById('app')!);
    this.labels = new Labels(document.getElementById('app')!);
    await initPhysics();
    this.sim = await createSimHost(
      this.opts.simMode,
      (msg) => {
        const t = performance.now();
        this.onSim(msg);
        this.msgMs += performance.now() - t;
      },
      this.opts.worker,
    );
    // Hand finished snapshot buffers back to the simulation instead of leaving them to the GC.
    this.view.agents.onRelease = (buf) => {
      // Replay frames go back to the replay's pool, live ones to the simulation.
      if (this.replayPool?.owns(buf)) this.replayPool.release(buf);
      else this.sim.send({ type: 'recycle', buf }, [buf.buffer]);
    };

    this.input = new Input(canvas, document.getElementById('stick')!);
    this.input.onAction = (a) => {
      if (this.benchmarking) return;
      if (a === 'toggleNav') this.toggleNav();
      else if (a === 'togglePopulation') this.togglePopulation();
      else if (a === 'use' || a === 'lock' || a === 'alt') this.interact(a);
      else if (a === 'phone') this.togglePhone();
      else if (a === 'replay') this.toggleReplay();
      else if (a === 'toggleArms') this.toggleArms();
      else if (a === 'toggleLabels') this.toggleLabels();
      else if (a === 'raise') this.setSignals({ raised: !this.signals.raised });
      else if (a === 'toggleFly') this.toggleFly();
      else if (a === 'respawn') this.player?.respawn();
      else if (a === 'toggleHud') this.hud.toggleCollapsed();
      else if (a === 'shout') this.sim.send({ type: 'shout' });
      else if (a === 'stimulus') this.setOff(this.hud.stimulus);
      else if (a === 'timePause') this.toggleTimePause();
      else if (a === 'timeSlower' || a === 'timeFaster') this.stepSpeed(a === 'timeFaster' ? 1 : -1);
    };
    this.hud.setupBehaviours(
      Object.keys(STIMULUS_PRESETS),
      Object.keys(BEHAVIOUR_PACKS),
      describeBehaviours(),
      (preset, dry) => this.setOff(preset, dry),
      (text) => this.sim.send({ type: 'behave', rules: text }),
    );
    this.bindControls();
    window.addEventListener('resize', () => this.view.resize());

    // A tour asked for a fresh page (see tour()): record from the first frame.
    const coldTour = takeTourFlag();
    if (coldTour) this.tourSamples = [];
    const loadStart = performance.now();
    this.loadMap(this.opts.mapId, this.seed);
    this.reportCapabilities();
    await this.view.renderer.setAnimationLoop(() => this.frame());
    this.ready = true;
    if (coldTour && this.map.tour) void this.tour(loadStart);
    else this.tourSamples = null;
  }

  private bindControls(): void {
    const { hud } = this;
    hud.mapSelect.addEventListener('change', () => {
      this.loadMap(hud.mapSelect.value, this.seed);
      hud.mapSelect.blur();
    });
    hud.seedInput.addEventListener('change', () => {
      const s = Number.parseInt(hud.seedInput.value, 10);
      if (Number.isFinite(s)) this.loadMap(this.map.id, s >>> 0);
    });
    hud.reseed.addEventListener('click', () => this.loadMap(this.map.id, Math.floor(Math.random() * 1e6)));
    hud.npcSelect.addEventListener('change', () => {
      this.setPopulation(Number(hud.npcSelect.value));
      hud.npcSelect.blur();
    });
    hud.crowdSelect.addEventListener('change', () => {
      this.crowd = hud.crowdSelect.value as CrowdKind;
      this.sim.send({ type: 'crowd', kind: this.crowd });
      hud.crowdSelect.blur();
    });
    for (const b of hud.speedButtons) b.addEventListener('click', () => this.setClockSpeed(Number(b.dataset.speed)));
    hud.pauseButton.addEventListener('click', () => this.toggleTimePause());
    hud.onStripJump = (time) => this.sim.send({ type: 'jump', time });
    hud.momentSelect.addEventListener('change', () => {
      const m = hud.moments[Number(hud.momentSelect.value)];
      if (hud.momentSelect.value !== '' && m) this.sim.send({ type: 'jump', time: m.time, event: m.event, certainty: m.certainty });
      hud.momentSelect.value = '';
      hud.momentSelect.blur();
    });
    hud.navButton.addEventListener('click', () => this.toggleNav());
    hud.bodiesButton.addEventListener('click', () => this.togglePopulation());
    hud.flyButton.addEventListener('click', () => this.toggleFly());
    hud.respawnButton.addEventListener('click', () => this.player?.respawn());
    hud.armsButton.addEventListener('click', () => this.toggleArms());
    hud.replayButton.addEventListener('click', () => this.toggleReplay());
    hud.replayBenchButton.addEventListener('click', () => void this.replayBenchmark());
    this.bindReplayBar();
    hud.phoneButton.addEventListener('click', () => this.togglePhone());
    hud.labelsButton.addEventListener('click', () => this.toggleLabels());
    hud.raiseButton.addEventListener('click', () => this.setSignals({ raised: !this.signals.raised }));
    hud.carrySelect.replaceChildren(...Object.entries(CARRY).map(([id, c]) => new Option(c.note, id)));
    hud.wearSelect.replaceChildren(...Object.entries(WEAR).map(([id, w]) => new Option(w.note.replace(/ \(.*\)$/, ''), id)));
    hud.carrySelect.addEventListener('change', () => {
      this.setSignals({ carry: hud.carrySelect.value, raised: false });
      hud.carrySelect.blur();
    });
    hud.wearSelect.addEventListener('change', () => {
      this.setSignals({ wear: hud.wearSelect.value });
      hud.wearSelect.blur();
    });
    hud.benchButton.addEventListener('click', () => void this.benchmark());
    hud.tourButton.addEventListener('click', () => this.startTour());
    hud.shadowSelect.addEventListener('change', () => {
      const q = hud.shadowSelect.value as ShadowQuality;
      this.view.shadows = q;
      try {
        localStorage.setItem(SHADOWS_KEY, q);
      } catch {
        // Storage blocked (private window): the choice lasts until the page closes.
      }
      hud.shadowSelect.blur();
    });

    for (const btn of document.querySelectorAll<HTMLButtonElement>('#touch-buttons [data-act]')) {
      const act = btn.dataset.act as 'jump' | 'toggleFly' | 'toggleNav' | 'use' | 'alt' | 'phone' | 'shout';
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (act === 'use' || act === 'alt') this.interact(act);
        else if (act === 'phone') this.togglePhone();
        else if (act === 'shout') this.sim.send({ type: 'shout' });
        else if (act === 'jump') {
          this.input.press('jump');
          this.input.press('up', true);
        } else this.input.press(act);
      });
      const release = () => act === 'jump' && this.input.press('up', false);
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('pointerleave', release);
    }

    window.addEventListener('hashchange', () => {
      const id = location.hash.slice(1);
      if (MAP_IDS.includes(id) && id !== this.map.id && !this.benchmarking) this.loadMap(id, this.seed);
    });
  }

  private setClockSpeed(factor: number): void {
    this.clock.speed = factor;
    this.hud.setSpeed(factor);
    if (this.timePaused) {
      this.timePaused = false;
      this.hud.setPaused(false);
    }
    this.sim.send({ type: 'speed', factor });
  }

  /** The speeds the controls step through. */
  private static readonly SPEEDS = [0.5, 1, 4, 16, 64];

  private stepSpeed(dir: 1 | -1): void {
    const sp = Game.SPEEDS;
    const k = sp.findIndex((v) => v >= this.clock.speed);
    this.setClockSpeed(sp[Math.max(0, Math.min(sp.length - 1, (k < 0 ? sp.length - 1 : k) + dir))]!);
  }

  /** Pauses the world, or carries on at the speed it had. */
  private toggleTimePause(): void {
    this.timePaused = !this.timePaused;
    this.hud.setPaused(this.timePaused);
    this.sim.send({ type: 'speed', factor: this.timePaused ? 0 : this.clock.speed });
  }

  /** World time now: the last snapshot's, carried on at the speed it runs (not while paused or replaying). */
  private worldTime(now: number): number {
    if (this.replay || this.timePaused) return this.clock.time;
    return this.clock.time + Math.min(0.25, Math.max(0, (now - this.clockAt) / 1000)) * this.clock.speed;
  }

  private setPopulation(n: number): void {
    this.npcs = n;
    this.hud.setNpcCount(n);
    this.sim.send({ type: 'population', npcs: n });
  }

  private loadMap(id: string, seed: number): void {
    this.map = loadMap(id);
    this.seed = seed;
    this.hud.mapSelect.value = id;
    this.hud.seedInput.value = String(seed);
    this.hud.setNpcCount(this.npcs);
    this.hud.crowdSelect.value = this.crowd;
    if (location.hash.slice(1) !== id) history.replaceState(null, '', `#${id}`);

    if (this.replay) this.exitReplay();
    this.recorder.clear();
    this.view.setMap(this.map);
    this.sound.setCrossings(crossingLights(this.map).map((c) => ({ x: (c.rect[0] + c.rect[2]) / 2, y: this.map.roads?.find((r) => r.id === this.map.crossings?.find((x) => x.id === c.id)?.road)?.y ?? 0, z: (c.rect[1] + c.rect[3]) / 2 })));
    this.bubbles.clear();
    this.labels.clear();
    this.inspected = null;
    this.thinking = '';
    this.who = '';
    this.actLabel = null;
    this.actionable = [];
    this.hud.setTimeline([], () => {});
    const flying = this.player?.flying ?? false;
    this.player?.dispose();
    this.player = new Player(this.map);
    this.player.flying = flying;
    this.nav = null;
    this.world = null;
    this.target = null;
    this.simCount = 0;
    this.speedWindow = [];
    this.hud.setStatus(`Building navmesh for ${this.map.name}…`);
    this.hud.setScenario(null);
    this.clock.schedule = null;
    this.setClockSpeed(1);
    this.sim.send({ type: 'init', mapId: id, seed, npcs: this.npcs, crowd: this.crowd });
  }

  private onSim(msg: FromSim): void {
    switch (msg.type) {
      case 'ready':
        if (msg.mapId !== this.map.id) return;
        this.view.setNav(msg.nav);
        this.view.agents.setRoster(msg.roster);
        this.hud.setScenario(msg.scenario);
        this.view.sky.setFlights(msg.scenario?.flights ?? []);
        this.nav = {
          buildMs: msg.navBuildMs,
          tris: msg.navInputTriangles,
          unreachable: msg.unreachablePairs,
          area: msg.walkableArea,
        };
        this.hud.setStatus(null);
        // A new world: what the player carries and wears carries over, and labels stay on.
        this.sim.send({ type: 'signals', ...this.signals });
        if (this.labels.shown) this.sim.send({ type: 'labels', on: true });
        break;
      case 'behaviours':
        this.hud.setBehaviours(msg.rules, msg.added, msg.errors);
        break;
      case 'preview':
        this.hud.setPreview(msg.preset, msg.perceived, msg.byRule, msg.examples);
        break;
      case 'snapshot': {
        const now = performance.now();
        // Watching a replay: the live world is paused; anything still on its way goes back.
        if (this.replay) {
          this.sim.send({ type: 'recycle', buf: msg.agents }, [msg.agents.buffer]);
          break;
        }
        this.recorder.add(msg.agents, msg.stats.simTime, { clock: msg.stats.clock, speech: msg.speech, world: msg.world, event: msg.stats.event, vehicles: msg.vehicles, lights: msg.lights, gait: msg.gait });
        this.view.agents.push(msg.agents, now, msg.gait);
        if (msg.vehicles) this.view.vehicles.push(msg.vehicles, now);
        if (msg.lights) this.view.signals.setState(msg.lights, msg.stats.clock);
        if (msg.vehicles) this.sound.vehicles(msg.vehicles, now);
        if (msg.lights) this.sound.lights(msg.lights);
        this.simCount = msg.agents.length / AGENT_STRIDE;
        const s = msg.stats;
        this.stats = { stepAvg: s.stepMsAvg, stepMax: s.stepMsMax, crowd: s.crowd, paths: s.paths, queued: s.queued };
        this.clock = { time: s.clock, speed: s.speed, schedule: s.schedule };
        this.clockAt = now;
        this.lod = { bodies: s.bodies, records: s.records, chunk: s.playerChunk };
        this.event = s.event;
        if (msg.speech) this.bubbles.add(msg.speech, now);
        if (msg.labels) this.labels.setPeople(msg.labels);
        if (msg.buildings) this.labels.setBuildings(msg.buildings);
        if (msg.feed) this.labels.setFeed(msg.feed, now);
        // A moment's event is under way: go and watch it.
        if (msg.show && !this.benchmarking) this.player?.teleport({ x: msg.show.x, y: msg.show.y, z: msg.show.z }, msg.show.yaw, msg.show.pitch);
        this.thinking = msg.inspect && msg.inspect.record === this.inspected ? msg.inspect.text : this.inspected === null ? '' : this.thinking;
        if (msg.inspect && msg.inspect.record === this.inspected) {
          this.actLabel = msg.inspect.act ?? null;
          this.who = msg.inspect.who ?? '';
        } else if (this.inspected === null) this.who = '';
        if (msg.actionable) this.actionable = msg.actionable;
        if (msg.timeline) this.hud.setTimeline(msg.timeline, (id) => this.sim.send({ type: 'goto', event: id }));
        // Someone shoved the player (stepping into a fight, say).
        if (msg.push && !this.benchmarking) this.player?.push(msg.push.x, msg.push.z);
        if (msg.world) {
          this.world = msg.world;
          this.view.objects.update(msg.world);
          this.player?.setDoors(msg.world.doors);
        }
        this.spawnedTotal = s.spawned;
        this.lodWindow.push([now, s.spawned, s.despawned]);
        while (this.lodWindow.length > 2 && now - this.lodWindow[0]![0] > 2000) this.lodWindow.shift();
        for (const r of Object.values(this.recorders)) r.simSnapshot(s.stepMs, s.simTime, s.realTime, s.queued, this.simCount);
        this.bumpWindow.push([now, s.bumps]);
        while (this.bumpWindow.length > 1 && now - this.bumpWindow[0]![0] > 2000) this.bumpWindow.shift();
        // Simulated vs real time, both measured on the simulation thread.
        const real = s.realTime * 1000;
        this.speedWindow.push([real, s.simTime]);
        while (this.speedWindow.length > 2 && real - this.speedWindow[0]![0] > 2000) this.speedWindow.shift();
        break;
      }
      case 'population':
        this.view.population.set(msg.data);
        break;
      case 'error':
        console.error('[crowdline] simulation error:', msg.message);
        this.hud.setStatus(`Simulation error: ${msg.message}`, 'error');
        break;
      case 'alive':
        break;
    }
  }

  /** Replay: watch the recording back (from 30 s ago), or back to live. */
  private toggleReplay(): void {
    if (this.replay) this.exitReplay();
    else if (!this.enterReplay()) this.hud.setBenchStatus('Nothing recorded yet: replay needs a few seconds of the live world first.');
  }

  /** Starts watching the recording from `from` (simulation time); false if there's nothing to watch. */
  private enterReplay(from?: number, loop = false): boolean {
    if (this.recorder.frames.length < 2 || this.replay) return false;
    this.sim.send({ type: 'pause', paused: true });
    this.replay = new ReplayPlayer(this.recorder, from ?? Math.max(this.recorder.start, this.recorder.end - 30));
    this.replay.loop = loop;
    this.replayPool = this.replay;
    // The camera is free: fly round while it plays.
    if (this.player) {
      this.replayWasFlying = this.player.flying;
      this.player.flying = true;
    }
    const bar = document.getElementById('replay');
    if (bar) bar.hidden = false;
    this.hud.setPressed(this.hud.replayButton, true);
    this.prompt.hidden = true;
    return true;
  }

  private exitReplay(): void {
    if (!this.replay) return;
    this.replay = null;
    if (this.player) this.player.flying = this.replayWasFlying;
    const bar = document.getElementById('replay');
    if (bar) bar.hidden = true;
    this.hud.setPressed(this.hud.replayButton, false);
    this.sim.send({ type: 'pause', paused: false });
  }

  private bindReplayBar(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
    $('rp-play')?.addEventListener('click', (e) => {
      if (!this.replay) return;
      if (!this.replay.playing && this.replay.t >= this.recorder.end) this.replay.seek(this.recorder.start);
      this.replay.playing = !this.replay.playing;
      (e.currentTarget as HTMLElement).blur();
    });
    $('rp-back')?.addEventListener('click', (e) => {
      this.replay?.seek(this.replay.t - 10);
      (e.currentTarget as HTMLElement).blur();
    });
    $('rp-fwd')?.addEventListener('click', (e) => {
      this.replay?.seek(this.replay.t + 10);
      (e.currentTarget as HTMLElement).blur();
    });
    $('rp-live')?.addEventListener('click', (e) => {
      this.exitReplay();
      (e.currentTarget as HTMLElement).blur();
    });
    const seek = $<HTMLInputElement>('rp-seek');
    seek?.addEventListener('input', () => {
      this.replayDragging = true;
      const r = this.recorder;
      this.replay?.seek(r.start + (Number(seek.value) / 1000) * r.duration);
    });
    seek?.addEventListener('change', () => {
      this.replayDragging = false;
      seek.blur();
    });
    const speed = $<HTMLSelectElement>('rp-speed');
    speed?.addEventListener('change', () => {
      if (this.replay) this.replay.speed = Number(speed.value);
      speed.blur();
    });
  }

  private lastReplayBar = 0;
  private updateReplayBar(): void {
    const p = this.replay;
    const now = performance.now();
    if (!p || now - this.lastReplayBar < 100) return;
    this.lastReplayBar = now;
    const r = this.recorder;
    const seek = document.getElementById('rp-seek') as HTMLInputElement | null;
    if (seek && !this.replayDragging) seek.value = String(Math.round(((p.t - r.start) / Math.max(0.001, r.duration)) * 1000));
    const play = document.getElementById('rp-play');
    if (play) play.textContent = p.playing ? 'Pause' : 'Play';
    const time = document.getElementById('rp-time');
    if (time) time.textContent = `${formatTime(this.clock.time).slice(0, 8)} · ${Math.round(p.t - r.start)} of ${Math.round(r.duration)} s`;
  }

  /** The replay ceiling benchmark (see src/devtools/replay-bench.ts). */
  async replayBenchmark(counts = REPLAY_BENCH_COUNTS): Promise<void> {
    if (this.benchmarking || !this.player) return;
    this.benchmarking = true;
    this.hud.benchButton.disabled = this.hud.replayBenchButton.disabled = true;
    this.hud.mapSelect.disabled = true;
    this.hud.npcSelect.disabled = true;
    const before = this.npcs;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      if (document.pointerLockElement) document.exitPointerLock();
      const result = await runReplayBenchmark(
        {
          prepare: async () => {
            if (this.map.id !== BENCH_MAP) {
              this.npcs = counts[0] ?? 1000;
              this.loadMap(BENCH_MAP, this.seed);
            }
            const t0 = performance.now();
            while (!this.nav || this.map.id !== BENCH_MAP) {
              if (performance.now() - t0 > 60000) throw new Error('the City map did not load within 60 s');
              await wait(100);
            }
          },
          setPopulation: (n) => this.setPopulation(n),
          simCount: () => this.simCount,
          queued: () => this.stats.queued,
          record: async (ms) => {
            this.recorder.clear();
            this.recorder.enabled = true;
            this.recorders.steady.reset();
            await wait(ms);
            const live = this.recorders.steady.summary();
            this.recorder.enabled = false;
            const r = this.recorder;
            const secs = Math.max(0.001, r.duration);
            return { live, hz: (r.frames.length - 1) / secs, packMs: r.cost.ms / Math.max(1, r.cost.frames), bytesPerSecond: r.bytes / secs };
          },
          replay: async (ms) => {
            this.enterReplay(this.recorder.start, true);
            this.recorders.steady.reset();
            await wait(ms);
            const summary = this.recorders.steady.summary();
            const p = this.replay;
            const unpackMs = p ? p.cost.ms / Math.max(1, p.cost.frames) : 0;
            const drawn = this.view.agents.stats.drawn;
            this.exitReplay();
            return { summary, unpackMs, drawn };
          },
          device: () => deviceInfo(this.view.gpuName()),
          onProgress: (t) => this.hud.setBenchStatus(t),
        },
        counts,
      );
      this.lastBenchmark = result;
      this.hud.showBenchResult(formatReplayResult(result));
      this.hud.setBenchStatus('Done. Copy the results to keep them.');
    } catch (err) {
      this.hud.setBenchStatus(`Replay benchmark stopped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (this.replay) this.exitReplay();
      this.recorder.enabled = true;
      this.benchmarking = false;
      this.hud.benchButton.disabled = this.hud.replayBenchButton.disabled = false;
      this.hud.mapSelect.disabled = false;
      this.hud.npcSelect.disabled = false;
      this.setPopulation(Math.min(before, 5000));
    }
  }

  /** Phone up (filming: what's in front of you sees the camera) or away. */
  private togglePhone(): void {
    const on = !this.view.arms.filming;
    this.view.arms.setPhone(on);
    this.sim.send({ type: 'film', on });
    this.hud.setPressed(this.hud.phoneButton, on);
  }

  /** Labels over the people and buildings near the player, on or off. */
  private toggleLabels(): void {
    const on = !this.labels.shown;
    this.labels.show(on);
    document.getElementById('speech')?.classList.toggle('labelled', on);
    this.sim.send({ type: 'labels', on });
    this.hud.setPressed(this.hud.labelsButton, on);
  }

  /** What the player carries and wears, and whether it's raised: people see it (src/social/signals.ts). */
  private setSignals(s: Partial<{ carry: string; wear: string; raised: boolean }>): void {
    Object.assign(this.signals, s);
    this.hud.carrySelect.value = this.signals.carry;
    this.hud.wearSelect.value = this.signals.wear;
    this.hud.setPressed(this.hud.raiseButton, this.signals.raised);
    this.sim.send({ type: 'signals', ...this.signals });
  }

  /** The player's arms shown or not. */
  private toggleArms(): void {
    this.view.arms.visible = !this.view.arms.visible;
    this.hud.setPressed(this.hud.armsButton, this.view.arms.visible);
  }

  private toggleNav(): void {
    this.view.showNav = !this.view.showNav;
    this.hud.setPressed(this.hud.navButton, this.view.showNav);
  }

  /**
   * Sets off a stimulus (a STIMULUS_PRESETS name) on the floor a few metres ahead of the player;
   * `dry`: only asks who would react.
   */
  private setOff(preset: string, dry = false): void {
    const p = this.player;
    if (!p) return;
    const pos = p.position;
    const d = 4;
    this.sim.send({ type: 'emit', preset, x: pos.x - Math.sin(p.yaw) * d, y: pos.y, z: pos.z - Math.cos(p.yaw) * d, dry });
  }

  /** Finds the door or light switch the player is looking at (within reach), if any. */
  private findTarget(): void {
    const p = this.player;
    this.target = null;
    if (!p || this.benchmarking) return;
    const eye = p.eye;
    const fx = -Math.sin(p.yaw) * Math.cos(p.pitch);
    const fy = Math.sin(p.pitch);
    const fz = -Math.cos(p.yaw) * Math.cos(p.pitch);
    let best = 0.45; // max angle off the view direction, radians
    const consider = (kind: 'door' | 'switch', index: number, x: number, y: number, z: number) => {
      const dx = x - eye.x;
      const dy = y - eye.y;
      const dz = z - eye.z;
      const d = Math.hypot(dx, dy, dz);
      if (d > 2.6 || d < 0.2) return;
      const angle = Math.acos(Math.max(-1, Math.min(1, (dx * fx + dy * fy + dz * fz) / d)));
      if (angle < best) {
        best = angle;
        this.target = { kind, index };
      }
    };
    (this.map.doors ?? []).forEach((d, i) => consider('door', i, d.position.x, d.position.y + 1.1, d.position.z));
    (this.map.switches ?? []).forEach((s, i) => consider('switch', i, s.position.x, s.position.y, s.position.z));
    // Nothing else: someone in an event near the crosshair (a wider cone: the crowd's in the way),
    // or the person under the crosshair, within arm's reach.
    const agents = this.view.agents.current;
    if (!this.target && this.actionable.length && agents) {
      let bestA = 0.4;
      for (let o = 0; o < agents.length; o += AGENT_STRIDE) {
        const id = agents[o + F_RECORD]! | 0;
        const a = this.actionable.find((x) => x.record === id);
        if (!a) continue;
        const dx = agents[o]! - eye.x;
        const dy = agents[o + 1]! + 1.3 - eye.y;
        const dz = agents[o + 2]! - eye.z;
        const d = Math.hypot(dx, dy, dz);
        if (d > 3.4) continue;
        const ang = Math.acos(Math.max(-1, Math.min(1, (dx * fx + dy * fy + dz * fz) / d)));
        if (ang < bestA) {
          bestA = ang;
          this.target = { kind: 'person', index: id };
          this.targetAct = a.act;
          this.targetAlt = a.alt ?? 'shove';
        }
      }
    }
    if (!this.target && this.inspected !== null && this.inspectedDist < 2.4 && this.actLabel) {
      this.target = { kind: 'person', index: this.inspected };
      this.targetAct = this.actLabel.use;
      this.targetAlt = this.actLabel.alt;
    }
  }

  private updatePrompt(): void {
    const t = this.target;
    const w = this.world;
    if (!t || !w) {
      this.prompt.hidden = true;
      return;
    }
    if (t.kind === 'person') {
      this.prompt.textContent = `E to ${this.targetAct} · G to ${this.targetAlt}`;
    } else if (t.kind === 'door') {
      const state = w.doors[t.index * 2];
      this.prompt.textContent = state === 2 ? 'Locked · L to unlock' : `E to ${state === 0 ? 'close' : 'open'} · L to lock`;
    } else {
      this.prompt.textContent = `E to turn the lights ${w.lights[t.index] ? 'off' : 'on'}`;
    }
    this.prompt.hidden = false;
  }

  private interact(action: 'use' | 'lock' | 'alt'): void {
    if (this.replay) return; // watching a recording: nothing to act on
    const t = this.target;
    const w = this.world;
    if (t?.kind === 'person') {
      if (action === 'lock') return;
      this.sim.send({ type: 'act', record: t.index, key: action });
      // The player's own arms do it too.
      this.view.arms.play(armsGesture(action === 'use' ? this.targetAct : this.targetAlt));
      return;
    }
    if (action === 'alt') return;
    // Nothing under the crosshair: the button at a crossing, if the player is next to one.
    if (!t && action === 'use') this.sim.send({ type: 'press' });
    if (!t || !w) return;
    if (t.kind === 'door') {
      const id = this.map.doors![t.index]!.id;
      const locked = w.doors[t.index * 2] === 2;
      if (action === 'lock') this.sim.send({ type: 'door', id, action: locked ? 'unlock' : 'lock' });
      else if (!locked) this.sim.send({ type: 'door', id, action: 'toggle' });
    } else if (action === 'use') {
      const id = this.map.switches![t.index]!.id;
      this.sim.send({ type: 'light', id, on: !w.lights[t.index] });
    }
  }

  /** Inspector: the NPC nearest the crosshair within 10 m, if any, is the one the panel describes. */
  private inspectUnderCrosshair(): void {
    const p = this.player;
    const agents = this.view.agents.current;
    let best: number | null = null;
    let bestD = Infinity;
    if (p && agents && !this.benchmarking) {
      const eye = p.eye;
      const fx = -Math.sin(p.yaw) * Math.cos(p.pitch);
      const fy = Math.sin(p.pitch);
      const fz = -Math.cos(p.yaw) * Math.cos(p.pitch);
      let bestA = 0.12; // radians off the view direction
      let keep = false;
      let keepD = Infinity;
      for (let o = 0; o < agents.length; o += AGENT_STRIDE) {
        const dx = agents[o]! - eye.x;
        const dy = agents[o + 1]! + 1.3 - eye.y;
        const dz = agents[o + 2]! - eye.z;
        const d = Math.hypot(dx, dy, dz);
        if (d > 10 || d < 0.3) continue;
        const ang = Math.acos(Math.max(-1, Math.min(1, (dx * fx + dy * fy + dz * fz) / d)));
        const id = agents[o + F_RECORD]! | 0;
        // Stay with the one being inspected while it's still near the crosshair.
        if (id === this.inspected && ang < 0.2) {
          keep = true;
          keepD = d;
        }
        if (ang < bestA) {
          bestA = ang;
          best = id;
          bestD = d;
        }
      }
      if (keep) {
        best = this.inspected;
        bestD = keepD;
      }
    }
    this.inspectedDist = bestD;
    if (best !== this.inspected) {
      this.inspected = best;
      this.actLabel = null;
      this.who = best === null ? '' : '…';
      this.thinking = best === null ? '' : '…';
      this.sim.send({ type: 'inspect', record: best });
    }
  }

  private togglePopulation(): void {
    const on = !this.view.showPopulation;
    this.view.showPopulation = on;
    this.hud.setPressed(this.hud.bodiesButton, on);
    this.sim.send({ type: 'debug', population: on });
  }

  private toggleFly(): void {
    if (!this.player) return;
    this.player.flying = !this.player.flying;
    this.hud.setPressed(this.hud.flyButton, this.player.flying);
  }

  private reportCapabilities(): void {
    const caps: Capability[] = [
      { name: 'WebAssembly', state: 'ok', detail: 'running (navmesh and physics loaded)' },
      {
        name: 'Simulation thread',
        state: this.sim.mode === 'worker' ? 'ok' : 'fallback',
        detail: this.sim.mode === 'worker' ? 'Web Worker' : `main thread (${this.sim.fallbackReason})`,
      },
      {
        name: 'Graphics',
        state: this.view.backend === 'WebGPU' ? 'ok' : 'fallback',
        detail: `${this.view.backend === 'WebGPU' ? 'WebGPU' : 'WebGL 2 fallback'} · ${this.view.gpuName()}`,
      },
    ];
    this.hud.setCapabilities(caps);
  }

  private simSpeed(): number {
    const w = this.speedWindow;
    if (w.length < 2) return NaN;
    const [t0, s0] = w[0]!;
    const [t1, s1] = w[w.length - 1]!;
    return t1 - t0 > 500 ? ((s1 - s0) / ((t1 - t0) / 1000)) * 100 : NaN;
  }

  async benchmark(counts = BENCH_COUNTS): Promise<void> {
    if (this.benchmarking || !this.player) return;
    this.benchmarking = true;
    this.hud.benchButton.disabled = true;
    this.hud.mapSelect.disabled = true;
    this.hud.npcSelect.disabled = true;
    const before = this.npcs;
    try {
      if (document.pointerLockElement) document.exitPointerLock();
      // (Recording replays costs the page time: not while measuring the live world.)
      this.recorder.enabled = false;
      const result = await runBenchmark(
        {
          prepare: async () => {
            if (this.map.id !== BENCH_MAP) {
              this.npcs = counts[0] ?? 1000;
              this.loadMap(BENCH_MAP, this.seed);
            }
            const t0 = performance.now();
            while (!this.nav || this.map.id !== BENCH_MAP) {
              if (performance.now() - t0 > 60000) throw new Error('the City map did not load within 60 s');
              await new Promise((r) => setTimeout(r, 100));
            }
          },
          setPopulation: (n) => this.setPopulation(n),
          simCount: () => this.simCount,
          queued: () => this.stats.queued,
          startRecording: (which) => this.recorders[which].reset(),
          summary: (which) => this.recorders[which].summary(),
          counters: () => ({ ...this.totals, simMs: this.stats.stepAvg, queued: this.stats.queued, npcs: this.simCount }),
          drawStats: () => {
            const d = this.view.agents.stats;
            return { drawn: d.drawn, detailed: d.near, mid: d.mid, bumpsPerSecond: this.bumpsPerSecond() };
          },
          info: () => ({
            map: this.map.id,
            crowd: this.stats.crowd || this.crowd,
            simThread: this.sim.mode,
            graphics: `${this.view.backend} · shadows ${this.view.shadows}`,
            gpu: this.view.gpuName(),
          }),
          onProgress: (t) => this.hud.setBenchStatus(t),
        },
        counts,
      );
      this.lastBenchmark = result;
      this.hud.showBenchResult(formatResult(result));
      this.hud.setBenchStatus('Done. Copy the results to keep them.');
    } catch (err) {
      this.hud.setBenchStatus(`Benchmark stopped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.benchmarking = false;
      this.recorder.enabled = true;
      this.hud.benchButton.disabled = false;
      this.hud.mapSelect.disabled = false;
      this.hud.npcSelect.disabled = false;
      this.setPopulation(Math.min(before, 5000));
    }
  }

  /**
   * The tour benchmark, from the HUD. It reloads the page so the map loads from cold (shaders
   * compiled from scratch, as on first opening), and the new page runs it.
   */
  private startTour(): void {
    if (this.benchmarking) return;
    const id = this.map.tour ? this.map.id : MAP_IDS.find((m) => loadMap(m).tour);
    if (!id) {
      this.hud.setBenchStatus('No map here has a tour.');
      return;
    }
    // The flag rides in the hash: the one part of the URL an embedded artifact keeps.
    history.replaceState(null, '', `#${id}+tour`);
    location.reload();
  }

  /** Runs the tour on the current map; `loadStart` is when a cold load began, or null to load now. */
  private async tour(loadStart: number | null): Promise<void> {
    const tour = this.map.tour;
    if (this.benchmarking || !tour) return;
    this.benchmarking = true;
    this.touring = true;
    for (const b of [this.hud.benchButton, this.hud.tourButton, this.hud.replayBenchButton]) b.disabled = true;
    this.hud.mapSelect.disabled = true;
    this.hud.npcSelect.disabled = true;
    if (document.pointerLockElement) document.exitPointerLock();
    this.recorder.enabled = false;
    if (loadStart === null) this.tourSamples = [];
    const release = await keepAwake();
    try {
      const result = await runTour(
        {
          load: async () => this.loadMap(this.map.id, this.seed),
          navReady: () => this.nav !== null,
          bodies: () => this.lod.bodies,
          jump: (time) => this.sim.send({ type: 'jump', time }),
          setView: (v) => {
            this.tourView = v;
          },
          samples: () => this.tourSamples ?? [],
          meta: () => ({
            kind: 'tour',
            build: 'c5.1',
            createdAt: new Date().toISOString(),
            map: this.map.id,
            cold: loadStart !== null,
            graphics: `${this.view.backend} · shadows ${this.view.shadows}`,
            device: deviceInfo(this.view.gpuName()),
          }),
          onProgress: (t) => this.hud.setBenchStatus(t),
        },
        tour,
        loadStart,
      );
      this.lastBenchmark = result;
      this.hud.showBenchResult(formatTour(result));
      this.hud.setBenchStatus('Done. Copy the results to keep them.');
    } catch (err) {
      this.hud.setBenchStatus(`Tour stopped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      release();
      this.benchmarking = false;
      this.touring = false;
      this.tourSamples = null;
      this.tourView = null;
      this.recorder.enabled = true;
      for (const b of [this.hud.benchButton, this.hud.tourButton, this.hud.replayBenchButton]) b.disabled = false;
      this.hud.mapSelect.disabled = false;
      this.hud.npcSelect.disabled = false;
    }
  }

  private lodRates(): { spawnRate: number; despawnRate: number } {
    const w = this.lodWindow;
    if (w.length < 2) return { spawnRate: 0, despawnRate: 0 };
    const [t0, s0, d0] = w[0]!;
    const [t1, s1, d1] = w[w.length - 1]!;
    const sec = Math.max(0.001, (t1 - t0) / 1000);
    return { spawnRate: (s1 - s0) / sec, despawnRate: (d1 - d0) / sec };
  }

  private bumpsPerSecond(): number {
    return this.bumpWindow.reduce((sum, [, b]) => sum + b, 0) / 2;
  }

  private frame(): void {
    const now = performance.now();
    const realDt = (now - this.last) / 1000;
    const dt = Math.min(0.1, realDt);
    this.last = now;
    const samples = this.tourSamples;
    const prev = samples?.[samples.length - 1];
    if (prev && Number.isNaN(prev.ms)) {
      prev.ms = now - prev.t;
      prev.msg = this.msgMs;
    }
    this.msgMs = 0;
    const tv = this.tourView?.(now);

    const player = this.player;
    if (player) {
      const look = this.input.consumeLook();
      const move = this.input.move();
      if (tv) {
        this.view.setView(tv.position, tv.yaw, tv.pitch);
      } else if (this.benchmarking && !this.touring && this.map.overview) {
        // Fixed camera so runs are comparable.
        const o = this.map.overview;
        this.view.setView(o.position, o.yaw, o.pitch);
      } else {
        player.look(look.dx, look.dy);
        player.update(dt, move);
        this.view.setView(player.eye, player.yaw, player.pitch);
        this.view.arms.update(this.view.camera, now, dt);
      }
      if (now - this.lastPlayerSync > PLAYER_SYNC_MS) {
        const o = tv ?? (this.benchmarking && !this.touring ? this.map.overview : undefined);
        // Feet position (the overview camera is at eye height) and the camera, for population LOD.
        const p = o ? { x: o.position.x, y: o.position.y - 1.6, z: o.position.z } : player.position;
        const cam = this.view.camera;
        this.sim.send({
          type: 'player',
          x: p.x,
          y: p.y,
          z: p.z,
          yaw: o ? o.yaw : player.yaw,
          pitch: o ? o.pitch : player.pitch,
          fovY: (cam.fov * Math.PI) / 180,
          aspect: cam.aspect,
        });
        this.lastPlayerSync = now;
      }
    }

    this.findTarget();
    this.updatePrompt();
    if (now - this.lastInspect > 300) {
      this.lastInspect = now;
      this.inspectUnderCrosshair();
    }
    let tickMs = SIM_DT * 1000;
    if (this.replay) {
      const step = this.replay.advance(realDt);
      if (step) {
        const f = step.frame;
        this.view.agents.push(step.agents, now, f.gait);
        this.replayTickMs = step.tickMs;
        if (f.vehicles) this.view.vehicles.push(f.vehicles, now);
        if (f.lights) this.view.signals.setState(f.lights, f.clock);
        if (f.vehicles) this.sound.vehicles(f.vehicles, now);
        if (f.lights) this.sound.lights(f.lights);
        if (f.speech) this.bubbles.add(f.speech, now);
        if (f.world) this.view.objects.update(f.world);
        if (f.clock !== undefined) this.clock.time = f.clock;
        this.event = f.event ?? '';
      }
      tickMs = this.replayTickMs;
      this.updateReplayBar();
    }
    this.view.updateAgents(now, tickMs);
    {
      // The sound, heard from the camera.
      const cam = this.view.camera;
      const e = cam.matrixWorld.elements;
      const p = this.player;
      this.sound.update(now, { x: cam.position.x, y: cam.position.y, z: cam.position.z, yaw: Math.atan2(e[8]!, e[10]!) }, this.view.agents.current, p && !p.flying && !this.replay ? { ...p.position, grounded: p.grounded } : null);
    }
    // The clock lights the scene (a map that names its place on Earth) and flies the planes.
    const wt = this.worldTime(now);
    this.view.setTime(((wt % 86400) + 86400) % 86400, this.map.sun);
    this.view.sky.update(wt, this.view.camera);
    this.hud.setNeedle(wt);
    const canvas = this.view.renderer.domElement as HTMLCanvasElement;
    this.bubbles.update(now, this.view.agents.current, this.view.camera, canvas.clientWidth, canvas.clientHeight);
    this.labels.update(now, this.view.agents.current, this.view.camera, canvas.clientWidth, canvas.clientHeight);
    const cpuMs = performance.now() - now;
    const pipes = samples ? this.view.pipelineCount() : 0;
    this.view.render();
    const gpuMs = this.view.gpuMs();
    if (samples) {
      const d = this.view.drawCounts();
      const cam = this.view.camera.position;
      samples.push({
        t: now,
        ms: NaN,
        cpu: cpuMs,
        render: performance.now() - now - cpuMs,
        msg: 0,
        gpu: gpuMs,
        pipes: Math.max(0, this.view.pipelineCount() - pipes),
        spawned: Math.max(0, this.spawnedTotal - this.spawnedAtFrame),
        bodies: this.lod.bodies,
        draws: d.calls,
        tris: d.triangles,
        x: cam.x,
        z: cam.z,
      });
    }
    this.spawnedAtFrame = this.spawnedTotal;
    this.recorders.load.frame(realDt * 1000, cpuMs, gpuMs);
    this.recorders.steady.frame(realDt * 1000, cpuMs, gpuMs);
    this.totals.frames++;
    this.totals.cpuMs += cpuMs;
    if (gpuMs > 0) {
      this.totals.gpuMs += gpuMs;
      this.totals.gpuFrames++;
    }
    this.frameTimes.push(realDt);
    this.cpuTimes.push(cpuMs);
    if (this.frameTimes.length > 60) {
      this.frameTimes.shift();
      this.cpuTimes.shift();
    }

    if (now - this.lastHud > 250) {
      this.lastHud = now;
      const kept = Math.round(this.recorder.duration);
      this.hud.replayButton.textContent = this.replay ? 'Back to live (Y)' : `Replay (Y)${kept ? ` · last ${kept >= 60 ? `${Math.floor(kept / 60)} min ${kept % 60} s` : `${kept} s`}` : ''}`;
      const avg = this.frameTimes.reduce((s, v) => s + v, 0) / this.frameTimes.length;
      const draw = this.view.agents.stats;
      this.hud.update({
        fps: 1 / avg,
        frameMs: avg * 1000,
        cpuMs: this.cpuTimes.reduce((s, v) => s + v, 0) / this.cpuTimes.length,
        gpuMs: this.view.gpuMs(),
        backend: this.view.backend,
        simMode: this.sim.mode,
        simNote: this.sim.fallbackReason,
        crowd: this.stats.crowd === 'detour' ? 'Detour' : 'CROWDLINE',
        stepAvg: this.stats.stepAvg,
        stepMax: this.stats.stepMax,
        simSpeed: this.simSpeed(),
        agents: this.simCount,
        drawn: draw.drawn,
        near: draw.near,
        mid: draw.mid,
        bumpsPerSecond: this.bumpsPerSecond(),
        area: this.nav?.area ?? null,
        paths: this.stats.paths,
        queued: this.stats.queued,
        navBuildMs: this.nav?.buildMs ?? null,
        navTris: this.nav?.tris ?? null,
        unreachable: this.nav?.unreachable ?? null,
        player: player?.position ?? { x: 0, y: 0, z: 0 },
        movement: this.benchmarking
          ? 'benchmark camera'
          : player
            ? player.flying
              ? 'flying'
              : player.grounded
                ? 'on ground'
                : 'in air'
            : '–',
        clock: this.clock.time,
        clockSpeed: this.clock.speed,
        schedule: this.clock.schedule,
        bodies: this.lod.bodies,
        records: this.lod.records,
        ...this.lodRates(),
        playerChunk: this.lod.chunk,
        thinking: this.thinking,
        who: this.who,
        event: this.event,
        look: this.input.pointerLocked
          ? 'mouse (pointer lock)'
          : this.input.pointerLockWorks
            ? 'click the view to look around'
            : 'drag to look (pointer lock unavailable)',
      });
    }
  }
}

/** The gesture the player's arms make for an action (by its prompt's words). */
function armsGesture(label: string): string {
  if (/hello/.test(label)) return 'wave';
  if (/shove|push/.test(label)) return 'shove';
  if (/join/.test(label)) return 'punch';
  if (/step in|calm/.test(label)) return 'restrain';
  if (/egg/.test(label)) return 'cheer';
  if (/tell|bring/.test(label)) return 'beckon';
  return 'point';
}

const SHADOWS_KEY = 'crowdline.shadows';

/** The shadow quality this viewer chose before, if any. */
function savedShadows(): ShadowQuality | null {
  try {
    const q = localStorage.getItem(SHADOWS_KEY);
    return q === 'high' || q === 'low' || q === 'off' ? q : null;
  } catch {
    return null;
  }
}

/** Whether this page load should run the tour ('#map+tour'). Loading the map rewrites the hash, so it runs once. */
function takeTourFlag(): boolean {
  return location.hash.endsWith('+tour');
}
