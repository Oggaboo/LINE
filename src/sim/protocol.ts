/**
 * Messages between the main thread and the simulation (worker or same-thread fallback).
 * Large data travels as typed arrays so it can be transferred instead of copied.
 */
import type { FlightDef } from '../time/flights';
import type { CrowdKind } from '../crowd/types';
import type { Moment, Period } from '../population/scenario';
import type { ScheduleStats } from '../population/schedule';
import type { SpeechBubble } from '../social/speech';
import type { BuildingLabel, FeedRow, PersonLabel } from './simulation';

/**
 * Floats per agent in a snapshot:
 *   0-2 x, y, z     3-4 vx, vz     5 bump (0..1)     6 look yaw (NaN: none)
 *   7 pose (0 standing .. 1 seated)     8 facing yaw (NaN: face direction of travel)
 *   9 record id (stable identity; appearance is looked up by it)
 *   10 gesture (see GESTURES; 0 none)
 */
export const AGENT_STRIDE = 11;
export const F_BUMP = 5;
export const F_LOOK = 6;
export const F_POSE = 7;
export const F_FACING = 8;
export const F_RECORD = 9;
export const F_GESTURE = 10;

/**
 * Gestures an NPC can make with its arms (the snapshot carries the index): gesticulating while
 * arguing, pointing, a phone held up, a shrug (palms up), a hand raised.
 */
export { GESTURES, type Gesture } from './gestures';

/** Simulation rate. The renderer interpolates between ticks. */
export const SIM_HZ = 30;
export const SIM_DT = 1 / SIM_HZ;

export type ToSim =
  | { type: 'init'; mapId: string; seed: number; npcs: number; crowd: CrowdKind }
  | { type: 'population'; npcs: number }
  | { type: 'crowd'; kind: CrowdKind }
  /** Player feet position and camera (yaw, pitch, vertical fov in radians, aspect), ~10 Hz. */
  | { type: 'player'; x: number; y: number; z: number; yaw: number; pitch: number; fovY: number; aspect: number }
  /** Player action on a door, or a light switch. */
  | { type: 'door'; id: string; action: 'toggle' | 'lock' | 'unlock' }
  | { type: 'light'; id: string; on: boolean }
  /** The player shouts: people who hear it turn to look. */
  | { type: 'shout' }
  /** The player presses the button at the crossing with lights they're next to (Simulation.pressButton). */
  | { type: 'press' }
  /** The player did E (`use`) or G (`alt`) on an NPC (record id): see Simulation.playerAct. */
  | { type: 'act'; record: number; key?: 'use' | 'alt' }
  /** The player put their phone up to film, or down. */
  | { type: 'film'; on: boolean }
  /** What the player carries and wears, whether it's raised, how dirty they are (src/social/signals.ts). */
  | { type: 'signals'; carry?: string; wear?: string; raised?: boolean; dirty?: number }
  /** Labels over people and buildings near the player: on (sent with snapshots) or off. */
  | { type: 'labels'; on: boolean }
  /** Take the player to where an event (log id) is or was happening. */
  | { type: 'goto'; event: number }
  /**
   * Behaviour rules (src/social/behaviours.ts): JSON text of one rule or a list, 'pack:<name>'
   * for a ready-made pack, or 'remove:<id>'. Answered with a 'behaviours' message.
   */
  | { type: 'behave'; rules: string }
  /**
   * Set off a stimulus (a STIMULUS_PRESETS name) at a point; with `dry`, only find out who would
   * react and how (answered with a 'preview' message), nothing happening.
   */
  | { type: 'emit'; preset: string; x: number; y: number; z: number; dry?: boolean }
  /** Watch what an NPC (by record id) is thinking, for the engine panel; null stops. */
  | { type: 'inspect'; record: number | null }
  /** Ask for (or stop) the population overlay data. */
  | { type: 'debug'; population: boolean }
  | { type: 'pause'; paused: boolean }
  /** Clock speed multiplier (1 = real time; 0 pauses). The tick stays fixed; more ticks run per second. */
  | { type: 'speed'; factor: number }
  /** Set the world clock (seconds since midnight) and settle every scheduled NPC. */
  | { type: 'jump'; time: number; event?: string; certainty?: 'fixed' | 'preventable' | 'forced' }
  /** A snapshot buffer the renderer is done with, handed back to avoid garbage. */
  | { type: 'recycle'; buf: Float32Array };

export interface NavDebug {
  positions: Float32Array;
  indices: Uint32Array;
}

export interface SimStats {
  tick: number;
  /** Duration of each tick since the previous snapshot, in ms. */
  stepMs: number[];
  /** Mean and worst step time over the last second, in ms. */
  stepMsAvg: number;
  stepMsMax: number;
  /** Simulated seconds since init. */
  simTime: number;
  /** The simulation thread's own clock, in seconds. Δsim / Δreal shows whether it keeps up. */
  realTime: number;
  crowd: CrowdKind;
  paths: number;
  queued: number;
  steered: number;
  bumps: number;
  /** World clock, seconds since midnight. */
  clock: number;
  speed: number;
  /** Schedule progress, for maps with a scenario. */
  schedule: ScheduleStats | null;
  /** Population LOD (scenario maps): bodies in the world, records, totals added and removed. */
  bodies: number;
  records: number;
  spawned: number;
  despawned: number;
  /** The chunk the player is in (name), or '' when unknown. */
  playerChunk: string;
  /** The director's latest event, in words (see Simulation.eventSummary), or ''. */
  event: string;
}

/** A mark on the page's timeline: a moment to jump to, or a timed event (a plane overhead). */
export interface TimeMarker {
  at: number;
  label: string;
  kind: 'moment' | 'timed';
}

/** What the main thread needs to know about a map's scenario. */
export interface ScenarioInfo {
  name: string;
  moments: Moment[];
  /** The span of the day the page's timeline shows (s since midnight). */
  day: [number, number];
  /** Moments and timed events, for the timeline. */
  markers: TimeMarker[];
  /** Flights (src/time/flights.ts): the renderer draws them from the clock. */
  flights: FlightDef[];
  periods: Period[];
  records: number;
}

export type FromSim =
  | { type: 'alive' }
  | {
      type: 'ready';
      mapId: string;
      seed: number;
      nav: NavDebug;
      navBuildMs: number;
      navInputTriangles: number;
      walkableArea: number;
      agentCount: number;
      unreachablePairs: number;
      scenario: ScenarioInfo | null;
      /** Packed appearance per record id (APPEARANCE_FLOATS each), or null: derive from the id. */
      roster: Float32Array | null;
    }
  | {
      type: 'snapshot';
      tick: number;
      agents: Float32Array;
      stats: SimStats;
      /** Vehicles (VEHICLE_STRIDE floats each, see src/traffic/traffic.ts), on maps with traffic. */
      vehicles?: Float32Array;
      /** The street's lights (StreetLights.write in src/traffic/street.ts), on maps with roads. */
      lights?: Float32Array;
      /** How each row of `agents` is walking right now (src/social/gait.ts packGaitState). */
      gait?: Uint16Array;
      /** Doors (state code 0 open / 1 closed / 2 locked, openness) and lights (on), in map order. */
      world?: { doors: Float32Array; lights: Uint8Array };
      /** Lines said since the last snapshot (speech bubbles). */
      speech?: SpeechBubble[];
      /** What the inspected NPC is thinking (see the 'inspect' message). */
      inspect?: { record: number; text: string; act?: { use: string; alt: string }; who?: string };
      /** The day's events, newest first, when they've changed (see Simulation.timeline). */
      timeline?: Array<{ id: number; t: number; label: string; where: string; status: string; certainty: string; nearMisses: number; canGo: boolean; stages: string }>;
      /** People near the player E would do something about an event to (record id, what), when it changes. */
      actionable?: Array<{ record: number; act: string; alt?: string }>;
      /** Someone shoved the player: add this velocity (m/s, x and z), which dies away. */
      push?: { x: number; z: number };
      /** Move the player here to watch an event that was asked for (feet position, yaw, pitch). */
      show?: { x: number; y: number; z: number; yaw: number; pitch: number };
      /** Labels over the people near the player (a few times a second, while labels are on). */
      labels?: PersonLabel[];
      /** Labels over the buildings near the player (every couple of seconds, while labels are on). */
      buildings?: BuildingLabel[];
      /** What's happened near the player lately, newest first, when it changes. */
      feed?: FeedRow[];
    }
  /** The behaviour rules in use, and what came of the last 'behave' message. */
  | { type: 'behaviours'; rules: string[]; added: string[]; errors: string[] }
  /** Who would react to a stimulus ('emit' with dry): how many perceive it, by rule, a few examples. */
  | { type: 'preview'; preset: string; perceived: number; byRule: Record<string, number>; examples: string[] }
  /** Population overlay: x, y, z, tier per record (tier 0 full body, 1 reduced, 2 no body). */
  | { type: 'population'; data: Float32Array }
  | { type: 'error'; message: string };
