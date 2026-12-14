/**
 * The natives: what an event script can do in the world. The simulation implements this
 * (src/sim/natives.ts); scripts and casting use nothing else, so events stay independent of
 * how the world is run, and replay exactly from a seed.
 *
 * People are named by **record** index (the same person whether or not they have a body).
 */
import type { Vec3 } from '../core/math';
import type { NpcRecord, Personality } from '../population/records';
import type { Stimulus } from '../social/behaviours';
import type { Gesture } from '../sim/protocol';
import type { LineKind } from '../social/speech';
import type { PlaceDef } from '../world/map';
import type { Rumours } from '../social/rumours';
import type { SettingNorms } from '../social/settings';

/** How a sound reaches a listener. */
export type Heard = 'clear' | 'muffled' | 'no';

/** Something a person remembers (see remember). */
export interface Memory {
  t: number;
  fact: string;
  /** Who else it was about (record), or -1. */
  other: number;
}

export interface EventWorld {
  /** World clock (s since midnight). */
  readonly time: number;
  readonly records: readonly NpcRecord[];
  /** Where the viewer (the player) is, or null. */
  readonly viewer: Vec3 | null;

  // Who and where.
  hasBody(r: number): boolean;
  /** No walls between two floor points (the second on the first's storey). */
  lineOfSight?(ax: number, ay: number, az: number, bx: number, bz: number): boolean;
  /** Sets off a stimulus people may react to (see src/social/behaviours.ts). */
  emit?(s: Stimulus): void;
  /** The player has their phone up, filming. */
  playerFilming?(): boolean;
  /** Changes what r thinks of the player (by d, kept within -1..1): see Simulation.opinionOf. */
  changeOpinion?(r: number, d: number): void;
  /** Shoves the player along (dx, dz) about `distance` metres (someone they got in the way of). */
  pushPlayer?(dx: number, dz: number, distance: number): void;
  /** Gives r a body now if they have none (for something that must happen); true if they have one. */
  embody?(r: number): boolean;
  positionOf(r: number, out: Float64Array): void;
  /** The place r's schedule has them in now (their current block), or null. */
  placeOf(r: number): string | null;
  /** At their slot in that place (seated, or standing at a post). */
  atSlot(r: number): boolean;
  /** Sitting down (at a slot). */
  isSeated(r: number): boolean;
  personality(r: number): Personality;
  /** Authority (0..1), see NpcRecord.authority. */
  authority(r: number): number;
  /** Age in years, if the record gives one. */
  ageOf?(r: number): number | undefined;
  place(id: string): PlaceDef | undefined;
  placeAt(x: number, y: number, z: number): PlaceDef | null;
  /** Under the open sky there (its setting's `outdoors`, src/social/settings.ts). */
  outdoors(x: number, y: number, z: number): boolean;
  /** Records with bodies within `radius` of a point on its storey. */
  forEachNear(x: number, y: number, z: number, radius: number, fn: (r: number) => void): void;
  /** A walkable spot within `radius` of a point (written to `out`), or false. */
  walkableNear(x: number, y: number, z: number, radius: number, out: Float64Array): boolean;
  distance(a: number, b: number): number;

  // Moving people. A person moved by an event is out of their schedule until released.
  /** Walk to `spot` and stand there facing `yaw` (yaw 0 looks along -z). */
  goTo(r: number, spot: Vec3, yaw: number): boolean;
  /** Walk up to `target` and stand `distance` from them, facing them. */
  approach(r: number, target: number, distance: number): boolean;
  /** Back to their schedule (to their seat, say). */
  release(r: number): void;
  isHeld(r: number): boolean;
  /** Held and standing on their spot. */
  arrived(r: number): boolean;
  /** Turn to face a point: the whole body when standing still, upper body and head when seated. */
  face(r: number, x: number, z: number, seconds?: number): void;
  /**
   * Glance at a point for a while (the head; seated, the upper body too). `atPerson`: it's a
   * person they're looking at (someone who annoyed them), not something for others to look at too.
   */
  lookAt(r: number, x: number, z: number, seconds: number, atPerson?: boolean): void;
  /** A seated person stands up where they are, or sits back down. */
  standUp(r: number): void;
  sitDown(r: number): void;
  /** Walking slowly for a moment (craning to see, say). */
  slow(r: number, seconds: number): void;
  /** Walk (or run) at `factor` times their own pace for a while (running to see something). */
  hurry(r: number, factor: number, seconds: number): void;
  /**
   * Pushed: knocked `distance` metres in direction (dx, dz) (unit), staggering and flinching. Someone
   * held stays held, on the spot they were knocked to.
   */
  stagger(r: number, dx: number, dz: number, distance: number): void;

  // Saying and doing.
  /** Says a line of `kind` (words from the scenario's lines, or `words`) to `to` (a record) or nobody in particular. */
  say(r: number, kind: LineKind, to?: number, words?: string): void;
  gesture(r: number, kind: Gesture, seconds?: number): void;

  // Perception.
  /** Whether a sound of loudness `loud` (a shout is 1) made by `from` reaches `to`, and how. */
  hears(from: number, to: number, loud: number): Heard;
  /** Whether a sound at a point reaches `to`. */
  hearsAt(x: number, y: number, z: number, to: number, loud: number): Heard;
  /** A clear line of sight (no wall) from r to a point within `range`. */
  sees(r: number, x: number, y: number, z: number, range?: number): boolean;

  // Relationships and consequences.
  /** How two people get on, -1 (enemies) .. 1 (close friends): 0 strangers, 0.5 friends in a group, unless set. */
  relation(a: number, b: number): number;
  setRelation(a: number, b: number, v: number): void;
  /** Who r would message (their friends; the scenario may say more, see ScenarioInstance.contacts). */
  contacts(r: number): readonly number[];
  /** What's going round (see src/social/rumours.ts). */
  readonly rumours: Rumours;
  remember(r: number, fact: string, other?: number): void;
  memoryOf(r: number): readonly Memory[];

  // In the street (src/social/pace.ts, src/social/encounters.ts). Optional: a world without them
  // has no pace changes or encounters.
  /** r's velocity into `out` (x, y, z); false if r has no body. */
  velocityOf?(r: number, out: Float64Array): boolean;
  /** Sets r's walking pace, as a factor on its own speed (NpcRecord.speed). */
  setPace?(r: number, factor: number): void;
  /**
   * When r, on its way somewhere on its schedule (walking, in a queue or held up), is due there
   * (its destination into `out`), or NaN when r isn't on its way anywhere.
   */
  trip?(r: number, out: Float64Array): number;
  /** True if r is walking to its next place on its schedule (not queueing or held up). */
  walking?(r: number): boolean;
  /** The norms of the setting at a point (see src/social/settings.ts). */
  settingAt?(x: number, y: number, z: number): SettingNorms;
  /** How well two people know each other: 0 strangers, 1 familiar strangers, 2 acquaintances, 3 friends. */
  familiarity?(a: number, b: number): number;
  /** True if r is simulated in full detail (near the viewer): what the eye sees closely. */
  detailed?(r: number): boolean;
  /** The gesture r is making now. */
  gestureOf?(r: number): Gesture;
  /** Where the player is (into `out`); false if there's no player. */
  playerAt?(out: Float64Array): boolean;
  playerVelocity?(): { x: number; z: number };
  /**
   * A spot within `radius` of a point at the edge of the walkable area (a wall, a shop front),
   * clear of doorways and of anyone standing: x, y, z and the yaw facing away from the edge into
   * `out`. False if there's none.
   */
  standingSpot?(x: number, y: number, z: number, radius: number, out: Float64Array): boolean;
  /**
   * A casual stop: r stops of their own accord (to talk, to take a call, to look) at `spot`
   * facing `yaw`. Anything else that takes r (goTo, an event) takes over, and the stop is over.
   */
  holdCasual?(r: number, spot: Vec3, yaw: number): boolean;
  /**
   * Whether (x, y, z) is out on a carriageway (a road or a junction, kerb to kerb), where nobody
   * should be stopped by anything but the traffic (holdCasual refuses a spot there).
   */
  onCarriageway?(x: number, y: number, z: number): boolean;
  /** Ends r's casual stop, if r is still on it. */
  releaseCasual?(r: number): void;
  /** True while r is on a casual stop. */
  isCasual?(r: number): boolean;

  // Anchors and doors (src/events/small-moments.ts).
  /**
   * An anchor of one of these kinds (MapDef.anchors, and 'door' and 'kerb' from the map's doors
   * and crossings) within `radius` of a point on its storey: its position into `out`; false if none.
   */
  anchorNear?(kinds: readonly string[], x: number, y: number, z: number, radius: number, out: Float64Array): boolean;
  /**
   * The nearest closed door (one that swings shut behind people) within `radius` of a point on its
   * storey: its index, with its middle and the unit normal across it into `out` (x, y, z, nx, nz,
   * half its width); -1 if none.
   */
  doorNear?(x: number, y: number, z: number, radius: number, out: Float64Array): number;
  /** Keeps a shut door open for `seconds` (someone holding it for the person behind). */
  holdDoor?(door: number, seconds: number): void;
  /**
   * Whether r's route goes through the doorway from (ax, az) to (bx, bz) on storey y: true or
   * false when it's known, undefined when it isn't (no body, or steering that can't tell).
   */
  routeThrough?(r: number, ax: number, az: number, bx: number, bz: number, y: number): boolean | undefined;
}
