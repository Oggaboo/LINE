/**
 * Scenarios populate a map: they create the NPC records (identity, appearance, schedule) and
 * say what time the clock starts at. A map names its scenario in `MapDef.scenario`; maps
 * without one get an ambient population of wanderers instead.
 */
import type { BehaviourDef } from '../social/behaviours';
import type { AgitationParams, LadderOption } from '../social/agitation';
import type { EncounterParams } from '../social/encounters';
import type { PaceParams } from '../social/pace';
import type { FlightDef } from '../time/flights';
import type { TimedDef } from '../time/timeline';
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { DirectorParams, EventType } from '../events/director';
import type { MomentDef, MomentParams, PacerParams } from '../events/small-moments';
import type { LineKind } from '../social/speech';
import type { MapDef } from '../world/map';
import type { NpcRecord } from './records';
import type { LaneGraph } from '../traffic/lanes';
import type { TrafficFlow } from '../traffic/traffic';

/** A named time worth jumping to (shown in the clock controls), optionally starting an event. */
export interface Moment {
  label: string;
  time: number;
  /** An event (a director event type, or ScenarioInstance.events) to start on jumping here. */
  event?: string;
  /** How sure it is to happen, if not as its type says (see Certainty in src/events/director.ts). */
  certainty?: 'fixed' | 'preventable' | 'forced';
}

/**
 * What an event can do: read the clock and where people are, and take records out of their
 * schedules (hold) and give them back (release). Everything else (how others react) is the
 * engine's: an event only sets up a situation.
 */
export interface EventHost {
  /** World clock (s since midnight). */
  readonly time: number;
  readonly records: readonly NpcRecord[];
  /** Record r's body (agent index), or -1. */
  agentOf(r: number): number;
  /** Where record r is (its body, or where its schedule has it). */
  positionOf(r: number, out: Float64Array): void;
  hold(r: number, spot: Vec3, yaw: number): boolean;
  release(r: number): void;
  isHeld(r: number): boolean;
  /** The event's own random stream. */
  readonly rng: Rng;
}

/** A situation a scenario can set up (see Moment.event): started once, stepped every tick. */
export interface ScenarioEvent {
  /** Where it happens, if it has one place: kept populated while it runs, and shown to the viewer when asked for. */
  readonly scene?: { x: number; y: number; z: number };
  /** What to call it in the engine panel. */
  readonly label?: string;
  start(host: EventHost): void;
  /** Returns false once the event is over. */
  step(host: EventHost): boolean;
}

/** A labelled period of the day (shown in the clock readout). */
export interface Period {
  label: string;
  start: number;
  end: number;
}

export interface ScenarioInstance {
  name: string;
  records: NpcRecord[];
  /** Clock time when the map loads. */
  start: number;
  moments: Moment[];
  periods: Period[];
  /** Events by id (see Moment.event): each call makes a fresh one. */
  events?: Record<string, () => ScenarioEvent>;
  /**
   * Event types for the director (see docs/engine/events.md): cast and started on request (a
   * moment's `event`, `Simulation.startEvent`) or by the director on its own.
   */
  eventTypes?: EventType<any>[];
  /** Director settings (whether it starts events on its own, how many at once). */
  director?: Partial<DirectorParams>;
  /** Who someone messages (record indices); without it, their friend group. */
  contacts?: (r: number) => readonly number[];
  /** Relationships set at the start, [a, b, value] by record index (see EventWorld.relation). */
  relations?: Array<[number, number, number]>;
  /**
   * How people react to stimuli (see src/social/behaviours.ts): ready-made packs by name, and
   * rules of the scenario's own.
   */
  behaviourPacks?: string[];
  behaviours?: BehaviourDef[];
  /** Words for line kinds, replacing the engine's (see src/social/speech.ts). */
  lines?: Partial<Record<LineKind, readonly string[]>>;
  /** Things that happen at a time of day (see src/time/timeline.ts). */
  timed?: TimedDef[];
  /** Aircraft crossing the sky (see src/time/flights.ts): seen, heard, and on the page's timeline. */
  flights?: FlightDef[];
  /** Walking pace and phones (see src/social/pace.ts): changes to the defaults, or false for none. */
  pace?: Partial<PaceParams> | false;
  /**
   * Small moments near the player (src/events/small-moments.ts): true for the engine's catalogue,
   * or a catalogue and settings of the scenario's own. Absent or false: none.
   */
  smallMoments?: boolean | { moments?: MomentDef[]; params?: Partial<MomentParams>; pacer?: Partial<PacerParams> };
  /** Glances, greetings, chats and the rest (see src/social/encounters.ts): changes, or false for none. */
  encounters?: Partial<EncounterParams> | false;
  /**
   * Annoyance and how it escalates (see src/social/agitation.ts): changes to the defaults, a
   * ladder of the scenario's own, or false for none.
   */
  agitation?: (Partial<AgitationParams> & { ladder?: LadderOption[] }) | false;
  /**
   * Traffic on the map's roads (see docs/engine/traffic.md): the flows coming in at its sources,
   * given its lane graph. Without it, nothing drives.
   */
  traffic?: (graph: LaneGraph) => TrafficFlow[];
}

export interface Scenario {
  id: string;
  create(map: MapDef, rng: Rng): ScenarioInstance;
}
