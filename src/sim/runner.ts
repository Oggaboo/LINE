/**
 * Drives a Simulation at a fixed rate and talks to the main thread through `post`.
 * The same code runs inside the Web Worker and in the same-thread fallback.
 */
import { BEHAVIOUR_PLAYER, STIMULUS_PRESETS } from '../social/behaviours';
import { FixedStepper } from '../core/fixed-step';
import { loadMap } from '../world/maps';
import { connectivityFailures, navMeshDebugGeometry } from '../nav/navmesh';
import type { CrowdKind } from '../crowd/types';
import { SIM_DT, type FromSim, type ScenarioInfo, type TimeMarker, type ToSim } from './protocol';
import { Simulation } from './simulation';

export type Post = (msg: FromSim, transfer?: Transferable[]) => void;

export class SimRunner {
  private sim: Simulation | null = null;
  private stepper = new FixedStepper(SIM_DT, 4);
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = 0;
  private paused = false;
  /** Paused by the time controls (separate from a replay's pause). */
  private held = false;
  /** One step to take while held (after a jump, so the page sees where everyone is). */
  private stepOnce = false;
  private stepTimes: number[] = [];
  private generation = 0;
  private speed = 1;
  private populationOverlay = false;
  /** Record id the engine panel is inspecting, or null. */
  /** When the events timeline was last looked at (tick), and what was sent. */
  private timelineTick = -Infinity;
  private timelineKey = '';
  private actTick = -Infinity;
  private actKey = '[]';
  private labelsOn = false;
  private labelTick = -Infinity;
  private buildingTick = -Infinity;
  private feedTick = -Infinity;
  private feedKey = '';
  private inspectRecord: number | null = null;
  private lastOverlay = 0;

  constructor(private readonly post: Post) {}

  async handle(msg: ToSim): Promise<void> {
    try {
      switch (msg.type) {
        case 'init':
          await this.init(msg.mapId, msg.seed, msg.npcs, msg.crowd);
          break;
        case 'population':
          this.sim?.setPopulation(msg.npcs, true);
          break;
        case 'crowd':
          this.sim?.setCrowd(msg.kind);
          break;
        case 'player':
          if (this.sim) {
            this.sim.player = { x: msg.x, y: msg.y, z: msg.z };
            this.sim.viewer = { x: msg.x, y: msg.y, z: msg.z, yaw: msg.yaw, pitch: msg.pitch, fovY: msg.fovY, aspect: msg.aspect };
          }
          break;
        case 'debug':
          this.populationOverlay = msg.population;
          break;
        case 'door':
          this.sim?.doorAction(msg.id, msg.action);
          break;
        case 'light':
          this.sim?.lightAction(msg.id, msg.on);
          break;
        case 'act':
          this.sim?.playerAct(msg.record, msg.key ?? 'use');
          break;
        case 'film':
          if (this.sim) this.sim.playerFilming = msg.on;
          break;
        case 'signals':
          this.sim?.setPlayerSignals(msg);
          break;
        case 'labels':
          this.labelsOn = msg.on;
          this.labelTick = -Infinity;
          this.buildingTick = -Infinity;
          break;
        case 'goto':
          this.sim?.goToEvent(msg.event);
          break;
        case 'behave': {
          const sim = this.sim;
          if (!sim) break;
          const text = msg.rules.trim();
          const res = text.startsWith('pack:')
            ? sim.behaviours.use(text.slice(5).trim())
            : text.startsWith('remove:')
              ? { added: [], errors: sim.behaviours.remove(text.slice(7).trim()) ? [] : [`no rule '${text.slice(7).trim()}'`] }
              : sim.behaviours.add(text);
          this.post({ type: 'behaviours', rules: sim.behaviours.ids, ...res });
          break;
        }
        case 'emit': {
          const s = STIMULUS_PRESETS[msg.preset];
          if (!s || !this.sim) break;
          const stim = { ...s, x: msg.x, y: msg.y, z: msg.z, from: BEHAVIOUR_PLAYER };
          if (msg.dry) this.post({ type: 'preview', preset: msg.preset, ...this.sim.previewStimulus(stim) });
          else this.sim.emit(stim);
          break;
        }
        case 'shout':
          this.sim?.playerShout();
          break;
        case 'press':
          this.sim?.pressButton();
          break;
        case 'inspect':
          this.inspectRecord = msg.record;
          break;
        case 'pause':
          this.paused = msg.paused;
          break;
        case 'recycle':
          this.sim?.recycle(msg.buf);
          break;
        case 'speed':
          // 0 pauses the world (the page keeps drawing the last frame); otherwise 1/4 to 64 times real time.
          this.held = msg.factor <= 0;
          if (this.held) break;
          this.speed = Math.max(0.25, Math.min(64, msg.factor));
          // More catch-up steps per wake at higher speeds, still bounded after a stall.
          this.stepper = new FixedStepper(SIM_DT, Math.ceil(4 * this.speed));
          break;
        case 'jump':
          this.stepOnce = true;
          this.sim?.jump(msg.time);
          if (msg.event) this.sim?.startEvent(msg.event, undefined, { show: true, certainty: msg.certainty });
          break;
      }
    } catch (err) {
      this.post({ type: 'error', message: err instanceof Error ? `${err.message}` : String(err) });
    }
  }

  private async init(mapId: string, seed: number, npcs: number, crowd: CrowdKind): Promise<void> {
    const generation = ++this.generation;
    this.timelineKey = '';
    this.feedKey = '';
    this.labelTick = this.buildingTick = this.feedTick = -Infinity;
    this.timelineTick = -Infinity;
    this.stop();
    this.sim?.dispose();
    this.sim = null;

    const map = loadMap(mapId);
    const sim = await Simulation.create(map, seed, { npcs, crowd });
    if (generation !== this.generation) {
      sim.dispose(); // a newer init arrived while we were building
      return;
    }
    this.sim = sim;
    const nav = navMeshDebugGeometry(sim.nav.navMesh);
    const roster = sim.rosterAppearance();
    const sc = sim.scenario;
    const transfer: Transferable[] = [nav.positions.buffer, nav.indices.buffer];
    if (roster) transfer.push(roster.buffer);
    this.post(
      {
        type: 'ready',
        mapId,
        seed,
        nav,
        navBuildMs: sim.nav.buildMs,
        navInputTriangles: sim.nav.triangleCount,
        walkableArea: sim.navData.area,
        agentCount: sim.agentCount,
        unreachablePairs: connectivityFailures(sim.nav.query, map).length,
        scenario: sc ? scenarioInfo(sim) : null,
        roster,
      },
      transfer,
    );
    this.post({ type: 'behaviours', rules: sim.behaviours.ids, added: [], errors: [] });
    this.stepper = new FixedStepper(SIM_DT, Math.ceil(4 * this.speed));
    this.last = performance.now();
    this.loop();
  }

  private loop = (): void => {
    const now = performance.now();
    const elapsed = (now - this.last) / 1000;
    this.last = now;
    const sim = this.sim;
    if (sim && !this.paused && (!this.held || this.stepOnce)) {
      const batch: number[] = [];
      const taken = this.stepper.advance(this.held ? SIM_DT : elapsed * this.speed, (dt) => {
        const t0 = performance.now();
        sim.step(dt);
        const ms = performance.now() - t0;
        this.stepTimes.push(ms);
        batch.push(ms);
      });
      this.stepOnce = false;
      if (this.stepTimes.length > 30) this.stepTimes.splice(0, this.stepTimes.length - 30);
      if (taken > 0) {
        const agents = sim.writeSnapshot();
        const vehicles = sim.writeVehicles();
        const lights = sim.writeLights();
        const gait = sim.writeGait();
        const speech = sim.takeSpeech();
        const ir = this.inspectRecord;
        const ia = ir === null ? -1 : sim.agentOfRecordId(ir);
        const inspect = ia >= 0 && ir !== null ? { record: ir, text: sim.describe(ia), act: sim.actLabel(ia), who: sim.whoIs(ia) } : null;
        // Who the player could act on (a few times a second, when it changes).
        let actionable: ReturnType<typeof sim.actionable> | undefined;
        if (sim.tick - this.actTick >= 8) {
          this.actTick = sim.tick;
          const rows = sim.actionable();
          const key = JSON.stringify(rows);
          if (key !== this.actKey) {
            this.actKey = key;
            actionable = rows;
          }
        }
        // The day's events, when they've changed (looked at about once a second).
        let timeline: ReturnType<typeof sim.timeline> | undefined;
        if (sim.scenario && sim.tick - this.timelineTick >= 30) {
          this.timelineTick = sim.tick;
          const rows = sim.timeline();
          const key = JSON.stringify(rows);
          if (key !== this.timelineKey) {
            this.timelineKey = key;
            timeline = rows;
          }
        }
        // Labels over people (a few times a second) and buildings (every two seconds), while on.
        let labels: ReturnType<typeof sim.labels> | undefined;
        let buildings: ReturnType<typeof sim.buildingLabels> | undefined;
        if (this.labelsOn && sim.tick - this.labelTick >= 8) {
          this.labelTick = sim.tick;
          labels = sim.labels();
        }
        if (this.labelsOn && sim.tick - this.buildingTick >= 60) {
          this.buildingTick = sim.tick;
          buildings = sim.buildingLabels();
        }
        // What's happened near the player, when it changes.
        let feed: ReturnType<typeof sim.feed> | undefined;
        if (sim.tick - this.feedTick >= 15) {
          this.feedTick = sim.tick;
          const rows = sim.feed();
          const key = rows.map((r) => `${r.t}:${r.text}`).join('|');
          if (key !== this.feedKey) {
            this.feedKey = key;
            feed = rows;
          }
        }
        const times = this.stepTimes;
        const cs = sim.lastStats;
        this.post(
          {
            type: 'snapshot',
            tick: sim.tick,
            agents,
            vehicles: vehicles ?? undefined,
            lights: lights ?? undefined,
            gait,
            stats: {
              tick: sim.tick,
              stepMs: batch,
              stepMsAvg: times.reduce((s, v) => s + v, 0) / Math.max(1, times.length),
              stepMsMax: Math.max(0, ...times),
              simTime: sim.tick * SIM_DT,
              realTime: now / 1000,
              crowd: sim.backend.kind,
              paths: cs.paths,
              queued: cs.queued,
              steered: cs.steered,
              bumps: cs.bumps,
              clock: sim.clock.time,
              speed: this.speed,
              schedule: sim.scheduleStats,
              bodies: sim.bodyCount,
              records: sim.scenario ? sim.scenario.records.length : sim.agentCount,
              spawned: sim.lod?.stats.spawned ?? 0,
              despawned: sim.lod?.stats.despawned ?? 0,
              playerChunk: sim.lod && sim.lod.stats.viewerChunk >= 0 ? (sim.chunks.names[sim.lod.stats.viewerChunk] ?? '') : '',
              event: sim.eventSummary(),
            },
            world: sim.objects.doors.length || sim.objects.switches.length ? sim.objects.snapshot() : undefined,
            speech: speech.length ? speech : undefined,
            inspect: inspect ?? undefined,
            show: sim.takeShow() ?? undefined,
            push: sim.takePush() ?? undefined,
            timeline,
            actionable,
            labels,
            buildings,
            feed,
          },
          vehicles ? [agents.buffer, vehicles.buffer, gait.buffer] : [agents.buffer, gait.buffer],
        );
        if (this.populationOverlay && sim.scenario && now - this.lastOverlay > 500) {
          this.lastOverlay = now;
          const data = sim.populationOverlay();
          this.post({ type: 'population', data }, [data.buffer]);
        }
      }
    }
    // Wake a little before the next step is due.
    const untilNext = Math.max(1, (SIM_DT - this.stepper.alpha * SIM_DT) * 1000 - 1);
    this.timer = setTimeout(this.loop, untilNext);
  };

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.stop();
    this.sim?.dispose();
    this.sim = null;
  }
}

/** The scenario as the page needs it: moments, the day's span, markers, flights. */
function scenarioInfo(sim: Simulation): ScenarioInfo {
  const sc = sim.scenario!;
  const times = [sc.start, ...sc.moments.map((m) => m.time), ...sc.periods.map((p) => p.start)];
  const ends = [sc.start + 3600, ...sc.moments.map((m) => m.time + 600), ...sc.periods.map((p) => Math.min(p.end, p.start + 6 * 3600))];
  const day: [number, number] = [Math.min(...times), Math.max(...ends)];
  const markers: TimeMarker[] = [
    ...sc.moments.map((m) => ({ at: m.time, label: m.label, kind: 'moment' as const })),
    ...sim.timed.markers(day[0], day[1]).map((o) => ({ at: o.at, label: o.label, kind: 'timed' as const })),
  ].sort((a, b) => a.at - b.at);
  return { name: sc.name, moments: sc.moments, periods: sc.periods, records: sc.records.length, day, markers, flights: sc.flights ?? [] };
}
