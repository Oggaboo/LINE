/**
 * The simulation. Renderer-agnostic: runs in a Web Worker, on the main thread as a fallback,
 * and in Node for tests and benchmarks.
 *
 * Population comes from one of two sources:
 *  - a scenario (MapDef.scenario): NPC records with schedules, driven by the world clock;
 *  - otherwise an ambient population of any size that wanders the map.
 * Either way, bodies are steered by a swappable crowd backend.
 */
import type { Vec3 } from '../core/math';
import { hashString, Rng } from '../core/rng';
import { CrowdLine, type PathSource } from '../crowd/crowdline';
import { DetourCrowdBackend } from '../crowd/detour';
import type { CrowdBackend, CrowdKind, CrowdStats } from '../crowd/types';
import { clearOfEdges, edgesNear, extractNavData, findFloor, sampleNavPoint, sampleNavPointNear, type NavData } from '../nav/navdata';
import { buildSpaces, spaceAt, spaceHops } from '../nav/spaces';
import { buildNavWorld, initNav, type NavWorld } from '../nav/navmesh';
import { APPEARANCE_FLOATS, packAppearance } from '../population/appearance';
import { WorldClock, formatTime, hm } from '../population/clock';
import { personalityOf, type NpcRecord, type Personality } from '../population/records';
import { PLAYER, Reactions, type Inspection, type ReactionHost } from '../social/reactions';
import { BEHAVIOUR_PLAYER, Behaviours, type Stimulus } from '../social/behaviours';
import { COURTESY, LINES, LOUDNESS, SPEECH_PARAMS, type LineKind, type SpeechBubble, type SpeechLine } from '../social/speech';
import { normsOf, settingIdOf, type SettingNorms } from '../social/settings';
import { Timeline } from '../time/timeline';
import type { EventHost, ScenarioEvent, ScenarioInstance } from '../population/scenario';
import { WorldObjects } from '../objects/world';
import { PopulationLod, type LodHost, type Viewer } from '../population/lod';
import { ScheduleSystem, type ScheduleStats } from '../population/schedule';
import { SCENARIOS } from '../scenarios';
import { ChunkGraph } from '../world/chunks';
import { RouteChoice } from './route-choice';
import { BUILDING, type MapDef, type PlaceDef } from '../world/map';
import { AGENT_STRIDE, F_GESTURE, F_RECORD, GESTURES, type Gesture } from './protocol';
import { EventDirector, type Certainty } from '../events/director';
import { Rumours } from '../social/rumours';
import type { EventWorld, Heard, Memory } from '../events/world';
import { Pace } from '../social/pace';
import { Agitation, AGITATION_PLAYER, type AgitationHost } from '../social/agitation';
import { bulkOf, CARRY, describeSignals, NO_SIGNALS, noticeOf, WEAR, type Signals } from '../social/signals';
import { Encounters, Familiarity, PLAYER as ENCOUNTER_PLAYER } from '../social/encounters';
import { gaitTraitsFor, moodPace, packGaitState, packGaitTraits } from '../social/gait';
import { openingDistance } from '../nav/spaces';
import { LaneGraph } from '../traffic/lanes';
import { FIGURE_WAIT, StreetLights } from '../traffic/street';
import { MomentPacer, momentTypes, SMALL_MOMENTS } from '../events/small-moments';
import { MOVER_STRIDE, TrafficSystem, WALKER_AGAINST, type HornEvent, type Walkers } from '../traffic/traffic';

export const MAX_NPCS = 100000;

/**
 * Free walking speed, m/s. Mean 1.34 matches pedestrian studies (Daamen 2004, summarising many). The spread
 * is a little narrower than the measured SD (0.37) until we model age, hurry and groups.
 */
const WALK_MEAN = 1.34;
const WALK_SD = 0.26;
/** Seconds an NPC lingers after arriving: usually a short pause, sometimes a longer stop. */
const LINGER: [number, number] = [2, 8];
const LONG_STOP: [number, number] = [10, 25];
const LONG_STOP_SHARE = 0.25;
/**
 * Most trips stay in the neighbourhood (within this many metres); a few cross the map.
 * Short trips are both more realistic and much cheaper to plan on big maps.
 */
const LOCAL_RADIUS = 70;
/** NPCs added per tick when the population grows, so adding thousands doesn't stall a tick. */
const SPAWN_PER_TICK = 2000;
const LONG_TRIP_SHARE = 0.1;

export interface SimOptions {
  npcs: number;
  crowd: CrowdKind;
}

export class Simulation {
  tick = 0;
  player: Vec3 | null = null;
  readonly nav: NavWorld;
  readonly navData: NavData;
  backend: CrowdBackend;
  lastStats: CrowdStats = { paths: 0, queued: 0, steered: 0, bumps: 0 };
  private pool: Float32Array[] = [];
  /** Population still to be added gradually, one batch per tick. */
  private target = 0;
  private linger = new Float64Array(64);
  private speeds = new Float64Array(64);
  private rng: Rng;
  private spawnRng: Rng;
  private readonly pathSource: PathSource;
  /** Which stair core people take between storeys. */
  readonly routeChoice: RouteChoice;
  private readonly switched: number[] = [];
  private readonly pos = new Float64Array(3);
  readonly clock: WorldClock;
  /** Set when the map has a scenario. */
  readonly scenario: ScenarioInstance | null = null;
  /** Timed events, the scenario's and its flights' (src/time/timeline.ts). */
  timed: Timeline = new Timeline(hm(12, 0));
  private readonly records: NpcRecord[] = [];
  private readonly schedules: ScheduleSystem | null = null;
  scheduleStats: ScheduleStats | null = null;
  /** The player's camera (for population LOD), or null: everyone keeps a body. */
  viewer: Viewer | null = null;
  readonly chunks: ChunkGraph;
  /** Doors and light switches. */
  readonly objects: WorldObjects;
  /** Population LOD for scenario maps (null on ambient maps). */
  readonly lod: PopulationLod | null = null;
  private lodHost: LodHost | null = null;
  private rows = new Int32Array(0);
  /** How people react when someone stands in their way (see docs/engine/reactions.md). */
  readonly reactions: Reactions;
  private readonly reactionHost: ReactionHost;
  /** What people say: words per kind of line (a scenario can replace them). */
  lines: Record<LineKind, readonly string[]> = LINES;
  /** Everything said recently (newest last), and lines not yet sent to the renderer. */
  readonly speech: SpeechLine[] = [];
  private speechOut: SpeechBubble[] = [];
  private speechRng: Rng;
  private readonly personalities: Personality[] = [];
  /** The player's velocity, estimated from successive positions. */
  private playerVel = { x: 0, z: 0 };
  private playerPrev: { p: Vec3; t: number } | null = null;
  private readonly losBuf = new Int32Array(96);
  private losStamp: Uint32Array;
  private losMark = 0;
  private readonly floorTmp = new Float64Array(1);
  /** Gestures (see GESTURES): per agent, which, and until when (world clock). */
  private gestureKind = new Uint8Array(0);
  private gestureUntil = new Float64Array(0);
  /**
   * An event asked for with `show` (a moment in the jump menu), not under way yet: till it is,
   * everyone has a body (as with no viewer), so it can be cast anywhere, not just near the viewer.
   */
  private showing: { id: string; since: number } | null = null;
  /** Where to take the viewer to watch it, once it's under way (see takeShow). */
  private shown: ShowSpot | null = null;
  /** Scenario events running now (see startEvent). */
  private events: Array<{ ev: ScenarioEvent; host: EventHost; since: number }> = [];
  /** The event director (see docs/engine/events.md): the scenario's event types, cast and run. */
  readonly director: EventDirector;
  /** What event scripts can do (the natives). */
  readonly eventWorld: EventWorld;
  /** People an event has sent somewhere (EventWorld.goTo) who haven't got there yet. */
  private readonly onTheWay = new Set<number>();
  /** Walking pace and phones (scenario populations only). */
  readonly pace: Pace | null = null;
  /** Glances, greetings, chats, looking where others look (scenario populations only). */
  readonly encounters: Encounters | null = null;
  /** Small moments near the player, and what they've seen of them (src/events/small-moments.ts). */
  readonly moments: MomentPacer | null = null;
  /** Where small moments can happen: the map's anchors, its doors and both ends of its crossings. */
  private readonly anchors: Array<{ kind: string; x: number; y: number; z: number }> = [];
  /** Annoyance at someone and how it escalates (scenario populations only). */
  readonly agitation: Agitation | null = null;
  /** Recent things worth knowing about near the player, newest last (see feed()). */
  private readonly feedRows: FeedRow[] = [];
  /** Hidden places' rooms (see inHidden): min x, min z, max x, max z, floor, ceiling each. */
  private hiddenAreas: Float64Array | null = null;
  /** Records on a casual stop (see EventWorld.holdCasual). */
  private readonly casual = new Set<number>();
  private readonly edgeBuf = new Int32Array(128);
  private edgeStamp: Uint32Array | null = null;
  private edgeMark = 0;
  /** What people remember (see EventWorld.remember), per record. */
  private readonly memories = new Map<number, Memory[]>();
  /** What's going round (see src/social/rumours.ts). */
  readonly rumours: Rumours;
  /** How people react to stimuli (see src/social/behaviours.ts). */
  readonly behaviours: Behaviours;
  /** What people think of the player, by record (-1..1; absent 0). */
  private readonly opinions = new Map<number, number>();
  /** Relationships set by the scenario or by events (see EventWorld.relation), by pair. */
  private readonly relations = new Map<number, number>();
  /** Friend groups' members, by group. */
  private groupMembers: Map<number, number[]> | null = null;
  /** Vehicles on the roads (scenarios with traffic), or null. */
  readonly traffic: TrafficSystem | null = null;
  /** Vehicles as people on foot avoid them (see CrowdBackend.setMovers). */
  private moverBuf = new Float32Array(0);
  /** The map's carriageways and junctions (see carriageways): nobody stops there for nothing. */
  private roads: Float32Array = new Float32Array(0);
  /** The street's lights (signal stages on demand, what each crossing shows) and the people at them, on maps with roads. */
  readonly street: StreetLights | null = null;
  /** Horns heard so far, by why (see TrafficSystem.horns). */
  readonly hornsHeard = { stalled: 0, person: 0 };
  /** The crossing with lights the player is on against the lights (index), or -1. */
  private playerAgainst = -1;
  /** People (and the player) as drivers watch for them. */
  private readonly walkers: Walkers;
  private readonly walkerPos = new Float64Array(3);
  private readonly walkerVel = new Float64Array(3);

  private constructor(
    readonly map: MapDef,
    readonly seed: number,
    nav: NavWorld,
    opts: SimOptions,
  ) {
    this.nav = nav;
    this.navData = extractNavData(nav.navMesh, nav.query, map.points.map((p) => p.position));
    this.navData.spaces = buildSpaces(this.navData, map);
    const root = new Rng(seed).fork(`map:${map.id}`);
    this.rng = root.fork('behaviour');
    this.spawnRng = root.fork('spawn');
    this.speechRng = root.fork('speech');
    this.reactions = new Reactions(root.fork('reactions'));
    this.losStamp = new Uint32Array(this.navData.wallCount);
    this.reactionHost = this.makeReactionHost();
    this.director = new EventDirector(root.fork('director'));
    this.eventWorld = this.makeEventWorld();
    this.walkers = this.makeWalkers();
    this.rumours = new Rumours(root.fork('rumours'), (r) => this.eventWorld.contacts(r));
    this.behaviours = new Behaviours(root.fork('behaviours'), {
      busy: (r) => this.director.involves(r) || (this.isHeld(r) && !this.behaviours.holds(r) && !this.casual.has(r)),
      opinion: (r) => this.opinionOf(r),
    });
    const extents = { x: 1, y: 1.5, z: 1 };
    // A route as close to `to` as the navmesh allows: positive count if it gets there, negative if
    // it stops short (or is truncated, which we can't tell apart: callers re-plan from the end).
    const route = (from: Vec3, to: Vec3, out: Float64Array, max: number, filter = nav.filter): number => {
      const r = nav.query.computePath(from, to, { halfExtents: extents, maxPathPolys: 1024, maxStraightPathPoints: max, filter });
      if (!r.success || r.path.length === 0) return 0;
      const count = Math.min(r.path.length, max);
      for (let k = 0; k < count; k++) {
        const c = r.path[k]!;
        out[k * 3] = c.x;
        out[k * 3 + 1] = c.y;
        out[k * 3 + 2] = c.z;
      }
      if (r.path.length < max) {
        const last = r.path[r.path.length - 1]!;
        if (Math.hypot(last.x - to.x, last.z - to.z) > 1 || Math.abs(last.y - to.y) > 1.2) return -count;
      }
      return count;
    };
    let alt = new Float64Array(0);
    const positionOf = (a: number, o: Float64Array) => this.backend.position(a, o);
    this.pathSource = (from, to, out, max, agent) => {
      // Between storeys with several stair cores: choose one (by walking time and queue).
      let filter = nav.filter;
      if (agent !== undefined && this.routeChoice.enabled) {
        const k = this.routeChoice.choose(agent, from, to, positionOf);
        if (k >= 0) filter = nav.stairFilters[k] ?? nav.filter;
      }
      const count = route(from, to, out, max, filter);
      if (count >= 0) return count;
      // Unreachable, e.g. behind a locked door. Wait where a person would: on this side of the
      // locked door in the way. (Detour's own fallback, the reachable point nearest the
      // destination, can be in the next room through a wall, or on another floor.) A door is
      // the one in the way when exactly one of its sides can be reached from here.
      if (alt.length < max * 3) alt = new Float64Array(max * 3);
      for (const [a, b] of this.objects.lockedApproaches(from, to)) {
        const na = route(from, a, alt, max);
        if (na > 0 && route(from, b, out, max) > 0) continue; // both sides reachable: not this one
        const nb = na > 0 ? 0 : route(from, b, alt, max);
        const n = na > 0 ? na : nb;
        if (n <= 0) continue;
        out.set(alt.subarray(0, n * 3));
        return -n;
      }
      if (this.objects.hasLocked()) route(from, to, out, max); // the buffer was reused above
      // No locked door explains it: go as close as possible on the same floor, never to the
      // nearest point on another floor. Negative = unreachable.
      const last = (-count - 1) * 3;
      if (Math.abs(out[last + 1]! - to.y) > 1.5) {
        out[0] = from.x;
        out[1] = from.y;
        out[2] = from.z;
        return -1;
      }
      return count;
    };
    this.routeChoice = new RouteChoice(map.stairs ?? [], root.fork('routes'));
    this.clock = new WorldClock(hm(12, 0));
    this.chunks = new ChunkGraph(map);
    this.objects = new WorldObjects(map, nav, root.fork('objects'));
    for (const a of map.anchors ?? []) this.anchors.push({ kind: a.kind, ...a.position });
    for (const d of map.doors ?? []) this.anchors.push({ kind: 'door', ...d.position });
    for (const c of map.crossings ?? []) {
      // Kerb to kerb: an anchor at each end, across the road.
      const [x0, z0, x1, z1] = c.rect;
      const mx = (x0 + x1) / 2;
      const mz = (z0 + z1) / 2;
      const ends = x1 - x0 > z1 - z0 ? [[x0, mz], [x1, mz]] : [[mx, z0], [mx, z1]];
      for (const [x, z] of ends) this.anchors.push({ kind: 'kerb', x: x!, y: 0, z: z! });
    }
    const factory = map.scenario ? SCENARIOS[map.scenario] : undefined;
    if (map.scenario && !factory) throw new Error(`Unknown scenario "${map.scenario}"`);
    if (factory) {
      const inst = factory.create(map, root.fork('scenario'));
      this.scenario = inst;
      this.records = inst.records;
      this.clock.set(inst.start);
      this.timed = new Timeline(inst.start, inst.timed ?? []);
      // A plane overhead: everyone outdoors hears and sees it from about ten seconds before it's
      // over the map until it's gone (an 'aircraft' stimulus, see the 'aircraft' behaviour pack).
      for (const f of inst.flights ?? []) {
        this.timed.add({
          id: `flight:${f.id}`,
          at: f.overhead - 10,
          label: f.label ?? 'Plane overhead',
          run: () => this.emit({ kind: 'aircraft', x: f.over.x, y: 0, z: f.over.z, sky: true, loud: 0.9, tags: ['aircraft', 'sky'], lasts: 25 }),
        });
      }
      this.schedules = new ScheduleSystem(map.places, this.navData, this.records, root.fork('schedule'), this.pathSource);
      this.backend = this.makeBackend(opts.crowd, this.records.length);
      this.objects.attach(this.backend);
      this.spawnRecords();
      this.lod = new PopulationLod(this.chunks, this.records.length);
      const sch = this.schedules;
      this.lodHost = {
        count: this.records.length,
        hasBody: (r) => this.agentOf(r) >= 0,
        positionOf: (r, out) => (this.agentOf(r) >= 0 ? this.backend.position(r, out) : sch.positionOf(r, this.clock.time, out)),
        destinationOf: (r, out) => sch.destinationOf(r, out),
        spawn: (r) => sch.materialize(r, r, this.clock.time, this.backend),
        despawn: (r) => sch.dematerialize(r, r, this.clock.time, this.backend),
        keep: (r) => this.director.involves(r),
        scenes: () => this.scenes(),
        indoors: (r) => sch.indoors(r),
        canVanish: (r) => {
          const place = sch.hiddenPlaceOf(r);
          if (!place) return false;
          this.backend.position(r, this.pos);
          return !this.seenInside(place, this.pos[0]!, this.pos[1]!, this.pos[2]!);
        },
        emerging: (r) => sch.emerging(r, this.clock.time),
      };
      // Nobody comes out of an open door in view: they come down a moment later.
      sch.mayLeave = (_r, place) => !this.seenInside(place, place.entry.x, place.entry.y, place.entry.z);
      for (const type of inst.eventTypes ?? []) this.director.register(type);
      if (inst.smallMoments) {
        const own = inst.smallMoments === true ? {} : inst.smallMoments;
        const defs = own.moments ?? SMALL_MOMENTS;
        for (const type of momentTypes(defs, own.params)) this.director.register(type);
        this.moments = new MomentPacer(defs, root.fork('moments'), own.pacer);
      }
      Object.assign(this.director.params, inst.director ?? {});
      if (inst.lines) this.lines = { ...LINES, ...inst.lines };
      for (const [a, c, v] of inst.relations ?? []) this.relations.set(pairKey(a, c), v);
      for (const pack of inst.behaviourPacks ?? []) this.behaviours.use(pack);
      if (inst.pace !== false) {
        this.pace = new Pace(this.records.length, inst.pace ?? {});
        // Someone down today walks a little slower (their gait traits).
        const mp = new Float32Array(this.records.length);
        for (let r = 0; r < mp.length; r++) mp[r] = moodPace(gaitTraitsFor(this.records[r]!));
        this.pace.moodPace = mp;
      }
      if (inst.encounters !== false) {
        const enc = new Encounters(this.records.length, inst.encounters ?? {});
        const pace = this.pace;
        if (pace) {
          enc.attention = (r) => pace.attention(r);
          enc.hurrying = (r) => pace.isHurrying(r);
        }
        enc.noticeOf = (j) => noticeOf(j === ENCOUNTER_PLAYER ? this.pSig : this.signalsOf(j));
        this.encounters = enc;
        // Encounters decide who glances at the player; the crowd's own glances would stare.
        this.backend.setGlances?.(false);
      }
      if (inst.agitation !== false) {
        const { ladder, ...params } = inst.agitation ?? {};
        const ag = new Agitation(this.records.length, root.fork('agitation'), this.makeAgitationHost(), params, ladder);
        ag.signalsOf = (r) => this.signalsOf(r);
        ag.playerSignals = this.pSig;
        this.agitation = ag;
      }
      if (inst.behaviours) {
        const res = this.behaviours.add(inst.behaviours);
        if (res.errors.length) throw new Error(`scenario behaviours: ${res.errors.join('; ')}`);
      }
      if (inst.traffic && map.roads?.length) {
        const graph = new LaneGraph(map);
        const ts = new TrafficSystem(graph, root.fork('traffic'));
        ts.setFlows(inst.traffic(graph), this.clock.time);
        ts.warm(this.clock.time, TRAFFIC_WARM);
        this.traffic = ts;
      }
      if (map.roads?.length) {
        // People look out for cars on the carriageways and wait for the green figure.
        this.roads = carriageways(map);
        this.backend.setRoads?.(this.roads);
        // Scenario records are agents 0..n-1 (see agentOf): agent i's own draws are keyed by i.
        this.street = new StreetLights(map, (i) => i, seed);
        this.backend.setCrossings?.(this.street.rects());
        const zebras = (map.crossings ?? []).filter((c) => c.kind === 'zebra');
        this.backend.setZebras?.(Float32Array.from(zebras.flatMap((c) => [Math.min(c.rect[0], c.rect[2]), Math.min(c.rect[1], c.rect[3]), Math.max(c.rect[0], c.rect[2]), Math.max(c.rect[1], c.rect[3])])));
      }
    } else {
      this.backend = this.makeBackend(opts.crowd, opts.npcs);
      this.objects.attach(this.backend);
      this.setPopulation(opts.npcs);
    }
  }

  /** One body per record, then everyone placed where their schedule says. */
  private spawnRecords(): void {
    const b = this.backend;
    b.reserve?.(this.records.length);
    this.speeds = new Float64Array(this.records.length);
    this.linger = new Float64Array(this.records.length);
    for (const [i, rec] of this.records.entries()) {
      const home = rec.home ? this.map.places.find((p) => p.id === rec.home) : undefined;
      this.speeds[i] = rec.speed;
      b.add(home?.entry ?? sampleNavPoint(this.navData, this.spawnRng.next(), this.spawnRng.next(), this.spawnRng.next()), rec.speed);
      b.setAssertive?.(i, assertiveness(this.personality(i)));
      b.setGroup?.(i, rec.group ?? -1);
    }
    this.schedules?.settle(this.clock.time, b, this.agentOf);
  }

  /** Moves the clock and puts every scheduled NPC where it should be at that time. */
  jump(time: number): void {
    this.events = [];
    this.showing = null;
    this.shown = null;
    this.director.stopAll(this.eventWorld);
    this.eventsNoted = this.director.log.length; // stopped by the jump: not news
    this.behaviours.stopAll(this.eventWorld);
    this.agitation?.reset();
    this.feedRows.length = 0;
    for (const r of [...this.casual]) this.encounters?.interrupt(this.eventWorld, r);
    for (const r of [...this.casual]) this.releaseCasual(r);
    this.pace?.reset();
    this.encounters?.reset();
    this.moments?.reset();
    this.clock.set(time);
    this.timed.jumpTo(time);
    this.schedules?.settle(time, this.backend, this.agentOf);
    // The roads as they'd be by now.
    this.street?.reset();
    this.traffic?.warm(time, TRAFFIC_WARM);
  }

  /** People on foot (with bodies) and the player, as drivers see them. */
  private makeWalkers(): Walkers {
    const pos = this.walkerPos;
    const vel = this.walkerVel;
    return {
      forEachNear: (x, y, z, r, fn) => {
        const b = this.backend;
        b.forEachNear?.(x, y, z, r, (i) => {
          b.position(i, pos);
          if (b.velocity) b.velocity(i, vel);
          else vel.fill(0);
          fn(pos[0]!, pos[1]!, pos[2]!, vel[0]!, vel[2]!, b.walkerFlags?.(i) ?? 0);
        });
        const p = this.player;
        if (p && Math.abs(p.y - y) < 2 && (p.x - x) ** 2 + (p.z - z) ** 2 <= r * r) fn(p.x, p.y, p.z, this.playerVel.x, this.playerVel.z, this.playerAgainst >= 0 ? WALKER_AGAINST : 0);
      },
    };
  }

  /** Vehicles for the renderer (see VEHICLE_STRIDE), or null on maps without traffic. */
  writeVehicles(): Float32Array | null {
    return this.traffic ? this.traffic.write() : null;
  }

  /**
   * True if the viewer can see a point inside a hidden place (PlaceDef.hidden): it's in view, and
   * the line from the eye to it passes through its door's opening while the door isn't shut (or
   * the viewer is in there too). A hidden place without a door (a way off the map, round a corner)
   * is seen whenever the spot is in view, so nobody appears or vanishes there while watched.
   */
  private seenInside(place: PlaceDef, x: number, y: number, z: number): boolean {
    const v = this.viewer;
    const lod = this.lod;
    const id = place.hidden?.door;
    // A way off the map (no door): seen whenever the spot is in view.
    if (v && lod && !id) return lod.visible(v, x, y, z, this.chunks.chunkAt(v.x, v.y + 0.5, v.z));
    const i = id ? this.objects.door(id) : -1;
    if (!v || !lod || i < 0 || this.objects.doorOpen[i]! <= 0) return false;
    if (!lod.visible(v, x, y, z, this.chunks.chunkAt(v.x, v.y + 0.5, v.z))) return false;
    const d = this.objects.doors[i]!;
    const ex = v.x, ey = v.y + 1.6, ez = v.z; // prettier-ignore
    const across = (px: number, pz: number) => (d.axis === 'x' ? pz - d.position.z : px - d.position.x);
    const ae = across(ex, ez);
    const ap = across(x, z);
    if (ae * ap > 0) return true; // in there with them
    const f = ae / (ae - ap || 1e-9);
    const hx = ex + (x - ex) * f;
    const hy = ey + (y + 1 - ey) * f;
    const hz = ez + (z - ez) * f;
    const along = d.axis === 'x' ? hx - d.position.x : hz - d.position.z;
    return Math.abs(along) < d.width / 2 && hy > d.position.y && hy < d.position.y + d.height;
  }

  /** True while record r is out of sight indoors (in a hidden place, see PlaceDef.hidden), without a body. */
  indoors(r: number): boolean {
    return this.schedules?.indoors(r) ?? false;
  }

  /** Appearance of every record, packed for the renderer (null for ambient populations). */
  rosterAppearance(): Float32Array | null {
    if (!this.records.length) return null;
    const out = new Float32Array(this.records.length * APPEARANCE_FLOATS);
    // With each person's own way of walking (src/social/gait.ts).
    for (const rec of this.records) packAppearance(rec.appearance, out, rec.id * APPEARANCE_FLOATS, packGaitTraits(gaitTraitsFor(rec)));
    return out;
  }

  static async create(map: MapDef, seed: number, opts: SimOptions): Promise<Simulation> {
    await initNav();
    return new Simulation(map, seed, buildNavWorld(map), opts);
  }

  get agentCount(): number {
    return this.backend.count;
  }

  /** Record r's body (agent index), or -1 while it has none. Scenario records use agent r. */
  readonly agentOf = (r: number): number => {
    const b = this.backend;
    if (r >= b.count) return -1;
    return b.isActive ? (b.isActive(r) ? r : -1) : r;
  };

  /** For the overlay: x, y, z, tier per record (0 full body, 1 reduced update rate, 2 no body). */
  populationOverlay(): Float32Array {
    const n = this.records.length;
    const out = new Float32Array(n * 4);
    for (let r = 0; r < n; r++) {
      const a = this.agentOf(r);
      if (a >= 0) this.backend.position(a, this.pos);
      else this.schedules!.positionOf(r, this.clock.time, this.pos);
      out[r * 4] = this.pos[0]!;
      out[r * 4 + 1] = this.pos[1]!;
      out[r * 4 + 2] = this.pos[2]!;
      out[r * 4 + 3] = a < 0 ? 2 : (this.backend.simLevel?.(a) ?? 1) > 1 ? 1 : 0;
    }
    return out;
  }

  /** People who heard something and turn to look once their reaction delay is up. */
  private heard: Array<{ at: number; agent: number; x: number; z: number }> = [];

  /**
   * A shout (or any sudden loud sound) at (x, y, z): everyone who hears it turns to look, each
   * after their own reaction time (0.2-0.8 s). Sound carries through the space map: within 30 m
   * in the same space, 15 m through one doorway, 8 m through two; not between storeys. Without a
   * space map: within 20 m on the same storey. Returns how many heard it.
   */
  shout(x: number, y: number, z: number): number {
    return this.listeners(x, y, z, 1, (a) => this.heard.push({ at: this.clock.time + this.rng.range(0.2, 0.8), agent: a, x, z }));
  }

  /**
   * Hearing range (m) at `loud` (a shout is 1) from space `src` to a listener at (x, y, z).
   * A shout carries 30 m in the same space, 15 m through one doorway, 8 m through two; quieter
   * sounds proportionally less. Without a space map, 20 m on the same storey.
   */
  private hearRange(src: number, x: number, y: number, z: number, loud: number): number {
    const sm = this.navData.spaces;
    if (!sm) return 20 * loud;
    const hops = spaceHops(sm, src, spaceAt(sm, x, y, z), 4);
    return (hops === 0 ? 30 : hops <= 2 ? 15 : hops <= 4 ? 8 : 0) * loud;
  }

  /** True if a sound of loudness `loud` at (fx, fy, fz) is heard at (tx, ty, tz). */
  hears(fx: number, fy: number, fz: number, tx: number, ty: number, tz: number, loud: number): boolean {
    if (Math.abs(ty - fy) > 2.5) return false;
    const d = Math.hypot(tx - fx, tz - fz);
    if (d > 30 * loud) return false;
    const sm = this.navData.spaces;
    return d <= this.hearRange(sm ? spaceAt(sm, fx, fy + 0.1, fz) : -1, tx, ty, tz, loud);
  }

  /** Calls fn for everyone in the world who hears a sound of loudness `loud` at (x, y, z); returns how many. */
  private listeners(x: number, y: number, z: number, loud: number, fn: (agent: number) => void): number {
    const b = this.backend;
    const sm = this.navData.spaces;
    const src = sm ? spaceAt(sm, x, y + 0.1, z) : -1;
    const reach = 30 * loud;
    let heard = 0;
    const visit = (a: number) => {
      b.position(a, this.pos);
      const d = Math.hypot(this.pos[0]! - x, this.pos[2]! - z);
      if (d > reach || Math.abs(this.pos[1]! - y) > 2.5) return;
      if (d > this.hearRange(src, this.pos[0]!, this.pos[1]!, this.pos[2]!, loud)) return;
      heard++;
      fn(a);
    };
    for (let a = 0; a < b.count; a++) if (!b.isActive || b.isActive(a)) visit(a);
    return heard;
  }

  /** The place at a point (a room before the corridor round it), or null on open ground. */
  placeAt(x: number, y: number, z: number): PlaceDef | null {
    let best: PlaceDef | null = null;
    for (const p of this.map.places) {
      if (x < p.min.x || x > p.max.x || z < p.min.z || z > p.max.z || y < p.min.y - 0.5 || y > p.max.y) continue;
      if (!best || (best.passage && !p.passage)) best = p;
    }
    return best;
  }

  /** The setting at a point (see src/social/settings.ts): its id and norms. */
  settingAt(x: number, y: number, z: number): { id: string; norms: SettingNorms } {
    const id = settingIdOf(this.map, this.placeAt(x, y, z));
    return { id, norms: normsOf(id) };
  }

  /**
   * Agent `agent` says a line of `kind` (see src/social/speech.ts) to `to` (an agent, -2 the
   * player, or -1 nobody in particular). It's heard like a quieter shout: the person it's said
   * to looks round, and so does anyone in earshot of a complaint or an order. Below a shout, the
   * setting sets the voice (quieter in a lift or at desks).
   */
  say(agent: number, kind: LineKind, to = -1, words?: string): SpeechLine {
    const options = this.lines[kind];
    const text = words ?? options[this.speechRng.int(options.length)]!;
    const b = this.backend;
    b.position(agent, this.pos);
    const x = this.pos[0]!, y = this.pos[1]!, z = this.pos[2]!;
    const base = LOUDNESS[kind];
    const loud = base >= 0.8 ? base : Math.min(0.79, base * this.settingAt(x, y, z).norms.voice);
    const record = this.records[agent]?.id ?? agent;
    const t = this.clock.time;
    const line: SpeechLine = { t, agent, record, kind, text, loud, to };
    this.speech.push(line);
    if (this.speech.length > 2000) this.speech.splice(0, this.speech.length - 2000);
    if (COURTESY.has(kind) && this.courtesyHeard(agent, x, y, z, t)) line.quiet = true;
    else if (this.speechOut.length < 64) this.speechOut.push({ record, text, loud });
    if (to >= 0) this.heard.push({ at: t + this.speechRng.range(0.2, 0.5), agent: to, x, z });
    if (loud >= 0.4) {
      this.listeners(x, y, z, loud, (a) => {
        if (a !== agent && a !== to) this.heard.push({ at: t + this.speechRng.range(0.2, 0.8), agent: a, x, z });
      });
    }
    return line;
  }

  /** Courtesies voiced lately (see COURTESY): where, when, by whom. */
  private courtesies: Array<{ t: number; agent: number; x: number; y: number; z: number }> = [];

  /** True if a courtesy here and now would go unvoiced (one was just voiced nearby, or by them). */
  private courtesyHeard(agent: number, x: number, y: number, z: number, t: number): boolean {
    const P = SPEECH_PARAMS;
    const keep = Math.max(P.courtesyGap, P.courtesySelf);
    if (this.courtesies.length && t - this.courtesies[0]!.t > keep) this.courtesies = this.courtesies.filter((c) => t - c.t <= keep);
    for (const c of this.courtesies) {
      if (c.agent === agent && t - c.t < P.courtesySelf) return true;
      if (t - c.t < P.courtesyGap && Math.abs(c.y - y) < 2 && Math.hypot(c.x - x, c.z - z) < P.courtesyRadius) return true;
    }
    this.courtesies.push({ t, agent, x, y, z });
    return false;
  }

  /** Agent `agent` makes a gesture (see GESTURES) for `seconds`; 'none' stops one. */
  gesture(agent: number, kind: Gesture, seconds = 3): void {
    if (agent >= this.gestureKind.length) {
      const n = Math.max(agent + 1, this.backend.count, this.gestureKind.length * 2);
      const k = new Uint8Array(n);
      k.set(this.gestureKind);
      this.gestureKind = k;
      const u = new Float64Array(n);
      u.set(this.gestureUntil);
      this.gestureUntil = u;
    }
    this.gestureKind[agent] = Math.max(0, GESTURES.indexOf(kind));
    this.gestureUntil[agent] = kind === 'none' ? 0 : this.clock.time + seconds;
  }

  /** The gesture agent `agent` is making now. */
  gestureOf(agent: number): Gesture {
    return agent < this.gestureKind.length && this.gestureUntil[agent]! > this.clock.time ? GESTURES[this.gestureKind[agent]!]! : 'none';
  }

  /** Lines said since the last call (for the renderer's speech bubbles). */
  takeSpeech(): SpeechBubble[] {
    const out = this.speechOut;
    this.speechOut = [];
    return out;
  }

  /**
   * Takes record r out of its schedule to stand at `spot` facing `yaw` until `release` (see
   * ScheduleSystem.hold). People held this way are in the way of others like anyone standing;
   * they can be asked to move, and are told to by people with authority.
   */
  hold(r: number, spot: Vec3, yaw: number): boolean {
    return this.schedules?.hold(r, this.agentOf(r), spot, yaw, this.backend) ?? false;
  }

  /**
   * Starts one of the scenario's events now: an event type of the director's (cast as it
   * decides, `request` passed to its casting), or one of ScenarioInstance.events. Returns false
   * if there's no event by that id, or it couldn't be cast.
   */
  startEvent(id: string, request?: unknown, opts: { show?: boolean; certainty?: Certainty } = {}): boolean {
    const show = opts.show ?? false;
    // (A director's event not castable yet is tried again for a minute and a half: true if under
    // way or waiting. Just after a jump, people are still sitting down, or the bell hasn't gone.)
    if (this.director.has(id)) {
      // To be shown: everyone gets a body first, so it's cast as it would be anywhere.
      if (show && this.viewer && this.lod && this.lodHost) {
        this.showing = { id, since: this.clock.time };
        this.lod.update(0, null, this.lodHost);
      }
      const ok = this.director.start(id, this.eventWorld, request, 90, opts.certainty) !== null || this.director.waiting > 0;
      if (!ok) this.showing = null;
      this.checkShowing();
      return ok;
    }
    const make = this.scenario?.events?.[id];
    if (!make) return false;
    const sim = this;
    const host: EventHost = {
      get time() {
        return sim.clock.time;
      },
      records: this.records,
      agentOf: (r) => this.agentOf(r),
      positionOf: (r, out) => {
        const a = this.agentOf(r);
        if (a >= 0) this.backend.position(a, out);
        else this.schedules?.positionOf(r, this.clock.time, out);
      },
      hold: (r, spot, yaw) => this.hold(r, spot, yaw),
      release: (r) => this.release(r),
      isHeld: (r) => this.isHeld(r),
      rng: this.rng.fork(`event:${id}:${Math.round(this.clock.time)}`),
    };
    const ev = make();
    ev.start(host);
    this.events.push({ ev, host, since: this.clock.time });
    if (show && this.viewer && ev.scene) this.showAt(ev.scene);
    return true;
  }

  /** Where events are going on now (kept populated by the LOD). */
  private scenes(): ReadonlyArray<{ x: number; y: number; z: number }> {
    const d = this.director.scenes();
    if (!this.events.length) return d;
    const out: Array<{ x: number; y: number; z: number }> = [...d];
    for (const e of this.events) if (e.ev.scene) out.push(e.ev.scene);
    return out;
  }

  /** A requested event to be shown: once it's under way, a spot to watch it from. */
  private checkShowing(): void {
    const s = this.showing;
    if (!s) return;
    const t = this.clock.time;
    if (t - s.since > 100) {
      this.showing = null;
      return;
    }
    const log = this.director.log;
    let e = null;
    for (let k = log.length - 1; k >= 0 && !e; k--) if (log[k]!.type === s.id && log[k]!.data.requested !== undefined && log[k]!.start >= s.since) e = log[k]!;
    if (!e) return;
    this.showing = null;
    if (!e.live || e.end !== null) return;
    const scene = this.director.scenes().find((x) => x.id === e.id);
    if (scene) this.showAt(scene);
  }

  /**
   * Takes the viewer to watch something at `at`: a clear spot in the front row, 2.8 m from it if
   * there's room (further out a crowd gathers in front and all you see is backs), up to 9 m; on
   * its floor, in the same room (or with a clear line of sight along a passage, past no shut
   * door), not on top of anyone. If the crowd has taken every spot that near (a packed corridor),
   * further back, to 15 m; then squeezed in among them, nearest first.
   */
  private showAt(at: { x: number; y: number; z: number }): void {
    const w = this.eventWorld;
    const o = new Float64Array(3);
    const here = w.placeAt(at.x, at.y, at.z);
    const room = here && !here.passage ? here : null;
    const tries: Array<[readonly number[], number]> = [
      [[2.8, 3.4, 4.2, 5.5, 7, 9], 0.7],
      [[12, 15], 0.7],
      [[2.8, 3.4, 4.2, 5.5, 7, 9, 12, 15], 0.4],
    ];
    for (const [radii, clear] of tries) {
      for (const r of radii) {
        for (let k = 0; k < 16; k++) {
          const a = (k / 16) * Math.PI * 2;
          if (!w.walkableNear(at.x + r * Math.cos(a), at.y, at.z + r * Math.sin(a), 0.7, o)) continue;
          const x = o[0]!, y = o[1]!, z = o[2]!;
          if (Math.abs(y - at.y) > 0.6 || Math.hypot(x - at.x, z - at.z) < 2.2) continue;
          if (room ? w.placeAt(x, y, z) !== room : !this.clearLine(x, y, z, at.x, at.z)) continue;
          let taken = false;
          w.forEachNear(x, y, z, clear, () => {
            taken = true;
          });
          if (taken) continue;
          const spot: ShowSpot = { x, y, z, yaw: Math.atan2(-(at.x - x), -(at.z - z)), pitch: -0.15 };
          this.shown = spot;
          // The viewer is there from now on, for the LOD and the crowd, before the next update.
          this.player = { x, y, z };
          if (this.viewer) Object.assign(this.viewer, { x, y, z, yaw: spot.yaw, pitch: spot.pitch });
          return;
        }
      }
    }
  }

  /** No walls between two points (navmesh boundary edges), from a point on the navmesh. */
  private clearLine(ax: number, ay: number, az: number, x: number, z: number): boolean {
    const r = Math.hypot(x - ax, z - az) + 0.5;
    const ne = edgesNear(this.navData, ax, ay, az, r, this.losBuf, this.losStamp, ++this.losMark);
    return clearOfEdges(this.navData, this.losBuf, ne, ax, az, x, z) && !this.objects.blocksSight(ax, ay, az, x, z);
  }

  /** Where the viewer should be taken (a requested event under way), once; else null. */
  takeShow(): ShowSpot | null {
    const s = this.shown;
    this.shown = null;
    return s;
  }

  /**
   * The director's latest event in words, for the engine panel: what, how long it has been going,
   * its last stage (or how it ended, for a minute after).
   */
  eventSummary(): string {
    for (const e of this.events) if (e.ev.label) return `${e.ev.label} · ${Math.round(this.clock.time - e.since)} s`;
    const log = this.director.log;
    for (let k = log.length - 1; k >= 0; k--) {
      const e = log[k]!;
      if (!e.live) continue;
      const t = this.clock.time;
      if (e.end !== null && t - e.end > 60) return '';
      const type = this.director.label(e.type);
      const last = e.stages.at(-1)?.label ?? '';
      const how = e.data.outcome ? ` (${e.data.outcome})` : '';
      return e.end === null ? `${type} · ${Math.round(t - e.start)} s · ${last}${how}` : `${type}: over${how || ` (${e.outcome})`}`;
    }
    return '';
  }

  /** Number of scenario events running. */
  get eventsRunning(): number {
    return this.events.length + this.director.active.length;
  }

  /** Ends a hold (see hold): the record goes back to its schedule. */
  release(r: number): void {
    this.casual.delete(r);
    this.schedules?.release(r, this.agentOf(r), this.clock.time, this.backend);
  }

  /**
   * A casual stop (see EventWorld.holdCasual): not if someone else already holds r, and never out
   * in a carriageway (nobody stops in the road to chat, to look where others look or to take a
   * call; the cars wouldn't see them in time).
   */
  private holdCasual(r: number, spot: Vec3, yaw: number): boolean {
    const a = this.agentOf(r);
    if (a < 0 || !this.schedules) return false;
    if (this.onCarriageway(spot.x, spot.y, spot.z) || this.inHidden(spot.x, spot.y, spot.z)) return false;
    if (this.schedules.isHeld(r) && !this.casual.has(r)) return false;
    let ok = true;
    if (this.schedules.isHeld(r)) {
      this.schedules.moveHold(r, a, spot, this.backend);
      this.schedules.holdYaw(r, yaw);
    } else ok = this.schedules.hold(r, a, spot, yaw, this.backend);
    if (ok) {
      this.casual.add(r);
      this.onTheWay.add(r);
    }
    return ok;
  }

  /**
   * Whether (x, y, z) is in, or in the mouth of, a hidden place (PlaceDef.hidden: a building's
   * entrance people vanish into). Nobody stops there on the way somewhere else: its door shuts
   * behind them, and only people going in, or coming out on their schedule, pass it.
   */
  private inHidden(x: number, y: number, z: number): boolean {
    if (!this.hiddenAreas) {
      // Each hidden place's room: the place, out to its door (the place is only the back of it).
      const out: number[] = [];
      for (const p of this.map.places) {
        if (!p.hidden) continue;
        let [x0, z0, x1, z1] = [p.min.x - 0.4, p.min.z - 0.4, p.max.x + 0.4, p.max.z + 0.4];
        const d = p.hidden.door ? this.map.doors?.find((q) => q.id === p.hidden!.door) : undefined;
        if (d) {
          const hx = d.axis === 'x' ? d.width / 2 : 0;
          const hz = d.axis === 'z' ? d.width / 2 : 0;
          x0 = Math.min(x0, d.position.x - hx);
          x1 = Math.max(x1, d.position.x + hx);
          z0 = Math.min(z0, d.position.z - hz);
          z1 = Math.max(z1, d.position.z + hz);
        }
        out.push(x0, z0, x1, z1, p.min.y, p.max.y);
      }
      this.hiddenAreas = Float64Array.from(out);
    }
    const H = this.hiddenAreas;
    const m = 0.3;
    for (let o = 0; o < H.length; o += 6) {
      if (y < H[o + 4]! - 0.5 || y > H[o + 5]!) continue;
      if (x >= H[o]! - m && x <= H[o + 2]! + m && z >= H[o + 1]! - m && z <= H[o + 3]! + m) return true;
    }
    return false;
  }

  /** Whether (x, y, z) is on one of the map's carriageways or junctions, kerb to kerb. */
  private onCarriageway(x: number, y: number, z: number): boolean {
    const R = this.roads;
    for (let o = 0; o + 4 < R.length; o += 5) {
      if (x >= R[o]! && x <= R[o + 2]! && z >= R[o + 1]! && z <= R[o + 3]! && Math.abs(y - R[o + 4]!) < 0.6) return true;
    }
    return false;
  }

  private releaseCasual(r: number): void {
    if (!this.casual.has(r)) return;
    this.casual.delete(r);
    if (this.schedules?.isHeld(r)) this.release(r);
  }

  /**
   * How well two records know each other: friends (the same group, or a relation of 0.5 or
   * more), acquaintances (a circle in common), familiar strangers (a routine in common), or
   * strangers.
   */
  familiarity(a: number, b: number): Familiarity {
    const ra = this.records[a];
    const rb = this.records[b];
    if (!ra || !rb) return Familiarity.Stranger;
    if ((ra.group !== undefined && ra.group === rb.group) || (this.relations.get(pairKey(a, b)) ?? 0) >= 0.5) return Familiarity.Friend;
    if (ra.circles && rb.circles && ra.circles.some((c) => rb.circles!.includes(c))) return Familiarity.Acquaintance;
    if (ra.routines && rb.routines && ra.routines.some((c) => rb.routines!.includes(c))) return Familiarity.Familiar;
    return Familiarity.Stranger;
  }

  /**
   * A spot at the edge of the walkable area near a point, to stand at out of the way: 0.4 m in
   * from an edge at least 1.2 m long (a wall, a shop front, not a bollard), 1.6 m or more from a
   * doorway, not in a building's hidden entrance, with nobody standing within 0.8 m. The nearest
   * such; yaw faces away from the edge.
   */
  standingSpot(x: number, y: number, z: number, radius: number, out: Float64Array): boolean {
    const nav = this.navData;
    this.edgeStamp ??= new Uint32Array(nav.wallCount);
    const n = edgesNear(nav, x, y, z, radius, this.edgeBuf, this.edgeStamp, ++this.edgeMark);
    const w = nav.walls;
    let best = Infinity;
    for (let k = 0; k < n; k++) {
      const o = this.edgeBuf[k]! * 8;
      const ax = w[o]!;
      const az = w[o + 2]!;
      const ex = w[o + 3]! - ax;
      const ez = w[o + 5]! - az;
      const len = Math.hypot(ex, ez);
      if (len < 1.2) continue;
      // The nearest point on the edge, kept 0.5 m from its ends.
      const t = Math.max(0.5 / len, Math.min(1 - 0.5 / len, ((x - ax) * ex + (z - az) * ez) / (len * len)));
      const nx = w[o + 6]!;
      const nz = w[o + 7]!;
      const sx = ax + ex * t + nx * 0.4;
      const sz = az + ez * t + nz * 0.4;
      const d = Math.hypot(sx - x, sz - z);
      if (d >= best || d > radius) continue;
      if (findFloor(nav, sx, sz, y + 0.1, 0.6, this.floorTmp) < 0) continue;
      const sy = this.floorTmp[0]!;
      if (nav.spaces && openingDistance(nav.spaces, sx, sy, sz) < 1.6) continue;
      if (this.inHidden(sx, sy, sz)) continue;
      if (!clearOfEdges(nav, this.edgeBuf, n, x, z, sx, sz)) continue;
      let taken = false;
      this.backend.forEachNear?.(sx, sy, sz, 0.8, () => {
        taken = true;
      });
      if (taken) continue;
      best = d;
      out[0] = sx;
      out[1] = sy;
      out[2] = sz;
      out[3] = Math.atan2(-nx, -nz);
    }
    return best < Infinity;
  }

  /** True while record r is held. */
  isHeld(r: number): boolean {
    return this.schedules?.isHeld(r) ?? false;
  }

  /** The agent with a body for a record id (scenario records keep their ids; ambient NPC i is id i), or -1. */
  agentOfRecordId(id: number): number {
    if (!this.records.length) return id < this.backend.count ? id : -1;
    const r = this.records.findIndex((rec) => rec.id === id);
    return r < 0 ? -1 : this.agentOf(r);
  }

  /** For the inspector: what agent `a` last made of being held up, or null. */
  inspect(a: number): Inspection | null {
    return this.reactions.inspect(a);
  }

  /** The inspector in words, for the engine panel. */
  describe(a: number): string {
    // Reacting to something (a behaviour): what, and which rule.
    const why = this.behaviours.explain(a, 12);
    if (why) return why;
    const i = this.reactions.inspect(a);
    const ann = this.reactions.annoyance(a);
    if (!i || this.clock.time - i.t > 6) {
      const ag = this.agitation?.describe(a, (r) => this.records[r]?.name ?? 'someone');
      if (ag) return ag;
      return ann > 0.05 ? `annoyed ${Math.round(ann * 100)}%` : 'nothing in the way';
    }
    const who = i.heldBy === PLAYER ? 'you' : 'someone standing';
    const where = i.depth === 0 ? `held up by ${who}` : `${i.depth} back in a queue behind ${who}`;
    const opts = i.options
      .filter((o) => o.p > 0.005)
      .sort((p, q) => q.p - p.p)
      .map((o) => `${o.option} ${Math.round(o.p * 100)}%`)
      .join(' · ');
    return `${where}, ${Math.round(i.held)} s · annoyed ${Math.round(i.annoyance * 100)}% · ${opts} → ${i.chosen}`;
  }

  private personality(agent: number): Personality {
    let p = this.personalities[agent];
    if (!p) {
      const rec = this.records[agent];
      p = personalityOf(rec ?? { id: agent });
      this.personalities[agent] = p;
    }
    return p;
  }

  /** True if agent a can see the floor point (x, z): no edge of the walkable area in between. */
  private sees(a: number, x: number, z: number): boolean {
    const b = this.backend;
    b.position(a, this.pos);
    const ax = this.pos[0]!, ay = this.pos[1]!, az = this.pos[2]!;
    const r = Math.hypot(x - ax, z - az) + 0.5;
    const ne = edgesNear(this.navData, ax, ay, az, r, this.losBuf, this.losStamp, ++this.losMark);
    return clearOfEdges(this.navData, this.losBuf, ne, ax, az, x, z) && !this.objects.blocksSight(ax, ay, az, x, z);
  }

  private makeReactionHost(): ReactionHost {
    const sim = this;
    const posOf = (a: number, o: Float64Array) => this.backend.position(a, o);
    return {
      get crowd() {
        return sim.backend;
      },
      get time() {
        return sim.clock.time;
      },
      personality: (a) => this.personality(a),
      authority: (a) => this.records[a]?.authority ?? 0,
      groupOf: (a) => this.records[a]?.group ?? -1,
      // Standing about absorbed in something: held, and not still on the way somewhere an event
      // sent them (being walked to the office isn't being in anyone's way, any more than walking).
      isHeld: (a) => (this.schedules?.isHeld(a) ?? false) && !this.onTheWay.has(a),
      stepAside: (a, x, y, z) => {
        // In something that can't be stopped yet: they don't budge (a near miss for it).
        if (!this.director.allows(a, 'asked to move', this.clock.time)) return;
        if (this.schedules?.isHeld(a)) this.schedules.moveHold(a, a, { x, y, z }, this.backend);
        else {
          this.backend.unpin(a);
          this.backend.setGoal(a, { x, y, z });
        }
      },
      release: (a, own) => {
        if (!own && !this.director.allows(a, 'told to move on', this.clock.time)) return;
        this.schedules?.release(a, a, this.clock.time, this.backend);
      },
      say: (a, kind, to) => void this.say(a, kind, to),
      canGoOtherWay: (a) => this.routeChoice.enabled && this.routeChoice.canSwitch(a, posOf),
      goOtherWay: (a) => {
        if (!this.routeChoice.enabled || !this.routeChoice.reconsiderNow(a, posOf)) return false;
        this.backend.setGoal(a, this.routeChoice.destinationOf(a));
        return true;
      },
      get player() {
        const p = sim.player;
        return p ? { x: p.x, y: p.y, z: p.z, vx: sim.playerVel.x, vz: sim.playerVel.z } : null;
      },
      hears: (fx, fy, fz, tx, ty, tz, loud) => this.hears(fx, fy, fz, tx, ty, tz, loud),
      sees: (a, x, z) => this.sees(a, x, z),
      authorities: () => {
        const out: number[] = [];
        const sch = this.schedules;
        if (!sch) return out;
        for (let r = 0; r < this.records.length; r++) {
          if (!this.records[r]!.authority) continue;
          const a = this.agentOf(r);
          if (a >= 0 && sch.settledIn(r) && !sch.onErrand(r)) out.push(a);
        }
        return out;
      },
      sendTo: (a, x, y, z, done) => this.schedules?.startErrand(a, a, { x, y, z }, this.clock.time, this.backend, done) ?? false,
      goTo: (a, x, y, z) => {
        if (!this.schedules || this.schedules.isHeld(a)) return false;
        this.backend.position(a, this.pos);
        return this.schedules.hold(a, a, { x, y, z }, Math.atan2(-(x - this.pos[0]!), -(z - this.pos[2]!)), this.backend);
      },
      walkable: (x, y, z) => findFloor(this.navData, x, z, y, 0.6, this.floorTmp) >= 0,
      // Held up and saying so: annoyed with whoever it is (scenario records are agents).
      complained: (a, head) => this.agitation?.blocked(a, head === PLAYER ? AGITATION_PLAYER : head, this.clock.time),
    };
  }

  /** The natives (src/events/world.ts): what event scripts can do. Records here are agents. */
  private makeEventWorld(): EventWorld {
    const sim = this;
    const b = () => this.backend;
    const p0 = new Float64Array(3);
    const p1 = new Float64Array(3);
    const body = (r: number) => this.agentOf(r);
    const placeAt = (x: number, y: number, z: number): PlaceDef | null => this.placeAt(x, y, z);
    const walkableNear = (x: number, y: number, z: number, radius: number, out: Float64Array): boolean => {
      for (let ring = 0; ring <= 6; ring++) {
        const d = (radius * ring) / 6;
        for (let k = 0; k < (ring ? 8 : 1); k++) {
          const a = (k / 8) * Math.PI * 2;
          const cx = x + Math.sin(a) * d;
          const cz = z + Math.cos(a) * d;
          if (findFloor(this.navData, cx, cz, y + 0.1, 0.6, this.floorTmp) < 0) continue;
          out[0] = cx;
          out[1] = this.floorTmp[0]!;
          out[2] = cz;
          return true;
        }
      }
      return false;
    };
    const hearsAt = (x: number, y: number, z: number, to: number, loud: number): Heard => {
      const a = body(to);
      if (a < 0) return 'no';
      b().position(a, p1);
      if (this.hears(x, y, z, p1[0]!, p1[1]!, p1[2]!, loud)) return 'clear';
      // Through a wall: raised voices carry, muffled, to the rooms either side.
      return Math.abs(p1[1]! - y) < 2 && Math.hypot(p1[0]! - x, p1[2]! - z) <= 12 * loud ? 'muffled' : 'no';
    };
    return {
      get time() {
        return sim.clock.time;
      },
      get records() {
        return sim.records;
      },
      get viewer() {
        return sim.viewer ?? sim.player;
      },
      hasBody: (r) => body(r) >= 0,
      lineOfSight: (ax, ay, az, bx, bz) => this.clearLine(ax, ay, az, bx, bz),
      playerFilming: () => this.playerFilming,
      changeOpinion: (r, d) => this.changeOpinion(r, d),
      emit: (s) => this.emit(s),
      pushPlayer: (dx, dz, distance) => {
        const d = Math.hypot(dx, dz) || 1;
        // The push dies away as exp(-6t): a starting speed of 6 x distance covers the distance.
        const v = 6 * distance;
        const p = (this.pushOut ??= { x: 0, z: 0 });
        p.x += (dx / d) * v;
        p.z += (dz / d) * v;
      },
      embody: (r) => {
        if (body(r) < 0 && this.lodHost) this.lodHost.spawn(r);
        return body(r) >= 0;
      },
      positionOf: (r, out) => {
        const a = body(r);
        if (a >= 0) b().position(a, out);
        else this.schedules?.positionOf(r, this.clock.time, out);
      },
      placeOf: (r) => this.schedules?.currentPlace(r) ?? null,
      atSlot: (r) => this.schedules?.atSlot(r) ?? false,
      isSeated: (r) => {
        const a = body(r);
        return a >= 0 && b().isPinned(a) && (b().poseOf?.(a) ?? 0) > 0.5;
      },
      personality: (r) => this.personality(r),
      authority: (r) => this.records[r]?.authority ?? 0,
      ageOf: (r) => this.records[r]?.age,
      place: (id) => this.map.places.find((p) => p.id === id),
      placeAt,
      forEachNear: (x, y, z, radius, fn) => {
        const n = this.records.length || b().count;
        b().forEachNear?.(x, y, z, radius, (a) => {
          if (a < n && (!b().isActive || b().isActive!(a))) fn(a);
        });
      },
      walkableNear,
      distance: (r1, r2) => {
        sim.eventWorld.positionOf(r1, p0);
        sim.eventWorld.positionOf(r2, p1);
        return Math.hypot(p0[0]! - p1[0]!, p0[2]! - p1[2]!) + (Math.abs(p0[1]! - p1[1]!) > 1.5 ? 1000 : 0);
      },
      goTo: (r, spot, yaw) => {
        const a = body(r);
        if (a < 0 || !this.schedules) return false;
        if (this.casual.delete(r)) this.encounters?.interrupt(this.eventWorld, r);
        if (this.schedules.isHeld(r)) {
          this.schedules.moveHold(r, a, spot, b());
          this.schedules.holdYaw(r, yaw);
          this.onTheWay.add(r);
          return true;
        }
        const ok = this.schedules.hold(r, a, spot, yaw, b());
        if (ok) this.onTheWay.add(r);
        return ok;
      },
      approach: (r, target, distance) => {
        const a = body(r);
        if (a < 0) return false;
        sim.eventWorld.positionOf(target, p0);
        b().position(a, p1);
        let dx = p1[0]! - p0[0]!;
        let dz = p1[2]! - p0[2]!;
        const d = Math.hypot(dx, dz) || 1;
        dx /= d;
        dz /= d;
        const spot = new Float64Array(3);
        if (!walkableNear(p0[0]! + dx * distance, p0[1]!, p0[2]! + dz * distance, 1.2, spot)) return false;
        const yaw = Math.atan2(-(p0[0]! - spot[0]!), -(p0[2]! - spot[2]!));
        return sim.eventWorld.goTo(r, { x: spot[0]!, y: spot[1]!, z: spot[2]! }, yaw);
      },
      release: (r) => this.release(r),
      isHeld: (r) => this.isHeld(r),
      arrived: (r) => {
        const a = body(r);
        return a >= 0 && this.isHeld(r) && b().isPinned(a);
      },
      face: (r, x, z, seconds = 4) => {
        const a = body(r);
        if (a < 0) return;
        b().position(a, p0);
        const yaw = Math.atan2(-(x - p0[0]!), -(z - p0[2]!));
        if (b().isPinned(a) && (b().poseOf?.(a) ?? 0) < 0.5) {
          // Standing on a spot: turn the whole body.
          b().pin(a, { x: p0[0]!, y: p0[1]!, z: p0[2]! }, yaw, false);
          if (this.isHeld(r)) this.schedules!.holdYaw(r, yaw);
        } else if (!b().isPinned(a)) b().face?.(a, yaw);
        b().lookAt?.(a, x, z, seconds);
      },
      lookAt: (r, x, z, seconds, atPerson) => {
        const a = body(r);
        if (a < 0) return;
        b().lookAt?.(a, x, z, seconds);
        // Others may look where they look (src/social/encounters.ts), unless it's at a person.
        if (this.encounters && !atPerson) {
          b().position(a, p0);
          const g = this.gestureOf(a);
          this.encounters.noteLook(r, x, p0[1]!, z, this.clock.time, seconds, g === 'lookUp' || g === 'pointUp' || g === 'filmUp');
        }
      },
      standUp: (r) => {
        const a = body(r);
        if (a >= 0) b().setSeated?.(a, false);
      },
      sitDown: (r) => {
        const a = body(r);
        if (a >= 0) b().setSeated?.(a, true);
      },
      slow: (r, seconds) => {
        const a = body(r);
        if (a >= 0) b().pause?.(a, seconds);
      },
      hurry: (r, factor, seconds) => {
        const a = body(r);
        if (a >= 0) b().hurry?.(a, factor, seconds);
      },
      stagger: (r, dx, dz, distance) => {
        const a = body(r);
        if (a < 0) return;
        b().position(a, p0);
        const spot = new Float64Array(3);
        const to = walkableNear(p0[0]! + dx * distance, p0[1]!, p0[2]! + dz * distance, 0.6, spot) ? spot : p0;
        if (this.isHeld(r)) {
          this.schedules!.moveHold(r, a, { x: to[0]!, y: to[1]!, z: to[2]! }, b());
        } else if (b().isPinned(a)) b().unpin(a);
        b().stagger?.(a, dx * distance * 2.2, dz * distance * 2.2);
      },
      say: (r, kind, to = -1, words) => {
        const a = body(r);
        if (a >= 0) this.say(a, kind, to >= 0 ? body(to) : -1, words);
      },
      gesture: (r, kind, seconds = 3) => {
        const a = body(r);
        if (a >= 0) this.gesture(a, kind, seconds);
      },
      hears: (from, to, loud) => {
        sim.eventWorld.positionOf(from, p0);
        return hearsAt(p0[0]!, p0[1]!, p0[2]!, to, loud);
      },
      hearsAt,
      outdoors: (x, y, z) => this.settingAt(x, y, z).norms.outdoors,
      sees: (r, x, y, z, range = 30) => {
        const a = body(r);
        if (a < 0) return false;
        b().position(a, p1);
        if (Math.abs(p1[1]! - y) > 2 || Math.hypot(p1[0]! - x, p1[2]! - z) > range) return false;
        // Inside a room, furniture is low: everyone in it can see everyone else.
        const here = placeAt(p1[0]!, p1[1]!, p1[2]!);
        if (here && !here.passage && here === placeAt(x, y, z)) return true;
        return this.sees(a, x, z);
      },
      velocityOf: (r, out) => {
        const a = body(r);
        if (a < 0 || !b().velocity) return false;
        b().velocity!(a, out);
        return true;
      },
      setPace: (r, factor) => {
        const a = body(r);
        if (a >= 0) b().setSpeed?.(a, (this.records[r]?.speed ?? 1.34) * factor);
      },
      trip: (r, out) => this.schedules?.tripOf(r, out) ?? NaN,
      walking: (r) => this.schedules?.isWalking(r) ?? false,
      settingAt: (x, y, z) => this.settingAt(x, y, z).norms,
      familiarity: (a1, a2) => this.familiarity(a1, a2),
      detailed: (r) => {
        const a = body(r);
        return a >= 0 && (b().simLevel?.(a) ?? 1) <= 1;
      },
      gestureOf: (r) => {
        const a = body(r);
        return a >= 0 ? this.gestureOf(a) : 'none';
      },
      playerAt: (out) => {
        const pl = this.player;
        if (!pl) return false;
        out[0] = pl.x;
        out[1] = pl.y;
        out[2] = pl.z;
        return true;
      },
      playerVelocity: () => this.playerVel,
      standingSpot: (x, y, z, radius, out) => this.standingSpot(x, y, z, radius, out),
      anchorNear: (kinds, x, y, z, radius, out) => {
        let best = radius;
        let found = false;
        for (const a of this.anchors) {
          if (!kinds.includes(a.kind) || Math.abs(a.y - y) > 2) continue;
          const d = Math.hypot(a.x - x, a.z - z);
          if (d > best) continue;
          best = d;
          found = true;
          out[0] = a.x;
          out[1] = a.y;
          out[2] = a.z;
        }
        return found;
      },
      doorNear: (x, y, z, radius, out) => this.objects.doorNear(x, y, z, radius, out),
      holdDoor: (door, seconds) => this.objects.holdOpen(door, this.clock.time, seconds),
      routeThrough: (r, ax, az, bx, bz, y) => {
        const a = body(r);
        const f = b().routeCrosses;
        return a < 0 || !f ? undefined : f.call(b(), a, ax, az, bx, bz, y);
      },
      holdCasual: (r, spot, yaw) => this.holdCasual(r, spot, yaw),
      onCarriageway: (x, y, z) => this.onCarriageway(x, y, z),
      releaseCasual: (r) => this.releaseCasual(r),
      isCasual: (r) => this.casual.has(r),
      relation: (a1, a2) => {
        const v = this.relations.get(pairKey(a1, a2));
        if (v !== undefined) return v;
        const g = this.records[a1]?.group;
        return g !== undefined && g === this.records[a2]?.group ? 0.5 : 0;
      },
      setRelation: (a1, a2, v) => void this.relations.set(pairKey(a1, a2), Math.max(-1, Math.min(1, v))),
      contacts: (r) => {
        const own = this.scenario?.contacts?.(r);
        if (own) return own;
        if (!this.groupMembers) {
          this.groupMembers = new Map();
          this.records.forEach((rec, k) => {
            if (rec.group === undefined) return;
            const m = this.groupMembers!.get(rec.group);
            if (m) m.push(k);
            else this.groupMembers!.set(rec.group, [k]);
          });
        }
        const g = this.records[r]?.group;
        return g === undefined ? [] : (this.groupMembers.get(g) ?? []).filter((k) => k !== r);
      },
      get rumours() {
        return sim.rumours;
      },
      remember: (r, fact, other = -1) => {
        let m = this.memories.get(r);
        if (!m) this.memories.set(r, (m = []));
        m.push({ t: this.clock.time, fact, other });
      },
      memoryOf: (r) => this.memories.get(r) ?? [],
    };
  }

  /**
   * Who agent a is, for the inspector: name and role, the temperament that stands out, friends and
   * people they've fallen out with, the last things they remember, and what they've heard.
   */
  whoIs(a: number): string {
    const rec = this.records[a];
    if (!rec) return '';
    const parts: string[] = [`${rec.name} (${rec.role})`];
    if (this.map.setting || this.map.places.some((pl) => pl.setting)) {
      this.backend.position(a, this.pos);
      parts.push(`in a ${this.settingAt(this.pos[0]!, this.pos[1]!, this.pos[2]!).id} setting`);
    }
    const p = this.personality(a);
    const traits: string[] = [];
    const word = (v: number, hi: string, lo: string) => (v > 0.68 ? traits.push(hi) : v < 0.32 ? traits.push(lo) : 0);
    word(p.boldness, 'bold', 'timid');
    word(p.patience, 'patient', 'impatient');
    word(p.politeness, 'polite', 'rude');
    word(p.curiosity, 'nosy', 'incurious');
    word(p.conformity, 'goes along', 'own mind');
    word(p.temperament, 'hot-headed', 'even-tempered');
    if (traits.length) parts.push(traits.join(', '));
    const sig = this.agitation ? describeSignals(this.signalsOf(a)) : '';
    if (sig) parts.push(sig);
    const ag = this.agitation?.describe(a, (r) => this.records[r]?.name ?? 'someone');
    if (ag) parts.push(ag);
    const m = this.behaviours.moodOf(a);
    const feel = (['fear', 'anger', 'excitement'] as const).filter((k) => m[k] > 0.15).map((k) => `${k === 'fear' ? 'scared' : k === 'anger' ? 'angry' : 'excited'} ${m[k].toFixed(2)}`);
    if (feel.length) parts.push(feel.join(', '));
    const op = this.opinionOf(a);
    if (Math.abs(op) > 0.15) parts.push(op > 0 ? 'likes you' : 'not keen on you');
    let friends = 0;
    const out: string[] = [];
    if (rec.group !== undefined) for (const x of this.records) if (x.group === rec.group && x !== rec) friends++;
    for (const [k, v] of this.relations) {
      // (See pairKey.)
      const lo = Math.floor(k / 1_000_003);
      const hi = k % 1_000_003;
      if (v <= -0.5 && (lo === a || hi === a)) out.push(this.records[lo === a ? hi : lo]?.name ?? '?');
    }
    if (friends) parts.push(`${friends} friend${friends > 1 ? 's' : ''} about`);
    if (out.length) parts.push(`fallen out with ${out.slice(0, 2).join(', ')}`);
    for (const m of (this.memories.get(a) ?? []).slice(-2)) parts.push(`remembers ${m.fact} (${formatTime(m.t, false)})`);
    for (const rm of this.rumours.rumours.slice(-3)) {
      const b = this.rumours.belief(a, rm.id);
      if (!b || b.via === 'saw') continue;
      const who = this.records[rm.versions[b.version]!]?.name;
      parts.push(`heard (${b.via === 'phone' ? 'a message' : b.via === 'video' ? 'the video' : 'someone said'}) ${who ? `${who} started it` : rm.about}`);
    }
    return parts.join(' · ');
  }

  /** The day's events so far, newest first (at most `n`), for the panel. */
  timeline(n = 8): TimelineRow[] {
    const w = this.eventWorld;
    const rows: TimelineRow[] = [];
    const log = this.director.log;
    for (let k = log.length - 1; k >= 0 && rows.length < n; k--) {
      const e = log[k]!;
      const place = e.where ? w.placeAt(e.where.x, e.where.y, e.where.z) : null;
      rows.push({
        id: e.id,
        t: e.start,
        label: this.director.label(e.type),
        where: place?.name ?? (e.live ? '' : 'elsewhere'),
        // (How it went, once known: a script may carry on a while with the aftermath.)
        status: e.data.outcome !== undefined ? String(e.data.outcome) : e.end === null ? 'under way' : String(e.outcome ?? ''),
        certainty: String(e.data.certainty ?? 'preventable'),
        nearMisses: Number(e.data.nearMisses) || 0,
        canGo: !!e.where,
        stages: e.stages.map((s) => `${Math.round(s.t - e.start)} s ${s.label}`).join('\n'),
      });
    }
    return rows;
  }

  /** Takes the viewer to where event `id` is (or was) happening. */
  goToEvent(id: number): void {
    const e = this.director.log.find((x) => x.id === id);
    if (e?.where) this.showAt(e.where);
  }

  /**
   * People within `radius` m of the player that E would do something about an event to (the two
   * in a fight, someone with authority nearby), with what it'd do: so the player can act on them
   * even with someone else nearer the crosshair.
   */
  actionable(radius = 4): Array<{ record: number; act: string; alt?: string }> {
    const out: Array<{ record: number; act: string; alt?: string }> = [];
    const v = this.player;
    if (!v || !this.director.active.length) return out;
    const w = this.eventWorld;
    w.forEachNear(v.x, v.y, v.z, radius, (r) => {
      const o = this.director.playerOptions(r, w);
      if (o.use || o.alt) out.push({ record: this.records[r]?.id ?? r, act: o.use?.option.label ?? 'say hello', alt: o.alt?.option.label ?? 'shove' });
    });
    return out;
  }

  /** What E and G on agent a would do (for the prompt): something about an event, or say hello and shove. */
  actLabel(a: number): { use: string; alt: string } {
    const o = this.director.playerOptions(a, this.eventWorld);
    const sorry = this.agitation?.annoyedWith(a, AGITATION_PLAYER) ? 'apologise' : 'say hello';
    return { use: o.use?.option.label ?? sorry, alt: o.alt?.option.label ?? 'shove' };
  }

  /**
   * The player did E (`use`) or G (`alt`) on the NPC with record id `id`: passed to the event it's
   * about (stepping in, telling someone with authority...), or, with nothing going on, E says
   * hello (they say hello back) and G shoves them (a 'shove' stimulus: they may shove back).
   */
  playerAct(id: number, key: 'use' | 'alt' = 'use'): void {
    const a = this.agentOfRecordId(id);
    if (a < 0) return;
    if (this.director.playerAct(a, this.eventWorld, key)) return;
    const p = this.player;
    if (key === 'use') {
      if (p) this.backend.lookAt?.(a, p.x, p.z, 3);
      // Annoyed with the player: E says sorry (see Agitation.apologise).
      if (this.agitation?.apologise(this.eventWorld, a, AGITATION_PLAYER)) {
        this.note('You said sorry', a);
        return;
      }
      this.say(a, 'greet', PLAYER);
      this.changeOpinion(a, 0.03);
      return;
    }
    // A shove: they stagger, and it's a stimulus (they and anyone watching may react).
    this.backend.position(a, this.pos);
    const x = this.pos[0]!, y = this.pos[1]!, z = this.pos[2]!;
    if (p) this.eventWorld.stagger(a, x - p.x, z - p.z, 0.6);
    this.changeOpinion(a, -0.25);
    this.agitation?.shoved(a, AGITATION_PLAYER, this.clock.time, this.eventWorld);
    // Anyone who saw it thinks less of the player too.
    const w = this.eventWorld;
    w.forEachNear(x, y, z, 10, (r) => {
      if (r !== a && w.sees(r, x, y + 1, z, 10)) this.changeOpinion(r, -0.06);
    });
    this.note('You shoved someone', a);
    this.emit({ kind: 'shove', x, y, z, from: BEHAVIOUR_PLAYER, target: a, loud: 0.4, tags: ['shove'] });
  }

  /** The player has their phone up (filming): what's in front of them sees it (see emitFilming). */
  playerFilming = false;
  private lastFilmEmit = -Infinity;
  /** Every 2 s while filming: a silent 'player.film' stimulus (#camera) 3 m ahead of the player. */
  private emitFilming(): void {
    const v = this.viewer;
    if (!this.playerFilming || !v || this.clock.time - this.lastFilmEmit < 2) return;
    this.lastFilmEmit = this.clock.time;
    const d = 3;
    this.emit({ kind: 'player.film', x: v.x - Math.sin(v.yaw) * d, y: v.y, z: v.z - Math.cos(v.yaw) * d, from: BEHAVIOUR_PLAYER, loud: 0, seen: 7, tags: ['camera'] });
  }

  /** A shove for the player since the last call (see EventWorld.pushPlayer), or null. */
  takePush(): { x: number; z: number } | null {
    const p = this.pushOut;
    this.pushOut = null;
    return p;
  }
  private pushOut: { x: number; z: number } | null = null;

  /** The player shouts (see shout): everyone in earshot looks, and it's a stimulus ('shout', #loud). */
  playerShout(): number {
    if (!this.player) return 0;
    const p = this.player;
    this.lastShoutT = this.clock.time;
    this.agitation?.shoutNear(this.eventWorld, p.x, p.y, p.z);
    this.emit({ kind: 'shout', x: p.x, y: p.y, z: p.z, from: BEHAVIOUR_PLAYER, loud: 1, tags: ['loud'] });
    return this.shout(p.x, p.y, p.z);
  }

  // ---- What people make of the player (src/social/agitation.ts), and what everyone gives off.

  /** What the player gives off: kept current each step (see updatePlayerSignals). */
  private readonly pSig: Signals = { ...NO_SIGNALS };
  private lastShoutT = -Infinity;
  private readonly loiter = { x: NaN, z: NaN, t: 0 };
  private readonly npcSignals: Signals[] = [];

  /** What the player carries and wears, whether it's raised, and how dirty they are (0..1). */
  setPlayerSignals(s: { carry?: string; wear?: string; raised?: boolean; dirty?: number }): void {
    const g = this.pSig;
    if (s.carry !== undefined && CARRY[s.carry]) g.carry = s.carry;
    if (s.wear !== undefined && WEAR[s.wear]) g.wear = s.wear;
    if (s.raised !== undefined) g.raised = s.raised;
    if (s.dirty !== undefined) g.dirty = Math.max(0, Math.min(1, s.dirty));
    // What they carry takes room: people give someone with a box a wider berth.
    this.backend.setPlayerRadius?.(0.3 + bulkOf(g));
  }

  /** What the player gives off now (see src/social/signals.ts). */
  get playerSignals(): Readonly<Signals> {
    return this.pSig;
  }

  /** How the player is acting: running, shouting, filming, hanging about in one spot. */
  private updatePlayerSignals(): void {
    const g = this.pSig;
    const t = this.clock.time;
    g.running = Math.hypot(this.playerVel.x, this.playerVel.z) > 2.5;
    g.shouting = t - this.lastShoutT < 3;
    g.filming = this.playerFilming;
    const p = this.player;
    const L = this.loiter;
    if (!p) {
      g.loitering = 0;
      return;
    }
    if (!(Math.hypot(p.x - L.x, p.z - L.z) < 2)) {
      L.x = p.x;
      L.z = p.z;
      L.t = t;
    }
    g.loitering = t - L.t;
  }

  /** What record r gives off: what their record says they carry and wear. */
  private signalsOf(r: number): Signals {
    let g = this.npcSignals[r];
    if (!g) {
      const rec = this.records[r];
      g = { ...NO_SIGNALS, carry: rec?.carry && CARRY[rec.carry] ? rec.carry : 'none', wear: rec?.wear && WEAR[rec.wear] ? rec.wear : 'own' };
      this.npcSignals[r] = g;
    }
    return g;
  }

  private makeAgitationHost(): AgitationHost {
    return {
      behaviours: this.behaviours,
      // Only an event comes first: someone sat or waiting on their schedule can still react.
      busy: (r) => this.director.involves(r),
      opinion: (r) => this.opinionOf(r),
      changeOpinion: (r, d) => this.changeOpinion(r, d),
      playerView: () => {
        const v = this.viewer;
        const p = this.player;
        // Only while the camera is the player's eyes (not watching an event, not a free camera).
        if (!v || !p || this.showing || Math.hypot(v.x - p.x, v.z - p.z) > 1.5) return null;
        return v;
      },
      takeBumps: () => this.backend.takeBumps?.() ?? null,
      note: (text, r) => this.note(text, r),
    };
  }

  /**
   * Events that put a line in the feed (EventType.feed, like small moments) and have ended, having
   * happened in full detail: "Ana: drops their shopping (helped)", once each, in the order they started.
   */
  private noteEnded(): void {
    const log = this.director.log;
    for (; this.eventsNoted < log.length; this.eventsNoted++) {
      const e = log[this.eventsNoted]!;
      if (!this.director.feeds(e.type)) continue;
      if (e.end === null) return;
      if (e.live && e.data.happenedAt !== undefined) this.note(`${this.director.label(e.type).toLowerCase()} (${e.outcome})`, e.cast[0] ?? -1);
    }
  }
  private eventsNoted = 0;

  /** Adds a line to the feed (see feed()), about record r (or -1). */
  private note(text: string, r: number): void {
    let x = NaN, y = NaN, z = NaN; // prettier-ignore
    if (r >= 0 && this.eventWorld.hasBody(r)) {
      this.eventWorld.positionOf(r, this.pos);
      x = this.pos[0]!;
      y = this.pos[1]!;
      z = this.pos[2]!;
    } else if (this.player) ({ x, y, z } = this.player);
    const who = r >= 0 ? (this.records[r]?.name ?? '') : '';
    this.feedRows.push({ t: this.clock.time, text: who && !text.startsWith('You') ? `${who}: ${text}` : text, record: r >= 0 ? (this.records[r]?.id ?? r) : -1, x, y, z });
    if (this.feedRows.length > 40) this.feedRows.splice(0, this.feedRows.length - 40);
  }

  /**
   * Labels for the people near the player (within `radius` m, about their storey, nearest first,
   * at most `max`): who they are, what they're doing, how they feel.
   */
  labels(radius = 16, max = 14): PersonLabel[] {
    const p = this.player;
    if (!p || !this.records.length) return [];
    const w = this.eventWorld;
    const near: Array<[number, number]> = [];
    w.forEachNear(p.x, p.y, p.z, radius, (r) => {
      w.positionOf(r, this.pos);
      if (Math.abs(this.pos[1]! - p.y) < 2.2) near.push([r, Math.hypot(this.pos[0]! - p.x, this.pos[2]! - p.z)]);
    });
    near.sort((a, b) => a[1] - b[1]);
    return near.slice(0, max).map(([r]) => this.personLabel(r));
  }

  private personLabel(r: number): PersonLabel {
    const rec = this.records[r]!;
    const sch = this.schedules;
    // What they're doing: reacting to something, stopped in the street, or their day.
    const why = this.behaviours.explain(r, 4);
    let doing = why ? why.slice(why.lastIndexOf('→') + 1).trim() : (this.encounters?.describe(r) ?? '');
    if (!doing && sch) {
      const label = sch.labelOf(r);
      const place = sch.currentPlace(r);
      const name = place ? this.placeName(place) : '';
      doing = sch.isWalking(r) ? `on the way${label ? `: ${label}` : name ? ` to ${name}` : ''}` : label || (name ? `at ${name}` : '');
    }
    const phone = this.pace?.phoneOf(r);
    if (phone === 'call') doing = doing ? `${doing} · on a call` : 'on a call';
    else if (phone === 'text') doing = doing ? `${doing} · on their phone` : 'on their phone';
    const ag = this.agitation;
    const lv = ag?.levelOf(r) ?? 0;
    const m = this.behaviours.moodOf(r);
    let state = ag?.describe(r, (k) => this.records[k]?.name ?? 'someone') ?? '';
    // (The label's short: who and how much, not the numbers.)
    state = state.replace(/ \d\.\d\d/, '');
    if (!state) {
      const feel = m.fear > 0.3 ? 'scared' : m.anger > 0.3 ? 'angry' : m.excitement > 0.4 ? 'excited' : '';
      const op = this.opinionOf(r);
      state = [feel, op > 0.15 ? 'likes you' : op < -0.15 ? 'not keen on you' : ''].filter(Boolean).join(' · ');
    }
    const tone = m.fear > 0.4 ? 3 : lv >= 0.6 || m.anger > 0.5 ? 2 : lv >= 0.15 ? 1 : 0;
    return { record: rec.id, name: rec.name, role: rec.role, doing, state, tone };
  }

  private placeName(id: string): string {
    if (!this.placeNames) this.placeNames = new Map(this.map.places.map((p) => [p.id, p.name]));
    return this.placeNames.get(id) ?? id;
  }
  private placeNames: Map<string, string> | null = null;

  /**
   * Labels for the buildings within `radius` m of the player: what each is, and how many of the
   * people whose day takes them in by its entrances are in it now.
   */
  buildingLabels(radius = 80): BuildingLabel[] {
    const bs = this.map.buildings;
    const sch = this.schedules;
    const p = this.player ?? this.viewer;
    if (!bs?.length || !sch || !p) return [];
    this.belongs ??= bs.map((b) => {
      const ent = new Set(b.entrances);
      const who: number[] = [];
      this.records.forEach((rec, r) => {
        if (rec.schedule?.blocks.some((bl) => ent.has(bl.activity.place))) who.push(r);
      });
      return { ent, who };
    });
    // Indoors, the walls and ceiling are in the way: no labels for the buildings outside.
    if (bs.some((b) => p.x > b.rect[0] && p.x < b.rect[2] && p.z > b.rect[1] && p.z < b.rect[3] && p.y < b.floors * BUILDING.floorHeight)) return [];
    const out: BuildingLabel[] = [];
    bs.forEach((b, k) => {
      const x = (b.rect[0] + b.rect[2]) / 2;
      const z = (b.rect[1] + b.rect[3]) / 2;
      if (Math.hypot(x - p.x, z - p.z) > radius) return;
      const { ent, who } = this.belongs![k]!;
      let inside = 0;
      for (const r of who) {
        const hp = sch.hiddenPlaceOf(r);
        if (hp && ent.has(hp.id)) inside++;
      }
      const use = b.ground && b.ground !== b.use ? `${b.ground} under ${b.use}` : b.use;
      const verb = b.use === 'flats' ? 'live here' : b.use === 'offices' ? 'work here today' : 'come here today';
      out.push({ id: b.id, name: b.name, use: `${use}, ${b.floors} floor${b.floors > 1 ? 's' : ''}${b.lift ? ', lift' : ''}`, line: who.length ? `${who.length} ${verb}: ${inside} in, ${who.length - inside} out` : '', x, y: b.floors * BUILDING.floorHeight + 0.8, z });
    });
    return out;
  }
  private belongs: Array<{ ent: Set<string>; who: number[] }> | null = null;

  /** What's happened near the player lately (within `radius` m, the last `seconds`), newest first. */
  feed(radius = 30, seconds = 90, n = 6): FeedRow[] {
    const p = this.player;
    const t = this.clock.time;
    const out: FeedRow[] = [];
    for (let k = this.feedRows.length - 1; k >= 0 && out.length < n; k--) {
      const f = this.feedRows[k]!;
      if (t - f.t > seconds) break;
      if (p && Number.isFinite(f.x) && (Math.abs(f.y - p.y) > 4 || Math.hypot(f.x - p.x, f.z - p.z) > radius)) continue;
      out.push(f);
    }
    return out;
  }

  /**
   * A horn from the traffic, as a stimulus people react to ('horn', tagged 'horn' and 'traffic';
   * see the 'horn' behaviour pack): at a person, it's at whoever is nearest where they stand.
   */
  private hearHorn(h: HornEvent): void {
    this.hornsHeard[h.cause]++;
    let target = -1;
    if (h.cause === 'person') {
      let best = 2.5;
      const p = this.player;
      if (p && Math.abs(p.y - h.y) < 2 && Math.hypot(p.x - h.tx, p.z - h.tz) < best) {
        best = Math.hypot(p.x - h.tx, p.z - h.tz);
        target = BEHAVIOUR_PLAYER;
      }
      const b = this.backend;
      b.forEachNear?.(h.tx, h.y, h.tz, best, (i) => {
        b.position(i, this.pos);
        const d = Math.hypot(this.pos[0]! - h.tx, this.pos[2]! - h.tz);
        if (d < best) {
          best = d;
          target = i; // scenario records are agents (agentOf)
        }
      });
    }
    this.emit({ kind: 'horn', x: h.x, y: h.y + 1, z: h.z, from: -1, target, loud: 1.4, seen: 0, tags: ['horn', 'traffic'] });
  }

  /** The player presses the button at the crossing with lights nearest them (within 3 m of its ends); false if none is that close. */
  pressButton(): boolean {
    const st = this.street;
    const p = this.player;
    if (!st || !p) return false;
    let best = 3;
    let k = -1;
    st.lights.forEach((c, j) => {
      const x0 = Math.min(c.rect[0], c.rect[2]);
      const x1 = Math.max(c.rect[0], c.rect[2]);
      const z0 = Math.min(c.rect[1], c.rect[3]);
      const z1 = Math.max(c.rect[1], c.rect[3]);
      const d = Math.hypot(Math.max(x0 - p.x, 0, p.x - x1), Math.max(z0 - p.z, 0, p.z - z1));
      if (d < best) {
        best = d;
        k = j;
      }
    });
    if (k < 0) return false;
    st.press(k);
    return true;
  }

  /** The lights' state for the renderer (see StreetLights.write), or null on maps without roads. */
  writeLights(): Float32Array | null {
    return this.street && this.street.bank.plans.length ? this.street.write() : null;
  }

  /** Sets off a stimulus people may react to (see src/social/behaviours.ts). */
  emit(s: Stimulus): void {
    this.behaviours.emit(s, this.clock.time);
  }

  /** Who would react to `s` now, and how, without anything happening. */
  previewStimulus(s: Stimulus): ReturnType<Behaviours['preview']> {
    return this.behaviours.preview(this.eventWorld, s);
  }

  /** What record r thinks of the player, -1..1. */
  opinionOf(r: number): number {
    return this.opinions.get(r) ?? 0;
  }

  /** Changes what record r thinks of the player (by `d`, kept within -1..1). */
  changeOpinion(r: number, d: number): void {
    this.opinions.set(r, Math.max(-1, Math.min(1, this.opinionOf(r) + d)));
  }

  /** Player action on a door. */
  doorAction(id: string, action: 'toggle' | 'lock' | 'unlock'): void {
    if (action === 'toggle') this.objects.toggleDoor(id, this.backend);
    else this.objects.setDoor(id, action === 'lock' ? 'locked' : 'closed', this.backend);
  }

  /** Player action on a light switch. People in that place look round at the player. */
  lightAction(id: string, on: boolean): void {
    this.objects.setLight(id, on, this.clock.time);
    const sw = this.objects.switches.find((s) => s.id === id);
    const p = this.player;
    if (!sw || !p || !this.schedules) return;
    for (let r = 0; r < this.records.length; r++) {
      const a = this.agentOf(r);
      if (a >= 0 && this.schedules.settledIn(r) === sw.place) this.backend.lookAt?.(a, p.x, p.z, 2.5);
    }
  }

  /** NPCs with a body in the world. */
  get bodyCount(): number {
    return this.backend.activeCount;
  }

  private makeBackend(kind: CrowdKind, capacity: number): CrowdBackend {
    return kind === 'detour'
      ? new DetourCrowdBackend(this.nav.navMesh, Math.max(16, capacity))
      : new CrowdLine(this.navData, this.pathSource, Math.max(16, capacity));
  }

  /**
   * Grows or shrinks the population without rebuilding the map. With `gradual`, growth is
   * spread over several ticks (SPAWN_PER_TICK at a time) instead of one long tick.
   */
  setPopulation(target: number, gradual = false): void {
    if (this.scenario) return; // the scenario's records are the population
    const b = this.backend;
    target = Math.max(0, Math.min(MAX_NPCS, b.maxCount, Math.floor(target)));
    this.target = target;
    if (target < b.count) {
      b.removeLast(b.count - target);
      return;
    }
    b.reserve?.(target);
    if (gradual) return; // step() adds the rest in batches
    this.spawn(target, true);
  }

  private spawn(target: number, avoidExisting: boolean): void {
    const b = this.backend;
    if (target > this.linger.length) {
      const size = Math.max(target, this.linger.length * 2);
      const linger = new Float64Array(size);
      linger.set(this.linger);
      this.linger = linger;
      const speeds = new Float64Array(size);
      speeds.set(this.speeds);
      this.speeds = speeds;
    }
    const rng = this.spawnRng;
    // Spread new NPCs over the whole walkable area, avoiding stacking them on each other.
    const taken = new Set<number>();
    if (avoidExisting) {
      for (let i = 0; i < b.count; i++) {
        b.position(i, this.pos);
        taken.add(cellKey(this.pos[0]!, this.pos[1]!, this.pos[2]!));
      }
    }
    while (b.count < target) {
      let p = sampleNavPoint(this.navData, rng.next(), rng.next(), rng.next());
      for (let attempt = 0; attempt < 6 && taken.has(cellKey(p.x, p.y, p.z)); attempt++) {
        p = sampleNavPoint(this.navData, rng.next(), rng.next(), rng.next());
      }
      taken.add(cellKey(p.x, p.y, p.z));
      this.linger[b.count] = rng.range(0, 3);
      this.speeds[b.count] = Math.max(0.8, Math.min(2.0, rng.normal(WALK_MEAN, WALK_SD)));
      b.add(p, this.speeds[b.count]!);
      b.setAssertive?.(b.count - 1, assertiveness(personalityOf({ id: b.count - 1 })));
    }
  }

  /** Switches steering backend, keeping every NPC where it is. */
  setCrowd(kind: CrowdKind): void {
    if (kind === this.backend.kind) return;
    if (this.scenario) {
      // Rebuild bodies from the records on the new backend.
      this.backend.dispose();
      this.backend = this.makeBackend(kind, this.records.length);
      this.objects.attach(this.backend);
      this.spawnRecords();
      if (this.encounters) this.backend.setGlances?.(false);
      this.pace?.reset();
      return;
    }
    const old = this.backend;
    const next = this.makeBackend(kind, old.count);
    if (old.count > next.maxCount) old.removeLast(old.count - next.maxCount);
    for (let i = 0; i < old.count; i++) {
      old.position(i, this.pos);
      next.add({ x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! }, this.speeds[i]!);
      next.setGroup?.(i, this.records[i]?.group ?? -1);
      this.linger[i] = this.rng.range(0, 2);
    }
    old.dispose();
    this.backend = next;
    this.objects.attach(next);
  }

  private pickGoal(i: number): Vec3 {
    const rng = this.rng;
    const long = rng.next() < LONG_TRIP_SHARE;
    if (long) {
      const points = this.map.points;
      if (points.length && rng.next() < 0.5) return this.jitter(rng.pick(points).position);
      return sampleNavPoint(this.navData, rng.next(), rng.next(), rng.next());
    }
    this.backend.position(i, this.pos);
    const x = this.pos[0]!;
    const z = this.pos[2]!;
    // Half the local trips go to a named place nearby, half to anywhere nearby.
    if (rng.next() < 0.5) {
      const r2 = LOCAL_RADIUS * LOCAL_RADIUS;
      const nearby = this.map.points.filter((p) => (p.position.x - x) ** 2 + (p.position.z - z) ** 2 < r2);
      if (nearby.length) return this.jitter(rng.pick(nearby).position);
    }
    return (
      sampleNavPointNear(this.navData, x, z, LOCAL_RADIUS, () => rng.next()) ??
      sampleNavPoint(this.navData, rng.next(), rng.next(), rng.next())
    );
  }

  private jitter(p: Vec3): Vec3 {
    const rng = this.rng;
    return { x: p.x + rng.range(-3, 3), y: p.y, z: p.z + rng.range(-3, 3) };
  }

  step(dt: number): void {
    const b = this.backend;
    this.clock.advance(dt);
    this.timed.advance(this.clock.time);
    // The player's velocity, from positions as they arrive (about 10 a second).
    const pl = this.player;
    if (!pl) this.playerPrev = null;
    else if (!this.playerPrev) this.playerPrev = { p: pl, t: this.clock.time };
    else if (this.playerPrev.p !== pl) {
      const span = this.clock.time - this.playerPrev.t;
      if (span > 0.05) {
        this.playerVel = { x: (pl.x - this.playerPrev.p.x) / span, z: (pl.z - this.playerPrev.p.z) / span };
        this.playerPrev = { p: pl, t: this.clock.time };
      }
    } else if (this.clock.time - this.playerPrev.t > 0.5) this.playerVel = { x: 0, z: 0 };
    // Heard something: turn to look once the reaction time is up.
    if (this.heard.length) {
      const now = this.clock.time;
      this.heard = this.heard.filter((h) => {
        if (h.at > now) return true;
        if (h.agent < b.count) b.lookAt?.(h.agent, h.x, h.z, 2.5);
        return false;
      });
    }
    this.objects.step(this.clock.time, dt, b, this.schedules, this.records, this.agentOf, this.player);
    if (this.routeChoice.enabled) {
      // A staircase with someone standing in its way and a queue behind them: seen as blocked.
      if (this.tick % 30 === 0) {
        const rc = this.routeChoice;
        for (let k = 0; k < rc.coreCount; k++) {
          const c = rc.centreOf(k);
          rc.setObstructed(k, this.reactions.backupNear(c.x, (c.y0 + c.y1) / 2, c.z, 14, (c.y1 - c.y0) / 2 + 1));
        }
      }
      // People queueing for a stair core may switch to another: new route, same destination.
      this.routeChoice.update(this.clock.time, (a, o) => b.position(a, o), (a) => a < b.count && (b.isActive?.(a) ?? true), this.switched);
      for (const a of this.switched) b.setGoal(a, this.routeChoice.destinationOf(a));
    }
    if (this.schedules) {
      // Population LOD needs a backend that can take bodies out of the world.
      if (this.lod && this.lodHost && b.setActive) this.lod.update(dt, this.showing ? null : this.viewer, this.lodHost);
      this.scheduleStats = this.schedules.step(this.clock.time, b, this.agentOf);
      if (this.events.length) this.events = this.events.filter((e) => e.ev.step(e.host));
      this.director.step(this.eventWorld);
      this.moments?.step(this.eventWorld, this.director);
      this.noteEnded();
      this.emitFilming();
      this.behaviours.step(this.eventWorld);
      if (this.agitation) {
        this.updatePlayerSignals();
        this.agitation.step(this.eventWorld);
      }
      this.pace?.step(this.eventWorld);
      this.encounters?.step(this.eventWorld);
      this.checkShowing();
      for (const r of this.onTheWay) {
        const a = this.agentOf(r);
        if (a < 0 || !this.schedules.isHeld(r) || b.isPinned(a)) this.onTheWay.delete(r);
      }
      this.rumours.step(this.eventWorld);
      this.reactions.step(this.reactionHost);
      const st = this.street;
      if (st) {
        // The lights (stages on demand), then the people at them: who presses, who goes on red.
        const p = this.player;
        const k = p && b.crossingAt ? b.crossingAt(p.x, p.z) : -1;
        this.playerAgainst = k >= 0 && st.figure[k] === FIGURE_WAIT ? k : -1;
        st.step(dt, this.clock.time, b.kerbHold && b.crossingOnRed && b.setCrossOnRed && b.takeRedSteps && b.crossingAt ? (b as Parameters<StreetLights['step']>[2]) : null, p ? { x: p.x, z: p.z, against: this.playerAgainst } : undefined);
        if (st.lights.length) b.setWalk?.(st.walk);
      }
      const tr = this.traffic;
      if (tr) {
        // Drivers watch the people around; people keep clear of the cars.
        tr.step(dt, this.clock.time, this.walkers);
        if (this.moverBuf.length < tr.count * MOVER_STRIDE) this.moverBuf = new Float32Array((tr.count + 32) * MOVER_STRIDE * 2);
        b.setMovers?.(this.moverBuf, tr.writeMovers(this.moverBuf));
        for (const h of tr.horns) this.hearHorn(h);
      }
      this.lastStats = b.step(dt, this.tick, this.player);
      this.pushLines();
      this.tick++;
      return;
    }
    const goal = Math.min(this.target, b.maxCount);
    if (b.count < goal) this.spawn(Math.min(goal, b.count + SPAWN_PER_TICK), false);
    const n = b.count;
    // Behaviour: idle NPCs linger, then pick somewhere to go. Checked every 5th tick per NPC.
    for (let i = this.tick % 5; i < n; i += 5) {
      if (!b.isIdle(i)) continue;
      this.linger[i] = this.linger[i]! - dt * 5;
      if (this.linger[i]! <= 0) {
        b.setGoal(i, this.pickGoal(i));
        const stop = this.rng.next() < LONG_STOP_SHARE ? LONG_STOP : LINGER;
        this.linger[i] = this.rng.range(stop[0], stop[1]);
      }
    }
    this.reactions.step(this.reactionHost);
    this.lastStats = b.step(dt, this.tick, this.player);
    this.tick++;
  }

  /**
   * Now and then someone who starts pushing through a jam says so ("Excuse me!"): about one in
   * four, each at most once every 20 s, and no more than one every 2 s in all.
   */
  private pushLines(): void {
    const starts = this.backend.takePushStarts?.();
    if (!starts?.length) return;
    const t = this.clock.time;
    if (t - this.lastPushLine < 2) return;
    for (const a of starts) {
      if (this.speechRng.next() > 0.25 || t - (this.pushSaid.get(a) ?? -Infinity) < 20) continue;
      this.pushSaid.set(a, t);
      this.lastPushLine = t;
      this.say(a, 'pushThrough');
      return;
    }
  }
  private lastPushLine = -Infinity;
  private readonly pushSaid = new Map<number, number>();

  /** Packs agent state per agent (see AGENT_STRIDE), reusing returned buffers when possible. */
  writeSnapshot(): Float32Array {
    const size = this.backend.activeCount * AGENT_STRIDE;
    let buf: Float32Array | undefined;
    while (this.pool.length && !buf) {
      const b = this.pool.pop()!;
      if (b.length === size) buf = b;
    }
    buf ??= new Float32Array(size);
    if (this.rows.length < this.backend.count) this.rows = new Int32Array(this.backend.count);
    const n = this.backend.write(buf, this.rows);
    this.snapshotRows = n;
    // Record ids: scenario records keep their own ids; ambient NPC i is record i.
    const rows = this.rows;
    if (this.records.length) for (let k = 0; k < n; k++) buf[k * AGENT_STRIDE + F_RECORD] = this.records[rows[k]!]!.id;
    else for (let k = 0; k < n; k++) buf[k * AGENT_STRIDE + F_RECORD] = rows[k]!;
    const gk = this.gestureKind;
    const gu = this.gestureUntil;
    const t = this.clock.time;
    for (let k = 0; k < n; k++) {
      const a = rows[k]!;
      buf[k * AGENT_STRIDE + F_GESTURE] = a < gk.length && gu[a]! > t ? gk[a]! : 0;
    }
    return buf;
  }

  private snapshotRows = 0;

  /**
   * How each row of the last snapshot is walking right now (src/social/gait.ts packGaitState):
   * how angry, scared and excited they are, what's in their hands, whether they're hurrying.
   */
  writeGait(): Uint16Array {
    const n = this.snapshotRows;
    const out = new Uint16Array(n);
    const rows = this.rows;
    const bh = this.behaviours;
    const ag = this.agitation;
    const pace = this.pace;
    const nr = this.records.length;
    // What's in each record's hands (records carry the same thing all day): worked out once.
    let hands = this.handsOf;
    if (!hands || hands.length !== nr) {
      hands = this.handsOf = new Uint8Array(nr);
      for (let r = 0; r < nr; r++) hands[r] = CARRY[this.signalsOf(r).carry]?.hands ?? 0;
    }
    for (let k = 0; k < n; k++) {
      const r = rows[k]!;
      if (r >= nr) {
        // Ambient people: only a mood (from a stimulus) can show.
        if (bh.hasMood(r)) {
          const m = bh.moodOf(r);
          out[k] = packGaitState(m.anger, m.fear, m.excitement, 0, 0);
        }
        continue;
      }
      let anger = ag ? ag.levelOf(r) : 0;
      let fear = 0;
      let excitement = 0;
      if (bh.hasMood(r)) {
        const m = bh.moodOf(r);
        if (m.anger > anger) anger = m.anger;
        fear = m.fear;
        excitement = m.excitement;
      }
      const hurry = pace !== null && pace !== undefined && pace.isHurrying(r) ? 1 : 0;
      const h = hands[r]!;
      out[k] = anger === 0 && fear === 0 && excitement === 0 && hurry === 0 ? h << 10 : packGaitState(anger, fear, excitement, h, hurry);
    }
    return out;
  }
  private handsOf: Uint8Array | null = null;

  /** Takes back a snapshot buffer the renderer has finished with. */
  recycle(buf: Float32Array): void {
    if (this.pool.length < 4 && buf.length === this.backend.activeCount * AGENT_STRIDE) this.pool.push(buf);
  }

  /** Fingerprint of the current state (people and vehicles), for determinism tests. */
  stateHash(): number {
    const snap = this.writeSnapshot();
    let text = `${this.tick}`;
    for (let i = 0; i < snap.length; i++) if (!Number.isNaN(snap[i]!)) text += `,${Math.round(snap[i]! * 1e4)}`;
    const cars = this.writeVehicles();
    if (cars) for (let i = 0; i < cars.length; i++) text += `,${Math.round(cars[i]! * 1e3)}`;
    return hashString(text);
  }

  dispose(): void {
    this.backend.dispose();
    this.nav.query.destroy();
    this.nav.navMesh.destroy();
  }
}

/** Seconds of traffic run on a jump (and at the start), so the roads are as they'd be. */
const TRAFFIC_WARM = 180;

/** A map's carriageways and junctions, as x0, z0, x1, z1, y each (CrowdBackend.setRoads). */
function carriageways(map: MapDef): Float32Array {
  const rect = ([x0, z0, x1, z1]: readonly number[], y = 0) => [Math.min(x0!, x1!), Math.min(z0!, z1!), Math.max(x0!, x1!), Math.max(z0!, z1!), y];
  return Float32Array.from([...(map.roads ?? []).map((r) => rect(r.rect, r.y)), ...(map.junctions ?? []).map((j) => rect(j.rect, j.y))].flat());
}

function cellKey(x: number, y: number, z: number): number {
  return Math.floor(x / 0.7) * 92821 + Math.floor(z / 0.7) * 68917 + Math.floor(y / 2) * 7;
}

/**
 * How readily someone pushes through a jam, 0..1: the bold and impatient sooner, the polite and
 * patient later (see CrowdLine.setAssertive).
 */
function assertiveness(p: Personality): number {
  return 0.5 * p.boldness + 0.3 * (1 - p.patience) + 0.2 * (1 - p.politeness);
}

/** A key for an unordered pair of records. */
function pairKey(a: number, b: number): number {
  return a < b ? a * 1_000_003 + b : b * 1_000_003 + a;
}

/** A spot to watch an event from: feet position and view. */
export interface ShowSpot {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

/** A label over someone near the player (see Simulation.labels). */
export interface PersonLabel {
  /** Record id. */
  record: number;
  name: string;
  role: string;
  /** What they're doing ('on the way: to work', 'close up', 'on a call'). */
  doing: string;
  /** How they feel, and about whom ('annoyed with you (you stood too close)'), or ''. */
  state: string;
  /** 0 calm, 1 annoyed, 2 angry, 3 scared. */
  tone: number;
}

/** A label over a building (see Simulation.buildingLabels). */
export interface BuildingLabel {
  id: string;
  name: string;
  /** What it's for, and its size ('shops under flats, 5 floors, lift'). */
  use: string;
  /** Who's in ('84 live here: 61 in, 23 out'), or ''. */
  line: string;
  /** Where the label goes: over the roof, at the middle. */
  x: number;
  y: number;
  z: number;
}

/** Something that happened near the player, for the feed (see Simulation.feed). */
export interface FeedRow {
  /** Clock time. */
  t: number;
  text: string;
  /** Whose record it's about (its id), or -1. */
  record: number;
  x: number;
  y: number;
  z: number;
}

/** One of the day's events, for the panel (see Simulation.timeline). */
export interface TimelineRow {
  id: number;
  /** When it started (clock time). */
  t: number;
  label: string;
  /** The place's name, or '' if unknown. */
  where: string;
  /** 'under way', or how it ended. */
  status: string;
  certainty: string;
  nearMisses: number;
  /** Has a place to go to. */
  canGo: boolean;
  /** How it went, one stage a line ("14 s first shove"). */
  stages: string;
}
