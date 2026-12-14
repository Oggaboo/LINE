/**
 * Schedules: what each NPC does through the day.
 *
 * A schedule is a sorted list of blocks. Each block says "be at this place, doing this, from
 * `start` to `end`". When a block ends, the NPC leaves for the next one after a personal
 * departure delay, so a timetable change produces a realistic surge rather than everyone
 * moving on the same tick. NPCs still travelling after their next block has started are late.
 *
 * Activities:
 *  - seat:   sit in a slot of the place (a given index, a tag, or any free seat)
 *  - stand:  stand at a slot of the place
 *  - wander: walk between random spots in the place, pausing at each
 *
 * Slots have a reservation (who uses it next) separate from occupancy (who is on it now). When
 * a block ends, its reservation is released straight away, so the next user can claim the seat
 * while the current one is still getting up; if they arrive first, they wait beside it.
 *
 * Places with a wait area also get "let them out first": while more than a few of a place's
 * previous users are still inside, people arriving for it wait in the wait area, then go in.
 *
 * Records don't need a body. A record whose body has been taken out of the world (population
 * LOD) carries on abstractly: it departs on time, travels along a real navmesh route with an
 * arrival time from the route's length, and takes and leaves slots logically. `materialize`
 * and `dematerialize` convert between the two forms in any phase.
 *
 * The system is deterministic: it draws randomness from the simulation's seeded stream and a
 * per-record hash, never from Math.random() or the wall clock.
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { PathSource } from '../crowd/crowdline';
import type { CrowdBackend } from '../crowd/types';
import { clearOfEdges, edgeDistance, edgesNear, findFloor, snapToFloor, type NavData } from '../nav/navdata';
import { openingDistance, spaceAt } from '../nav/spaces';
import type { PlaceDef, SlotDef } from '../world/map';
import type { NpcRecord } from './records';

export type ActivityMode = 'seat' | 'stand' | 'wander';

export interface Activity {
  place: string;
  mode: ActivityMode;
  /** For seat/stand: a slot index, a slot tag, or undefined for any free slot. */
  slot?: number | string;
  /** For seat/stand: what to do instead when no suitable slot is free (e.g. eat outside). */
  fallback?: Activity;
}

export interface ScheduleBlock {
  /** Seconds since midnight: when the NPC should be there. */
  start: number;
  end: number;
  label?: string;
  activity: Activity;
}

export interface ScheduleDef {
  /** Sorted by start time, non-overlapping. */
  blocks: ScheduleBlock[];
}

export interface ScheduleStats {
  scheduled: number;
  /** At their slot (seated or standing). */
  atSlot: number;
  /** In their wander place. */
  atPlace: number;
  travelling: number;
  /** Still waiting to leave (departure delay). */
  waiting: number;
  /** Travelling to a seat/stand block that has already started. */
  late: number;
}

const enum Phase {
  Free = 0,
  Waiting = 1,
  Travelling = 2,
  AtPlace = 3,
  AtSlot = 4,
  /** At the slot, but its previous user hasn't left yet. */
  WaitSlot = 5,
  /** Outside the place, in its wait area, letting the previous users out. */
  Queue = 6,
  /** On a short errand (e.g. to a light switch), then back to the activity. */
  Errand = 7,
  /** Doing the errand's action at the spot. */
  ErrandAct = 8,
  /** Can't reach the destination (e.g. a locked door): waiting as close as it got, retrying. */
  Blocked = 9,
  /** Wandering, gone to use something in the place (a fountain, a noticeboard). */
  Using = 10,
  /** Taken out of its schedule (see hold): at or on the way to a spot, until released. */
  Held = 11,
}

/** Seconds between attempts to reach a destination that couldn't be reached. */
export const BLOCKED_RETRY_SECONDS = 4;
/** Someone blocked this close to the end of the best route there is waits where they are (m). */
const BLOCKED_NEAR = 7;

/** Seconds an errand's action takes once the NPC is at the spot. */
const ERRAND_ACT_SECONDS = 1;

/** Seconds an NPC waits beside an occupied slot before giving up and using the place freely. */
export const SLOT_WAIT_LIMIT = 60;
/** Chance that someone wandering, choosing where to go next, goes to use a free object instead. */
export const USE_CHANCE = 0.3;
/** ...if there's one within this distance (metres). */
const USE_RADIUS = 30;
/** Give up walking to an object after this long (seconds). */
const USE_GIVE_UP = 45;
/** After using something, wander at least this long before using anything again (seconds). */
const USE_COOLDOWN = 60;
/**
 * Waiting to go into a place while its previous users come out ("let them out first"), done the
 * way people do it: look at the doorway, stand aside nearby if people are streaming out, and go
 * in when it looks clear. See "Let them out first" in docs/engine/population.md.
 */
/** Foot traffic fades by this factor every half second (a memory of about 5 s). */
const TRAFFIC_FADE = 0.9;
export const WAIT_PARAMS = {
  /**
   * People on their way out near a doorway at which someone arriving steps aside (people coming
   * out go first; everyone follows that norm, bold or not)...
   */
  busy: 1,
  /** ...counted within this distance of the doorway (m): what you can see through it. */
  doorRadius: 4,
  /**
   * Once aside, someone goes in when at most this many are still coming out: 0 for the most
   * patient, up to this for the boldest (stable per person).
   */
  boldest: 2,
  /** Arrivals decide when they come within this distance of the doorway (m). */
  approach: 7,
  /** Waiting spots: within this distance of the doorway (m)... */
  spotRadius: 7,
  /** ...outside this one: the mouth of the doorway stays clear (m)... */
  mouthClear: 1.4,
  /** ...and this far from any other doorway (m): nobody waits in the way of another door... */
  openingClear: 0.6,
  /**
   * ...and this far from a throughway (an opening between two passages, such as a stair lobby's
   * door onto a corridor), where everyone going that way passes: nobody waits in front of it.
   */
  throughwayClear: 2,
  /** ...this far from other people waiting at least (personal space with strangers, m)... */
  spacing: 0.8,
  /** ...preferring spots this close to a wall or railing (m), out of the walking flow. */
  wallRange: 1.2,
  /** People waiting check their spot this often (s), and pick another if they were jostled off it or crowded. */
  rethink: 4,
  /** How much a spot right by a wall is worth (m of extra walk per m nearer the wall). */
  wallPull: 3,
  /** Cost of standing where people have been walking (m of extra walk per unit of foot traffic)... */
  trafficCost: 0.6,
  /** ...and the foot traffic at which someone waiting moves out of the way. */
  busySpot: 3,
  /** Every this many seconds of waiting, people put up with one more person still coming out. */
  impatience: 15,
  /** Pause before heading in once it looks clear (s, random in range): not everyone moves at once. */
  react: [0.3, 2.5] as [number, number],
};
/**
 * Seconds inside a place after which an NPC heading for a spot in it (wandering, or without a
 * slot) settles where it is. In a crowded yard the exact spot may be unreachable; people stop
 * once they're in.
 */
export const SETTLE_SECONDS = 10;
/**
 * Abstract travel runs at this share of the preferred speed, a stand-in for crowding at doors and
 * on stairs (abstract records don't see each other). A per-portal capacity model would be better.
 */
export const ABSTRACT_SPEED_FACTOR = 0.55;
const ROUTE_CORNERS = 32;

/** Stable hash of two integers -> [0, 1). */
function hash01(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * How long after a block ends someone sets off for block `bi`: a delay drawn from their
 * `departure` range by a hash of their id and the block (friends together share one, and take a
 * second or two each to gather), the same every run: what the schedule waits at a block change.
 */
export function departureDelay(rec: Pick<NpcRecord, 'id' | 'departure' | 'group'>, bi: number): number {
  const [lo, hi] = rec.departure;
  const who = rec.group !== undefined ? 1_000_000 + rec.group : rec.id;
  return lo + hash01(who, bi) * (hi - lo) + (rec.group !== undefined ? hash01(rec.id, bi + 7919) * 2 : 0);
}

/** Index of the first block that hasn't ended yet (the current or next one), or -1. */
export function blockAt(blocks: readonly ScheduleBlock[], t: number): number {
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid]!.end <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo < blocks.length ? lo : -1;
}

/** Distance from a slot at which its enter transition takes over from steering (metres). */
export const APPROACH_RADIUS = 1.2;

export class ScheduleSystem {
  private readonly places = new Map<string, PlaceDef>();
  /** Per place and slot: the record that reserved it (uses it next), or -1. */
  private readonly reserved = new Map<string, Int32Array>();
  /** Per place and slot: the record physically on it now, or -1. */
  private readonly occupant = new Map<string, Int32Array>();
  private block: Int32Array;
  private phase: Uint8Array;
  private departAt: Float64Array;
  private moveAt: Float64Array;
  /** The slot each record has reserved for its current block. */
  private slotPlace: (string | null)[];
  private slotIndex: Int32Array;
  /** The slot each record is physically on. */
  private onPlace: (string | null)[];
  private onIndex: Int32Array;
  private retries: Uint8Array;
  /** Per place (by index): previous users still inside, on their way out. */
  private readonly leavers: Int32Array;
  private readonly placeIndex = new Map<string, number>();
  private readonly placeList: PlaceDef[] = [];
  /** Per record: index of the place it is walking out of, or -1. */
  private leaving: Int32Array;
  /** When each record started waiting beside its occupied slot. */
  private waitSince: Float64Array;
  /** When each travelling record first came inside its destination place (-1: not yet). */
  private insideSince: Float64Array;
  /** The activity a record is actually doing, when it differs from its block's (a fallback). */
  private override: (Activity | null)[];
  /** Per place: its doorway (the point of its rect nearest its entry), and people coming out near it this tick. */
  private readonly doorPt: Float64Array;
  /**
   * The space just outside each place's door (the corridor outside a classroom, say): where
   * people wait to go in. -3 when unknown (no space map): then they wait in the space they're in.
   */
  private readonly outsideSpace: Int32Array;
  private readonly outflow: Int32Array;
  /**
   * Foot traffic: a decaying count of people seen walking through each 1 m cell (per 1.5 m of
   * height), updated twice a second. People waiting keep out of where others walk.
   */
  private readonly traffic: Float32Array;
  private readonly tCols: number;
  private readonly tRows: number;
  private readonly tLevels: number;
  private readonly tMin: [number, number, number];
  private readonly lastSeen: Float64Array;
  private readonly edgePt = new Float64Array(2);
  private trafficTick = 0;
  /** Per record: the place it is waiting to go into (-1: none), its chosen spot, and when it goes in. */
  private readonly waitFor: Int32Array;
  private readonly waitSpotXYZ: Float64Array;
  private readonly goAt: Float64Array;
  /**
   * Objects in use (see SlotDef.use): which slot of the wander place, and until when (-1: on the
   * way there). After a use, `useUntil` keeps when it ended, for the cool-down.
   */
  private readonly useIdx: Int32Array;
  private readonly useUntil: Float64Array;
  /** Errands: where to, when the action finishes, and what to do then. */
  private readonly errandSpot: Float64Array;
  private readonly errandUntil: Float64Array;
  private readonly errandDone = new Map<number, () => void>();
  /** Holds (see hold): the spot and facing (x, y, z, yaw). */
  private readonly holdSpot: Float64Array;
  /** Where each record is: its body's last known position, or its abstract position. */
  private readonly here: Float64Array;
  /** Where each travelling record is heading. */
  private readonly dest: Float64Array;
  /** When a travelling record is due where it's going (tripOf), NaN before its first trip. */
  private readonly due: Float64Array;
  /** Abstract travel: when it set off, when it arrives, and its route (x, y, z per corner). */
  private readonly leaveT: Float64Array;
  private readonly arriveAt: Float64Array;
  private readonly routeLen: Float64Array;
  private readonly routes = new Map<number, Float32Array>();
  private readonly cornerBuf = new Float64Array(ROUTE_CORNERS * 3);
  private readonly snapTmp = new Float64Array(3);
  private readonly edgeBuf = new Int32Array(64);
  private edgeStamp: Uint32Array | null = null;
  private edgeMark = 0;
  private readonly pos = new Float64Array(3);
  private readonly floor = new Float64Array(1);
  /** Friend groups (NpcRecord.group): members of each, in record order. */
  private readonly groups = new Map<number, number[]>();
  /**
   * Hanging about together: where each group's anchor (its first member hanging about in the
   * place) last went, and a counter that moves on each time it does; and the counter each member
   * last followed.
   */
  private readonly groupSpot = new Map<number, Vec3>();
  private readonly groupVer = new Map<number, number>();
  private readonly seenVer: Int32Array;
  /** Per record: the hidden place it's in (see PlaceDef.hidden), by index, or -1. */
  private readonly inHidden: Int32Array;
  /** Per record: when it last came out of a hidden place (for a moment it's at the door). */
  private readonly outAt: Float64Array;
  /**
   * Asked before someone sets off from a hidden place: may they come out now? The simulation says
   * no while its door stands open in view, so nobody appears in an open doorway; they come down a
   * moment later.
   */
  mayLeave: ((r: number, place: PlaceDef) => boolean) | null = null;

  constructor(
    places: readonly PlaceDef[],
    private readonly nav: NavData,
    private readonly records: readonly NpcRecord[],
    private readonly rng: Rng,
    /** Route planner for abstract travel (straight lines without one). */
    private readonly paths: PathSource | null = null,
  ) {
    for (const p of places) {
      this.placeIndex.set(p.id, this.placeList.length);
      this.placeList.push(p);
      this.places.set(p.id, p);
      this.reserved.set(p.id, new Int32Array(p.slots.length).fill(-1));
      this.occupant.set(p.id, new Int32Array(p.slots.length).fill(-1));
    }
    const n = records.length;
    records.forEach((rec, r) => {
      if (rec.group === undefined) return;
      const m = this.groups.get(rec.group);
      if (m) m.push(r);
      else this.groups.set(rec.group, [r]);
    });
    this.seenVer = new Int32Array(n).fill(-1);
    this.block = new Int32Array(n).fill(-2);
    this.phase = new Uint8Array(n);
    this.departAt = new Float64Array(n);
    this.moveAt = new Float64Array(n);
    this.slotPlace = new Array(n).fill(null);
    this.slotIndex = new Int32Array(n).fill(-1);
    this.onPlace = new Array(n).fill(null);
    this.onIndex = new Int32Array(n).fill(-1);
    this.retries = new Uint8Array(n);
    this.leaving = new Int32Array(n).fill(-1);
    this.waitSince = new Float64Array(n);
    this.insideSince = new Float64Array(n).fill(-1);
    this.override = new Array(n).fill(null);
    this.leavers = new Int32Array(this.placeList.length);
    this.here = new Float64Array(n * 3);
    this.dest = new Float64Array(n * 3);
    this.due = new Float64Array(n).fill(NaN);
    this.leaveT = new Float64Array(n);
    this.arriveAt = new Float64Array(n);
    this.routeLen = new Float64Array(n);
    this.errandSpot = new Float64Array(n * 3);
    this.errandUntil = new Float64Array(n);
    this.holdSpot = new Float64Array(n * 4);
    this.waitFor = new Int32Array(n).fill(-1);
    this.waitSpotXYZ = new Float64Array(n * 3);
    this.goAt = new Float64Array(n).fill(Infinity);
    this.useIdx = new Int32Array(n).fill(-1);
    this.inHidden = new Int32Array(n).fill(-1);
    this.outAt = new Float64Array(n).fill(-Infinity);
    // Foot-traffic grid over the walkable area.
    let minY = Infinity;
    let maxY = -Infinity;
    for (let k = 1; k < nav.tris.length; k += 3) {
      minY = Math.min(minY, nav.tris[k]!);
      maxY = Math.max(maxY, nav.tris[k]!);
    }
    if (!Number.isFinite(minY)) minY = maxY = 0;
    this.tMin = [nav.bounds.minX, minY - 0.5, nav.bounds.minZ];
    this.tCols = Math.max(1, Math.ceil(nav.bounds.maxX - nav.bounds.minX) + 1);
    this.tRows = Math.max(1, Math.ceil(nav.bounds.maxZ - nav.bounds.minZ) + 1);
    this.tLevels = Math.max(1, Math.ceil((maxY - minY + 1) / 1.5) + 1);
    this.traffic = new Float32Array(this.tCols * this.tRows * this.tLevels);
    this.lastSeen = new Float64Array(n * 3).fill(NaN);
    this.outflow = new Int32Array(this.placeList.length);
    this.doorPt = new Float64Array(this.placeList.length * 2);
    this.placeList.forEach((p, k) => {
      // The doorway: where the entry point projects onto the nearest side of the place's rect.
      const e = p.entry;
      const sides = [
        [Math.abs(e.x - p.min.x), p.min.x, Math.max(p.min.z, Math.min(p.max.z, e.z))],
        [Math.abs(p.max.x - e.x), p.max.x, Math.max(p.min.z, Math.min(p.max.z, e.z))],
        [Math.abs(e.z - p.min.z), Math.max(p.min.x, Math.min(p.max.x, e.x)), p.min.z],
        [Math.abs(p.max.z - e.z), Math.max(p.min.x, Math.min(p.max.x, e.x)), p.max.z],
      ].sort((u, v) => u[0]! - v[0]!);
      this.doorPt[k * 2] = sides[0]![1]!;
      this.doorPt[k * 2 + 1] = sides[0]![2]!;
    });
    // A step out of each place's door: the space there is where people wait to go in.
    this.outsideSpace = new Int32Array(this.placeList.length).fill(-3);
    const sm = nav.spaces;
    if (sm) {
      const f = new Float64Array(1);
      this.placeList.forEach((p, k) => {
        const own = sm.placeSpace.get(p.id);
        const dx = this.doorPt[k * 2]!;
        const dz = this.doorPt[k * 2 + 1]!;
        // Outwards: away from the middle of the place, along the side's normal.
        const ox = dx <= p.min.x + 1e-6 ? -1 : dx >= p.max.x - 1e-6 ? 1 : 0;
        const oz = ox !== 0 ? 0 : dz <= p.min.z + 1e-6 ? -1 : 1;
        for (const d of [0.6, 1, 1.5, 2, 2.5]) {
          const x = dx + ox * d;
          const z = dz + oz * d;
          if (findFloor(nav, x, z, p.min.y + 0.1, 1, f) < 0) continue;
          const sp = spaceAt(sm, x, f[0]!, z);
          if (sp === own || (sp >= 0 && sm.spaces[sp]!.kind !== 'place')) continue;
          this.outsideSpace[k] = sp;
          break;
        }
      });
    }

    this.useUntil = new Float64Array(n).fill(-Infinity);
  }

  /** Notes that r is now settled in `placeId`: indoors, if it's a hidden place. */
  private settledAt(r: number, placeId: string): void {
    const k = this.placeIndex.get(placeId);
    this.inHidden[r] = k !== undefined && this.placeList[k]!.hidden ? k : -1;
  }

  /** Notes that r is setting off: out of a hidden place, if it was in one. */
  private settingOff(r: number, t: number): void {
    if (this.inHidden[r]! >= 0) this.outAt[r] = t;
    this.inHidden[r] = -1;
  }

  /**
   * True while r is out of sight in a hidden place (see PlaceDef.hidden): there, and not on the
   * way anywhere. Such records have no body.
   */
  indoors(r: number): boolean {
    if (this.inHidden[r]! < 0) return false;
    const ph = this.phase[r];
    return ph === Phase.Free || ph === Phase.Waiting || ph === Phase.AtPlace || ph === Phase.AtSlot || ph === Phase.WaitSlot;
  }

  /** The hidden place r is in, or null. */
  hiddenPlaceOf(r: number): PlaceDef | null {
    const k = this.inHidden[r]!;
    return k >= 0 ? this.placeList[k]! : null;
  }

  /** True for a few seconds after r came out of a hidden place: it's at the door, coming out. */
  emerging(r: number, t: number): boolean {
    return this.phase[r] === Phase.Travelling && t - this.outAt[r]! < 4;
  }

  /** Whether r may set off now (not while the hidden place it's leaving has its door open in view). */
  private mayGo(r: number): boolean {
    const k = this.inHidden[r]!;
    return k < 0 || !this.mayLeave || this.mayLeave(r, this.placeList[k]!);
  }

  /** Previous users still inside a place on their way out. */
  leaversIn(id: string): number {
    const k = this.placeIndex.get(id);
    return k === undefined ? 0 : this.leavers[k]!;
  }

  private static inside(p: PlaceDef, x: number, y: number, z: number, margin: number): boolean {
    return x >= p.min.x - margin && x <= p.max.x + margin && z >= p.min.z - margin && z <= p.max.z + margin && y >= p.min.y - 1 && y <= p.max.y;
  }

  private stopLeaving(r: number): void {
    const k = this.leaving[r]!;
    if (k >= 0) this.leavers[k] = this.leavers[k]! - 1;
    this.leaving[r] = -1;
  }

  private trafficCell(x: number, y: number, z: number): number {
    const c = Math.floor(x - this.tMin[0]);
    const l = Math.floor((y - this.tMin[1]) / 1.5);
    const r = Math.floor(z - this.tMin[2]);
    if (c < 0 || r < 0 || l < 0 || c >= this.tCols || r >= this.tRows || l >= this.tLevels) return -1;
    return (l * this.tRows + r) * this.tCols + c;
  }

  /** Recent foot traffic at a point: its own cell, with a little of the four next to it. */
  private trafficAt(x: number, y: number, z: number): number {
    const k0 = this.trafficCell(x, y, z);
    if (k0 < 0) return 0;
    let sum = 0;
    let n = 0;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const k = this.trafficCell(x + dx, y, z + dz);
      if (k >= 0) {
        sum += this.traffic[k]!;
        n++;
      }
    }
    return 0.7 * this.traffic[k0]! + 0.3 * (n ? sum / n : 0);
  }

  /** Twice a second: fade the traffic grid and add everyone who moved since last time. */
  private updateTraffic(crowd: CrowdBackend, agentOf: (r: number) => number): void {
    if (++this.trafficTick % 15 !== 0) return;
    const t = this.traffic;
    for (let k = 0; k < t.length; k++) t[k] = t[k]! * TRAFFIC_FADE;
    for (let r = 0; r < this.records.length; r++) {
      const a = agentOf(r);
      if (a < 0) {
        this.lastSeen[r * 3] = NaN;
        continue;
      }
      crowd.position(a, this.pos);
      const lx = this.lastSeen[r * 3]!;
      if (!Number.isNaN(lx) && Math.hypot(this.pos[0]! - lx, this.pos[2]! - this.lastSeen[r * 3 + 2]!) > 0.15) {
        const k = this.trafficCell(this.pos[0]!, this.pos[1]!, this.pos[2]!);
        if (k >= 0) t[k] = t[k]! + 1;
      }
      this.lastSeen.set(this.pos, r * 3);
    }
  }

  /**
   * People coming out of each place, as someone at its door would see them: inside it, within
   * `doorRadius` of its doorway, and on their way somewhere else. This tick.
   */
  private countOutflow(crowd: CrowdBackend, agentOf: (r: number) => number): void {
    this.outflow.fill(0);
    for (let r = 0; r < this.records.length; r++) {
      const ph = this.phase[r];
      if (ph !== Phase.Travelling && ph !== Phase.Waiting) continue;
      const a = agentOf(r);
      if (a < 0 || crowd.isPinned(a)) continue;
      crowd.position(a, this.pos);
      const x = this.pos[0]!;
      const y = this.pos[1]!;
      const z = this.pos[2]!;
      const k = this.placeAt(x, y, z);
      if (k < 0 || Math.hypot(x - this.doorPt[k * 2]!, z - this.doorPt[k * 2 + 1]!) > WAIT_PARAMS.doorRadius) continue;
      // Someone standing still in there isn't streaming out: you'd go round them.
      const lx = this.lastSeen[r * 3]!;
      if (Number.isNaN(lx) || Math.hypot(x - lx, z - this.lastSeen[r * 3 + 2]!) < 0.1) continue;
      // Heading out: travelling to a destination outside this place (or about to leave it).
      const dx = this.dest[r * 3]!;
      const dz = this.dest[r * 3 + 2]!;
      const out = ph === Phase.Waiting ? this.leaving[r] === k : !ScheduleSystem.inside(this.placeList[k]!, dx, this.dest[r * 3 + 1]!, dz, 0);
      if (out) this.outflow[k]!++;
    }
  }

  /** The place (by index) containing a point, preferring the smallest, or -1. */
  private placeAt(x: number, y: number, z: number): number {
    let best = -1;
    let bestArea = Infinity;
    this.placeList.forEach((p, k) => {
      if (!ScheduleSystem.inside(p, x, y, z, 0)) return;
      const area = (p.max.x - p.min.x) * (p.max.z - p.min.z);
      if (area < bestArea) {
        bestArea = area;
        best = k;
      }
    });
    return best;
  }

  /**
   * Where someone at (x, y, z) stands to wait for place pk: near its doorway but out of its
   * mouth, on this side of it (in the place they're in now, if any), near a wall or railing if
   * there's one close, not on top of anyone else waiting, and not far from where they are.
   */
  private chooseWaitSpot(r: number, pk: number, x: number, y: number, z: number): Vec3 | null {
    const P = WAIT_PARAMS;
    const dest = this.placeList[pk]!;
    const dx = this.doorPt[pk * 2]!;
    const dz = this.doorPt[pk * 2 + 1]!;
    const here = this.placeAt(x, y, z);
    let best: Vec3 | null = null;
    let bestScore = Infinity;
    const edge2 = this.edgePt;
    for (let k = 0; k < 32; k++) {
      // Candidates around the doorway and near where they stand now; every other one moved up
      // against the nearest wall, since that's where people head to wait.
      const near = k % 4 === 3;
      const a = this.rng.range(0, Math.PI * 2);
      const rad = near ? this.rng.range(0, 1.5) : Math.sqrt(this.rng.next()) * P.spotRadius;
      let cx = (near ? x : dx) + Math.cos(a) * rad;
      let cz = (near ? z : dz) + Math.sin(a) * rad;
      if (k % 2 === 1 && edgeDistance(this.nav, cx, y, cz, 3, edge2) < 3) {
        const ex = cx - edge2[0]!;
        const ez = cz - edge2[1]!;
        const el = Math.hypot(ex, ez) || 1;
        cx = edge2[0]! + (ex / el) * 0.15;
        cz = edge2[1]! + (ez / el) * 0.15;
      }
      const dDoor = Math.hypot(cx - dx, cz - dz);
      if (dDoor < P.mouthClear || dDoor > P.spotRadius) continue;
      if (ScheduleSystem.inside(dest, cx, y, cz, 0.3)) continue;
      if (findFloor(this.nav, cx, cz, y + 0.1, 0.8, this.floor) < 0) continue;
      const cy = this.floor[0]!;
      const sm = this.nav.spaces;
      if (sm && this.outsideSpace[pk]! !== -3) {
        // In the space outside the door (the corridor, not a lobby or another room), clear of
        // every doorway.
        if (spaceAt(sm, cx, cy, cz) !== this.outsideSpace[pk]) continue;
        if (openingDistance(sm, cx, cy, cz, P.throughwayClear - P.openingClear) < P.openingClear) continue;
      } else {
        const at = this.placeAt(cx, cy, cz);
        if (here >= 0 ? at !== here : at >= 0 && at !== pk) continue; // stay on this side of the walls
      }
      let score = Math.hypot(cx - x, cz - z) + 0.3 * dDoor;
      const edge = edgeDistance(this.nav, cx, cy, cz, P.wallRange);
      score -= P.wallPull * (P.wallRange - edge); // by a wall...
      score += P.trafficCost * this.trafficAt(cx, cy, cz); // ...and out of where people walk
      const g = this.records[r]!.group;
      for (let o = 0; o < this.records.length; o++) {
        if (o === r || this.waitFor[o] !== pk) continue;
        const d = Math.hypot(this.waitSpotXYZ[o * 3]! - cx, this.waitSpotXYZ[o * 3 + 2]! - cz);
        if (g !== undefined && this.records[o]!.group === g) {
          // Friends wait together: close (0.5-1 m), not a stranger's distance apart.
          if (d < 0.5) score += 3 * (0.5 - d) + 1;
          else if (d > 1) score += 0.4 * Math.min(4, d - 1);
        } else if (d < P.spacing) score += 3 * (P.spacing - d) + 1;
      }
      if (score < bestScore) {
        bestScore = score;
        best = { x: cx, y: cy, z: cz };
      }
    }
    if (best) {
      this.waitFor[r] = pk;
      this.waitSpotXYZ.set([best.x, best.y, best.z], r * 3);
    }
    return best;
  }

  /** Starts waiting for place pk: walk to a spot nearby. True if they now wait. */
  private startWaiting(r: number, pk: number, agent: number, x: number, y: number, z: number, t: number, crowd: CrowdBackend): boolean {
    const spot = this.chooseWaitSpot(r, pk, x, y, z);
    if (!spot) return false;
    crowd.setGoal(agent, spot);
    this.moveAt[r] = t + WAIT_PARAMS.rethink;
    this.goAt[r] = Infinity;
    return true;
  }

  /**
   * Someone waiting: every so often they check their spot; if they were jostled well off it, or
   * someone is standing on it, they pick another nearby.
   */
  private keepWaiting(r: number, agent: number, t: number, crowd: CrowdBackend): void {
    const pk = this.waitFor[r]!;
    if (pk < 0 || !crowd.isIdle(agent)) return;
    // Standing waiting: face the door they're waiting for, not the wall they stand by.
    crowd.position(agent, this.pos);
    crowd.face?.(agent, Math.atan2(-(this.doorPt[pk * 2]! - this.pos[0]!), -(this.doorPt[pk * 2 + 1]! - this.pos[2]!)));
    if (t < this.moveAt[r]!) return;
    this.moveAt[r] = t + WAIT_PARAMS.rethink * this.rng.range(0.75, 1.25);
    const sx = this.waitSpotXYZ[r * 3]!;
    const sz = this.waitSpotXYZ[r * 3 + 2]!;
    let crowded = false;
    for (let o = 0; o < this.records.length && !crowded; o++) {
      if (o !== r && this.waitFor[o] === pk && Math.hypot(this.waitSpotXYZ[o * 3]! - sx, this.waitSpotXYZ[o * 3 + 2]! - sz) < 0.4) crowded = true;
    }
    const busy = this.trafficAt(sx, this.waitSpotXYZ[r * 3 + 1]!, sz) > WAIT_PARAMS.busySpot;
    // Pushed into a doorway or onto the stairs: nobody waits there.
    const sm = this.nav.spaces;
    const sp = sm ? spaceAt(sm, this.pos[0]!, this.pos[1]!, this.pos[2]!) : -1;
    const passing = sp >= 0 && !sm!.spaces[sp]!.standable;
    if (Math.hypot(this.pos[0]! - sx, this.pos[2]! - sz) > 0.8 || crowded || busy || passing) {
      const spot = this.chooseWaitSpot(r, pk, this.pos[0]!, this.pos[1]!, this.pos[2]!);
      if (spot) crowd.setGoal(agent, spot);
    }
  }

  /**
   * Hanging about with friends: a group member hanging about (wandering) in a place where its
   * group's anchor (the first member there) is too follows the anchor: it stands on a circle
   * round where the anchor went, facing in, a conversation circle. Returns false for the anchor
   * itself, and for anyone without a group or without friends there (they wander on their own).
   */
  private hangAbout(r: number, agent: number, place: string, t: number, crowd: CrowdBackend, agentOf: (r: number) => number): boolean {
    const g = this.records[r]!.group;
    if (g === undefined) return false;
    const members = this.groups.get(g)!;
    let anchor = -1;
    let k = 0;
    let n = 0;
    for (const m of members) {
      if (this.phase[m] !== Phase.AtPlace || agentOf(m) < 0) continue;
      const bi = this.block[m]!;
      const mb = bi >= 0 ? this.records[m]!.schedule?.blocks[bi] : undefined;
      if (!mb || this.act(m, mb).place !== place) continue;
      if (anchor < 0) anchor = m;
      if (m === r) k = n;
      n++;
    }
    if (anchor < 0 || anchor === r || n < 2) return false;
    const spot = this.groupSpot.get(g);
    if (!spot) return false;
    const ver = this.groupVer.get(g) ?? 0;
    if (this.seenVer[r] !== ver) {
      if (!crowd.isIdle(agent) && this.seenVer[r]! >= 0 && t < this.moveAt[r]!) return true; // let the last move finish
      this.seenVer[r] = ver;
      // A place on a circle round the anchor's spot, spread by member, about a metre out.
      const a = (2 * Math.PI * k) / n + hash01(this.records[r]!.id, ver) * 0.6;
      const rad = 0.8 + 0.25 * hash01(this.records[r]!.id, ver + 1);
      let x = spot.x + Math.cos(a) * rad;
      let z = spot.z + Math.sin(a) * rad;
      if (findFloor(this.nav, x, z, spot.y, 0.8, this.floor) < 0) {
        x = spot.x;
        z = spot.z;
      }
      crowd.setGoal(agent, { x, y: spot.y, z });
      this.moveAt[r] = t + 2;
      return true;
    }
    // Standing with them: face the middle of the circle.
    if (crowd.isIdle(agent)) {
      crowd.position(agent, this.pos);
      crowd.face?.(agent, Math.atan2(-(spot.x - this.pos[0]!), -(spot.z - this.pos[2]!)));
    }
    return true;
  }

  /** Stops waiting (heading in, giving up, or the block ended). */
  private stopWaiting(r: number): void {
    this.waitFor[r] = -1;
    this.goAt[r] = Infinity;
  }

  /**
   * How many people still coming out a given person will put up with before heading in: 0 for
   * the most patient, up to `boldest` (stable per person).
   */
  private patience(r: number): number {
    return Math.floor(hash01(this.records[r]!.id, 9001) * (WAIT_PARAMS.boldest + 1));
  }

  place(id: string): PlaceDef | undefined {
    return this.places.get(id);
  }

  /** A random walkable spot inside a place (falls back to its entry point). */
  randomSpot(place: PlaceDef): Vec3 {
    const rng = this.rng;
    for (let k = 0; k < 10; k++) {
      const x = rng.range(place.min.x + 0.5, place.max.x - 0.5);
      const z = rng.range(place.min.z + 0.5, place.max.z - 0.5);
      if (findFloor(this.nav, x, z, place.min.y + 0.1, 0.8, this.floor) >= 0) return { x, y: this.floor[0]!, z };
    }
    return place.entry;
  }

  /**
   * Someone wandering in `place` picks a free object to use (see SlotDef.use): the nearest
   * within USE_RADIUS on the same floor. Returns its slot index (reserved), or -1.
   */
  private pickUse(r: number, place: PlaceDef, x: number, y: number, z: number): number {
    const res = this.reserved.get(place.id)!;
    let best = -1;
    let bestD = USE_RADIUS;
    place.slots.forEach((s, k) => {
      if (!s.use || res[k] !== -1 || Math.abs(s.position.y - y) > 1.5) return;
      const d = Math.hypot(s.position.x - x, s.position.z - z);
      if (d < bestD) {
        bestD = d;
        best = k;
      }
    });
    if (best >= 0) {
      res[best] = r;
      this.useIdx[r] = best;
    }
    return best;
  }

  /** Done with (or giving up on) an object: frees it. */
  private endUse(r: number, place: string | undefined): void {
    const k = this.useIdx[r]!;
    if (k < 0) return;
    const res = place ? this.reserved.get(place) : undefined;
    if (res && res[k] === r) res[k] = -1;
    this.useIdx[r] = -1;
  }

  /** Drops a record's reservation (it may still be sitting there until it leaves). */
  private releaseSlot(r: number): void {
    const pid = this.slotPlace[r];
    if (pid) {
      const res = this.reserved.get(pid)!;
      if (res[this.slotIndex[r]!] === r) res[this.slotIndex[r]!] = -1;
    }
    this.slotPlace[r] = null;
    this.slotIndex[r] = -1;
  }

  /** The record physically leaves whatever slot it was on. */
  private leaveSlot(r: number): void {
    const pid = this.onPlace[r];
    if (pid) {
      const occ = this.occupant.get(pid)!;
      if (occ[this.onIndex[r]!] === r) occ[this.onIndex[r]!] = -1;
    }
    this.onPlace[r] = null;
    this.onIndex[r] = -1;
  }

  /** Occupies the reserved slot (logically) if nobody else is on it; true on success. */
  private occupy(r: number): boolean {
    const pid = this.slotPlace[r]!;
    const idx = this.slotIndex[r]!;
    const occ = this.occupant.get(pid)!;
    if (occ[idx] !== -1 && occ[idx] !== r) return false;
    occ[idx] = r;
    this.onPlace[r] = pid;
    this.onIndex[r] = idx;
    return true;
  }

  /** Takes the reserved slot if nobody else is on it, pinning the body; true on success. */
  private takeSlot(r: number, agent: number, sit: boolean, crowd: CrowdBackend): boolean {
    if (!this.occupy(r)) return false;
    this.pinTo(r, agent, sit, crowd);
    return true;
  }

  /** Pins a body to the slot its record occupies. */
  private pinTo(r: number, agent: number, sit: boolean, crowd: CrowdBackend): void {
    const slot = this.places.get(this.onPlace[r]!)!.slots[this.onIndex[r]!]!;
    crowd.pin(agent, slot.position, slot.yaw, sit && slot.kind === 'seat');
  }

  private setHere(r: number, p: Vec3): void {
    this.here[r * 3] = p.x;
    this.here[r * 3 + 1] = p.y;
    this.here[r * 3 + 2] = p.z;
  }

  /**
   * Plans abstract travel from `here` to `dest`: the route (from the route planner, or a straight
   * line), its length, and the arrival time at the record's speed.
   */
  private planAbstract(r: number, t: number): void {
    const from = { x: this.here[r * 3]!, y: this.here[r * 3 + 1]!, z: this.here[r * 3 + 2]! };
    const to = { x: this.dest[r * 3]!, y: this.dest[r * 3 + 1]!, z: this.dest[r * 3 + 2]! };
    let n = this.paths ? this.paths(from, to, this.cornerBuf, ROUTE_CORNERS) : 0;
    const c = this.cornerBuf;
    if (n < 2) {
      c[0] = from.x; c[1] = from.y; c[2] = from.z; // prettier-ignore
      c[3] = to.x; c[4] = to.y; c[5] = to.z; // prettier-ignore
      n = 2;
    } else {
      // Truncated or snapped routes: finish with a straight leg to the destination.
      const lx = c[(n - 1) * 3]!, lz = c[(n - 1) * 3 + 2]!;
      if (Math.hypot(lx - to.x, lz - to.z) > 0.5 && n < ROUTE_CORNERS) {
        c[n * 3] = to.x; c[n * 3 + 1] = to.y; c[n * 3 + 2] = to.z; // prettier-ignore
        n++;
      }
    }
    let len = 0;
    for (let k = 1; k < n; k++) len += Math.hypot(c[k * 3]! - c[k * 3 - 3]!, c[k * 3 + 1]! - c[k * 3 - 2]!, c[k * 3 + 2]! - c[k * 3 - 1]!);
    this.routes.set(r, Float32Array.from(c.subarray(0, n * 3)));
    this.routeLen[r] = len;
    this.leaveT[r] = t;
    this.arriveAt[r] = t + len / Math.max(0.3, this.records[r]!.speed * ABSTRACT_SPEED_FACTOR);
  }

  /**
   * Where a record is at time `t`: on its abstract route if it is travelling without a body,
   * otherwise its last known position. Writes x, y, z into `out`.
   */
  positionOf(r: number, t: number, out: Float64Array): void {
    const route = this.routes.get(r);
    if (route && this.arriveAt[r]! > this.leaveT[r]!) {
      const f = Math.min(1, Math.max(0, (t - this.leaveT[r]!) / (this.arriveAt[r]! - this.leaveT[r]!)));
      let left = f * this.routeLen[r]!;
      for (let k = 3; k < route.length; k += 3) {
        const seg = Math.hypot(route[k]! - route[k - 3]!, route[k + 1]! - route[k - 2]!, route[k + 2]! - route[k - 1]!);
        if (left <= seg || k === route.length - 3) {
          const u = seg > 1e-6 ? Math.min(1, left / seg) : 1;
          out[0] = route[k - 3]! + (route[k]! - route[k - 3]!) * u;
          out[1] = route[k - 2]! + (route[k + 1]! - route[k - 2]!) * u;
          out[2] = route[k - 1]! + (route[k + 2]! - route[k - 1]!) * u;
          return;
        }
        left -= seg;
      }
    }
    out[0] = this.here[r * 3]!;
    out[1] = this.here[r * 3 + 1]!;
    out[2] = this.here[r * 3 + 2]!;
  }

  /**
   * Where a record walking its abstract route is at time t, on the walkable floor: the route is
   * straight lines between corners, which on a stair with a landing can run a metre or two off
   * the steps. Failing a floor nearby, the next corner of the route (always on the floor).
   */
  private walkingAt(r: number, t: number, out: Float64Array): void {
    this.positionOf(r, t, out);
    if (snapToFloor(this.nav, out[0]!, out[1]!, out[2]!, this.snapTmp) >= 0) {
      out.set(this.snapTmp);
      return;
    }
    const route = this.routes.get(r);
    if (!route) return;
    // The first corner not yet reached (by distance along the route).
    const f = Math.min(1, Math.max(0, (t - this.leaveT[r]!) / Math.max(1e-6, this.arriveAt[r]! - this.leaveT[r]!)));
    let left = f * this.routeLen[r]!;
    for (let k = 3; k < route.length; k += 3) {
      left -= Math.hypot(route[k]! - route[k - 3]!, route[k + 1]! - route[k - 2]!, route[k + 2]! - route[k - 1]!);
      if (left <= 0 || k === route.length - 3) {
        out[0] = route[k]!;
        out[1] = route[k + 1]!;
        out[2] = route[k + 2]!;
        return;
      }
    }
  }

  /**
   * A spot about 0.8 m from a slot to wait at: on the floor and in clear view of the slot, so not
   * inside or behind the counter or desk it belongs to. The slot itself if there's none.
   */
  private besideSlot(r: number, at: Vec3): Vec3 {
    this.edgeStamp ??= new Uint32Array(this.nav.wallCount);
    const ne = edgesNear(this.nav, at.x, at.y, at.z, 1.6, this.edgeBuf, this.edgeStamp, ++this.edgeMark);
    const a0 = hash01(r, 17) * Math.PI * 2;
    for (const d of [0.8, 1.2, 0.5]) {
      for (let k = 0; k < 8; k++) {
        const a = a0 + (k * Math.PI) / 4;
        const x = at.x + Math.cos(a) * d;
        const z = at.z + Math.sin(a) * d;
        if (findFloor(this.nav, x, z, at.y, 0.5, this.snapTmp) < 0) continue;
        if (!clearOfEdges(this.nav, this.edgeBuf, ne, at.x, at.z, x, z)) continue;
        return { x, y: this.snapTmp[0]!, z };
      }
    }
    return { x: at.x, y: at.y, z: at.z };
  }

  /** Finds and reserves the slot an activity asks for; returns it, or null if none is free. */
  private reserveSlot(r: number, place: PlaceDef, activity: Activity): SlotDef | null {
    const occ = this.reserved.get(place.id)!;
    const wantKind = activity.mode === 'seat' ? 'seat' : 'stand';
    let idx = -1;
    if (typeof activity.slot === 'number') {
      idx = activity.slot < place.slots.length ? activity.slot : -1;
    } else if (typeof activity.slot === 'string') {
      idx = place.slots.findIndex((s, k) => s.tag === activity.slot && (occ[k] === -1 || occ[k] === r));
    } else {
      idx = place.slots.findIndex((s, k) => s.kind === wantKind && !s.use && occ[k] === -1);
    }
    if (idx < 0) return null;
    if (occ[idx] !== -1 && occ[idx] !== r) return null; // taken
    occ[idx] = r;
    this.slotPlace[r] = place.id;
    this.slotIndex[r] = idx;
    return place.slots[idx]!;
  }

  /** The activity a record is doing now: its block's, or the fallback it switched to. */
  private act(r: number, block: ScheduleBlock): Activity {
    return this.override[r] ?? block.activity;
  }

  /**
   * Picks where to go for an activity: a reserved slot, a random spot for wandering, or (no
   * slot free) the fallback activity's target if there is one.
   */
  private target(r: number, activity: Activity): Vec3 {
    const place = this.places.get(activity.place);
    if (!place) throw new Error(`Schedule refers to unknown place "${activity.place}"`);
    if (activity.mode !== 'wander') {
      const slot = this.reserveSlot(r, place, activity);
      if (slot) return slot.position;
      if (activity.fallback) {
        this.override[r] = activity.fallback;
        return this.target(r, activity.fallback);
      }
    }
    return this.randomSpot(place);
  }

  private depart(r: number, agent: number, block: ScheduleBlock, t: number, crowd: CrowdBackend): void {
    if (agent < 0) {
      this.departAbstract(r, block, t);
      return;
    }
    crowd.unpin(agent);
    this.settingOff(r, t);
    // Walking out of a place someone else is about to use: count us until we're out.
    this.stopLeaving(r);
    const from = this.onPlace[r];
    if (from && from !== this.act(r, block).place) {
      const k = this.placeIndex.get(from)!;
      this.leaving[r] = k;
      this.leavers[k] = this.leavers[k]! + 1;
    }
    this.leaveSlot(r);
    this.releaseSlot(r);
    const goal = this.target(r, this.act(r, block));
    this.dest.set([goal.x, goal.y, goal.z], r * 3);
    crowd.position(agent, this.pos);
    this.setDue(r, block, t, this.pos);
    crowd.setGoal(agent, goal);
    this.phase[r] = Phase.Travelling;
    this.retries[r] = 0;
    this.insideSince[r] = -1;
  }

  /**
   * When someone setting off at t from `from` is due: at the block's start if they've left ahead
   * of it (a plan leaves the time to walk there), otherwise (leaving when the block begins, as
   * schedules without plans do) when they'd get there at their own pace, estimated as plans do
   * (straightTravel). So nobody who left on time is late.
   */
  private setDue(r: number, block: ScheduleBlock, t: number, from: ArrayLike<number>): void {
    if (block.start > t + 1) {
      this.due[r] = block.start;
      return;
    }
    const d = r * 3;
    const walk = Math.hypot(this.dest[d]! - from[0]!, this.dest[d + 2]! - from[2]!) * 1.3 + Math.abs(this.dest[d + 1]! - from[1]!) * 8;
    this.due[r] = t + walk / Math.max(0.3, this.records[r]!.speed);
  }

  /** Departure without a body: plan the trip and an arrival time. */
  private departAbstract(r: number, block: ScheduleBlock, t: number): void {
    this.settingOff(r, t);
    this.leaveSlot(r);
    this.releaseSlot(r);
    const goal = this.target(r, this.act(r, block));
    this.dest.set([goal.x, goal.y, goal.z], r * 3);
    this.setDue(r, block, t, this.here.subarray(r * 3, r * 3 + 3));
    this.planAbstract(r, t);
    this.phase[r] = Phase.Travelling;
    this.retries[r] = 0;
  }

  /** Abstract arrival: take the slot logically (or wait for it), or be in the place. */
  private arriveAbstract(r: number, block: ScheduleBlock, t: number): void {
    this.routes.delete(r);
    this.here.set(this.dest.subarray(r * 3, r * 3 + 3), r * 3);
    const activity = this.act(r, block);
    this.settledAt(r, activity.place);
    if (activity.mode !== 'wander' && this.slotPlace[r]) {
      if (this.occupy(r)) this.phase[r] = Phase.AtSlot;
      else {
        this.phase[r] = Phase.WaitSlot;
        this.waitSince[r] = t;
      }
      return;
    }
    this.phase[r] = Phase.AtPlace;
    this.moveAt[r] = t + this.rng.range(3, 12);
  }

  /**
   * Gives a record its body back (population LOD), placed and posed for whatever it is doing:
   * seated in its seat, standing at its spot, somewhere in its place, or part-way along its
   * trip and still heading for its destination.
   */
  materialize(r: number, agent: number, t: number, crowd: CrowdBackend): void {
    crowd.setActive?.(agent, true);
    const ph = this.phase[r];
    const block = this.block[r]! >= 0 ? this.records[r]!.schedule!.blocks[this.block[r]!]! : null;
    const seated = (ph === Phase.AtSlot || ph === Phase.Waiting) && this.onPlace[r] !== null;
    if (seated) {
      const slot = this.places.get(this.onPlace[r]!)!.slots[this.onIndex[r]!]!;
      const sit = slot.kind === 'seat' && (block ? this.act(r, block).mode === 'seat' || ph === Phase.Waiting : true);
      crowd.teleport(agent, slot.position);
      crowd.pin(agent, slot.position, slot.yaw, sit);
      crowd.setPose(agent, sit ? 1 : 0);
      return;
    }
    if (ph === Phase.Travelling || ph === Phase.Queue || ph === Phase.Blocked) {
      this.stopWaiting(r);
      this.walkingAt(r, t, this.pos);
      this.routes.delete(r);
      crowd.teleport(agent, { x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! });
      crowd.setGoal(agent, { x: this.dest[r * 3]!, y: this.dest[r * 3 + 1]!, z: this.dest[r * 3 + 2]! });
      this.phase[r] = Phase.Travelling;
      this.insideSince[r] = -1;
      return;
    }
    crowd.teleport(agent, { x: this.here[r * 3]!, y: this.here[r * 3 + 1]!, z: this.here[r * 3 + 2]! });
  }

  /** The place a record is in, settled (seated, standing at a spot, or about the place), or null. */
  settledIn(r: number): string | null {
    const ph = this.phase[r];
    if (ph !== Phase.AtSlot && ph !== Phase.AtPlace && ph !== Phase.WaitSlot) return null;
    const bi = this.block[r]!;
    if (bi < 0) return null;
    return this.act(r, this.records[r]!.schedule!.blocks[bi]!).place;
  }

  /** The place a record's current block has them in (wherever they are now), or null. */
  currentPlace(r: number): string | null {
    const bi = this.block[r]!;
    if (bi < 0 || !this.records[r]!.schedule) return null;
    return this.act(r, this.records[r]!.schedule!.blocks[bi]!).place;
  }

  /** What a record's current block is called (its plan step's label, 'at work'), or ''. */
  labelOf(r: number): string {
    const bi = this.block[r]!;
    const sch = this.records[r]!.schedule;
    return bi < 0 || !sch ? '' : (sch.blocks[bi]!.label ?? '');
  }

  /** True while a record is at its slot (seated, or standing at a post). */
  atSlot(r: number): boolean {
    return this.phase[r] === Phase.AtSlot;
  }

  /** True while a record is on an errand. */
  onErrand(r: number): boolean {
    return this.phase[r] === Phase.Errand || this.phase[r] === Phase.ErrandAct;
  }

  /**
   * Sends a record with a body on a short errand: it gets up if seated, walks to `spot`, spends a
   * second there, runs `done`, and goes back to what it was doing (its seat is kept for it).
   * Returns false if it can't go now (no body, travelling, already on an errand).
   */
  startErrand(r: number, agent: number, spot: Vec3, t: number, crowd: CrowdBackend, done: () => void): boolean {
    if (agent < 0 || !this.settledIn(r)) return false;
    crowd.unpin(agent);
    this.leaveSlot(r); // the reservation stays, so nobody takes the seat meanwhile
    this.errandSpot.set([spot.x, spot.y, spot.z], r * 3);
    this.errandDone.set(r, done);
    crowd.setGoal(agent, spot);
    this.phase[r] = Phase.Errand;
    this.errandUntil[r] = t + 60; // give up after a minute if the spot can't be reached
    return true;
  }

  /**
   * Takes a record out of its schedule: it walks to `spot` and stands there facing `yaw`, solid
   * (people go round it, or ask it to move), until `release`. Its schedule carries on underneath:
   * the bell still goes, and it will be late. Its seat stays reserved for it. Returns false if
   * it has no body. Losing its body releases it (it carries on abstractly).
   */
  hold(r: number, agent: number, spot: Vec3, yaw: number, crowd: CrowdBackend): boolean {
    if (agent < 0 || !this.records[r]!.schedule) return false;
    this.stopWaiting(r);
    this.stopLeaving(r);
    this.errandDone.delete(r);
    if (this.useIdx[r]! >= 0 && this.block[r]! >= 0) this.endUse(r, this.act(r, this.records[r]!.schedule!.blocks[this.block[r]!]!).place);
    crowd.unpin(agent);
    this.leaveSlot(r);
    this.holdSpot.set([spot.x, spot.y, spot.z, yaw], r * 4);
    crowd.setGoal(agent, spot);
    this.phase[r] = Phase.Held;
    return true;
  }

  /** True while a record is held (see hold). */
  isHeld(r: number): boolean {
    return this.phase[r] === Phase.Held;
  }

  /** Moves a held record's spot (making room, say); it steps across to it. */
  moveHold(r: number, agent: number, spot: Vec3, crowd: CrowdBackend): void {
    if (this.phase[r] !== Phase.Held) return;
    this.holdSpot[r * 4] = spot.x;
    this.holdSpot[r * 4 + 1] = spot.y;
    this.holdSpot[r * 4 + 2] = spot.z;
    if (agent < 0) return;
    crowd.unpin(agent);
    crowd.setGoal(agent, spot);
  }

  /** Turns a held record to face `yaw` on its spot (from the next time it stands there). */
  holdYaw(r: number, yaw: number): void {
    if (this.phase[r] === Phase.Held) this.holdSpot[r * 4 + 3] = yaw;
  }

  /** Ends a hold: the record goes back to its schedule at once (to its current block). */
  release(r: number, agent: number, t: number, crowd: CrowdBackend): void {
    if (this.phase[r] !== Phase.Held) return;
    if (agent >= 0) crowd.unpin(agent);
    if (this.block[r]! < 0) {
      this.phase[r] = Phase.Free;
      return;
    }
    this.phase[r] = Phase.Waiting;
    this.departAt[r] = t;
  }

  /**
   * When a record on its way somewhere on its schedule (walking, in a queue or held up) is due
   * there (the destination into `out`), or NaN when it isn't on its way anywhere (settled, held,
   * on an errand). Due is the block's start for someone who left ahead of it, or when they'd have
   * got there at their own pace for someone who left when it began (see setDue).
   */
  tripOf(r: number, out: Float64Array): number {
    const ph = this.phase[r];
    if (ph !== Phase.Travelling && ph !== Phase.Queue && ph !== Phase.Blocked) return NaN;
    const bi = this.block[r]!;
    const sch = this.records[r]!.schedule;
    if (bi < 0 || !sch) return NaN;
    out[0] = this.dest[r * 3]!;
    out[1] = this.dest[r * 3 + 1]!;
    out[2] = this.dest[r * 3 + 2]!;
    const due = this.due[r]!;
    return Number.isNaN(due) ? sch.blocks[bi]!.start : due;
  }

  /** True if record r is walking to its next place (not in a queue, not held up, not there). */
  isWalking(r: number): boolean {
    return this.phase[r] === Phase.Travelling;
  }

  /** The destination of a travelling record (true), or false when it isn't travelling. */
  destinationOf(r: number, out: Float64Array): boolean {
    const ph = this.phase[r];
    if (ph !== Phase.Travelling && ph !== Phase.Queue && ph !== Phase.WaitSlot && ph !== Phase.Blocked) return false;
    out[0] = this.dest[r * 3]!;
    out[1] = this.dest[r * 3 + 1]!;
    out[2] = this.dest[r * 3 + 2]!;
    return true;
  }

  /** Takes a record's body out of the world; the record carries on abstractly. */
  dematerialize(r: number, agent: number, t: number, crowd: CrowdBackend): void {
    if (this.phase[r] === Phase.Held) this.release(r, agent, t, crowd);
    crowd.position(agent, this.pos);
    this.here[r * 3] = this.pos[0]!;
    this.here[r * 3 + 1] = this.pos[1]!;
    this.here[r * 3 + 2] = this.pos[2]!;
    this.stopLeaving(r); // bodiless records don't hold doors up
    if (this.phase[r] === Phase.Using) crowd.unpin(agent); // the record finishes with it abstractly
    this.stopWaiting(r);
    if (this.phase[r] === Phase.Travelling || this.phase[r] === Phase.Queue || this.phase[r] === Phase.Blocked) {
      this.phase[r] = Phase.Travelling;
      this.planAbstract(r, t);
    }
    crowd.setActive?.(agent, false);
  }

  private arrive(r: number, agent: number, block: ScheduleBlock, t: number, crowd: CrowdBackend): void {
    const pid = this.slotPlace[r];
    const activity = this.act(r, block);
    this.settledAt(r, activity.place);
    if (activity.mode !== 'wander' && pid) {
      const slot = this.places.get(pid)!.slots[this.slotIndex[r]!]!;
      crowd.position(agent, this.pos);
      const d = Math.hypot(this.pos[0]! - slot.position.x, this.pos[2]! - slot.position.z);
      if (d < APPROACH_RADIUS && Math.abs(this.pos[1]! - slot.position.y) < 1) {
        if (this.takeSlot(r, agent, activity.mode === 'seat', crowd)) this.phase[r] = Phase.AtSlot;
        else {
          this.phase[r] = Phase.WaitSlot;
          this.waitSince[r] = t;
        }
        return;
      }
      if (this.retries[r]! < 3) {
        this.retries[r] = this.retries[r]! + 1;
        crowd.setGoal(agent, slot.position);
        return;
      }
      this.releaseSlot(r); // can't reach it: wander in the place instead
    }
    this.phase[r] = Phase.AtPlace;
    this.moveAt[r] = t + this.rng.range(3, 12);
  }

  /**
   * Inside the reserved slot's approach radius: close enough for the enter transition (sitting
   * down, stepping into place) to take over, so the last metre never depends on steering
   * through a packed row.
   */
  private nearSlot(r: number, agent: number, crowd: CrowdBackend): boolean {
    const pid = this.slotPlace[r];
    if (!pid) return false;
    const slot = this.places.get(pid)!.slots[this.slotIndex[r]!]!;
    crowd.position(agent, this.pos);
    const dx = this.pos[0]! - slot.position.x;
    const dz = this.pos[2]! - slot.position.z;
    return dx * dx + dz * dz < APPROACH_RADIUS * APPROACH_RADIUS && Math.abs(this.pos[1]! - slot.position.y) < 1;
  }

  /** Advances every scheduled NPC. `agentOf(r)` maps a record index to its body (or -1). */
  step(t: number, crowd: CrowdBackend, agentOf: (r: number) => number): ScheduleStats {
    const stats: ScheduleStats = { scheduled: 0, atSlot: 0, atPlace: 0, travelling: 0, waiting: 0, late: 0 };
    const recs = this.records;
    this.countOutflow(crowd, agentOf);
    this.updateTraffic(crowd, agentOf);
    for (let r = 0; r < recs.length; r++) {
      const rec = recs[r]!;
      const sch = rec.schedule;
      if (!sch) continue;
      const agent = agentOf(r);
      stats.scheduled++;
      const bi = blockAt(sch.blocks, t);
      if (bi !== this.block[r]) {
        const held = this.phase[r] === Phase.Held;
        if (this.useIdx[r]! >= 0) this.endUse(r, this.block[r]! >= 0 ? this.act(r, sch.blocks[this.block[r]!]!).place : undefined);
        this.block[r] = bi;
        this.override[r] = null;
        this.stopWaiting(r);
        this.errandDone.delete(r);
        if (this.phase[r] !== Phase.AtSlot) this.stopLeaving(r);
        // The old block's slot can be claimed by its next user now; we stay on it until we go.
        this.releaseSlot(r);
        if (bi < 0) {
          this.phase[r] = Phase.Free;
        } else {
          const [lo, hi] = rec.departure;
          this.phase[r] = Phase.Waiting;
          // Friends leave together: one delay per group, and a second or two each to gather
          // (departureDelay gives the same; written out here so the sum's rounding is as it was).
          const who = rec.group !== undefined ? 1_000_000 + rec.group : rec.id;
          this.departAt[r] = t + lo + hash01(who, bi) * (hi - lo) + (rec.group !== undefined ? hash01(rec.id, bi + 7919) * 2 : 0);
        }
        if (held) this.phase[r] = Phase.Held; // still held: it sets off when released
      }
      if (bi < 0) continue;
      const block = sch.blocks[bi]!;
      const activity = this.act(r, block);
      // Late: still on the way to a seat or spot after the block has started.
      const late = activity.mode !== 'wander' && this.slotPlace[r] !== null && t > block.start;
      if (agent < 0) {
        this.stepAbstract(r, block, t, late, stats);
        continue;
      }
      switch (this.phase[r]) {
        case Phase.Waiting:
          stats.waiting++;
          if (t >= this.departAt[r]!) {
            if (this.mayGo(r)) this.depart(r, agent, block, t, crowd);
            else this.departAt[r] = t + 0.5;
          }
          break;
        case Phase.Travelling: {
          stats.travelling++;
          if (late) stats.late++;
          if (crowd.isPinned(agent)) break; // still getting up
          crowd.position(agent, this.pos);
          const x = this.pos[0]!, y = this.pos[1]!, z = this.pos[2]!;
          const lk = this.leaving[r]!;
          if (lk >= 0 && !ScheduleSystem.inside(this.placeList[lk]!, x, y, z, 0.3)) this.stopLeaving(r);
          // Heading for a spot rather than a slot: settle once inside the place for a while.
          if (!this.slotPlace[r]) {
            const dest = this.places.get(activity.place)!;
            if (ScheduleSystem.inside(dest, x, y, z, 0)) {
              if (this.insideSince[r]! < 0) this.insideSince[r] = t;
              // (Somewhere hidden: there as soon as they're in; they're about to vanish.)
              else if (t - this.insideSince[r]! > SETTLE_SECONDS || dest.hidden) {
                crowd.stop(agent);
                this.phase[r] = Phase.AtPlace;
                this.settledAt(r, activity.place);
                this.moveAt[r] = t + this.rng.range(3, 12);
                break;
              }
            } else this.insideSince[r] = -1;
          }
          // Let them out first: a doorway with people streaming out of it, seen as you come up
          // to it, means stand aside nearby and wait. Only once out of the place you're leaving
          // yourself, so two groups swapping rooms never wait on each other.
          if (activity.mode !== 'wander' && this.leaving[r]! < 0) {
            const pk = this.placeIndex.get(activity.place)!;
            const place = this.placeList[pk]!;
            const dd = Math.hypot(x - this.doorPt[pk * 2]!, z - this.doorPt[pk * 2 + 1]!);
            if (
              this.outflow[pk]! >= WAIT_PARAMS.busy &&
              dd < WAIT_PARAMS.approach &&
              Math.abs(y - place.min.y) < 1.5 &&
              !ScheduleSystem.inside(place, x, y, z, 0) &&
              this.startWaiting(r, pk, agent, x, y, z, t, crowd)
            ) {
              this.phase[r] = Phase.Queue;
              this.waitSince[r] = t;
              break;
            }
          }
          if (crowd.isIdle(agent) && crowd.destinationUnreachable?.(agent)) {
            this.phase[r] = Phase.Blocked;
            this.waitSince[r] = t + BLOCKED_RETRY_SECONDS; // reused as the retry time
            this.stopWaiting(r);
            // Near a place that can't be got into (its door locked): wait about near its doorway.
            if (activity.mode !== 'wander') {
              const pk = this.placeIndex.get(activity.place)!;
              const place = this.placeList[pk]!;
              if (Math.hypot(x - this.doorPt[pk * 2]!, z - this.doorPt[pk * 2 + 1]!) < WAIT_PARAMS.approach && Math.abs(y - place.min.y) < 1.5) {
                this.startWaiting(r, pk, agent, x, y, z, t, crowd);
              }
            }
            break;
          }
          if (crowd.isIdle(agent) || this.nearSlot(r, agent, crowd)) this.arrive(r, agent, block, t, crowd);
          break;
        }
        case Phase.Blocked:
          stats.travelling++;
          if (late) stats.late++;
          this.keepWaiting(r, agent, t, crowd);
          if (t >= this.waitSince[r]!) {
            const goal = { x: this.dest[r * 3]!, y: this.dest[r * 3 + 1]!, z: this.dest[r * 3 + 2]! };
            // Look before leaving the spot: still no way through, and already about as close as
            // one can get, means keep waiting.
            if (this.paths) {
              crowd.position(agent, this.pos);
              const n = this.paths({ x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! }, goal, this.cornerBuf, ROUTE_CORNERS);
              const e = (Math.abs(n) - 1) * 3;
              if (n < 0 && Math.hypot(this.cornerBuf[e]! - this.pos[0]!, this.cornerBuf[e + 2]! - this.pos[2]!) < BLOCKED_NEAR) {
                this.waitSince[r] = t + BLOCKED_RETRY_SECONDS;
                break;
              }
            }
            this.stopWaiting(r);
            crowd.setGoal(agent, goal);
            this.phase[r] = Phase.Travelling;
          }
          break;
        case Phase.Queue: {
          // Waiting near the doorway for the people coming out: in when it looks clear to them.
          stats.travelling++;
          if (late) stats.late++;
          const pk = this.placeIndex.get(activity.place)!;
          // Impatience: the longer they've waited, the more people still coming out they'll put up with.
          const waited = Math.max(0, t - this.waitSince[r]!);
          if (this.outflow[pk]! <= this.patience(r) + Math.floor(waited / WAIT_PARAMS.impatience)) {
            if (this.goAt[r] === Infinity) this.goAt[r] = t + this.rng.range(WAIT_PARAMS.react[0], WAIT_PARAMS.react[1]);
            if (t >= this.goAt[r]!) {
              const pid = this.slotPlace[r];
              this.stopWaiting(r);
              crowd.setGoal(agent, pid ? this.places.get(pid)!.slots[this.slotIndex[r]!]!.position : this.randomSpot(this.placeList[pk]!));
              this.phase[r] = Phase.Travelling;
              this.insideSince[r] = -1;
            }
          } else {
            this.goAt[r] = Infinity;
            this.keepWaiting(r, agent, t, crowd);
          }
          break;
        }
        case Phase.AtPlace: {
          stats.atPlace++;
          // Hanging about with friends: follow the group's anchor (see hangAbout).
          if (activity.mode === 'wander' && this.hangAbout(r, agent, activity.place, t, crowd, agentOf)) break;
          if (t >= this.moveAt[r]! && crowd.isIdle(agent)) {
            const place = this.places.get(activity.place);
            if (!place) break;
            if (t - this.useUntil[r]! > USE_COOLDOWN && this.rng.next() < USE_CHANCE) {
              crowd.position(agent, this.pos);
              const k = this.pickUse(r, place, this.pos[0]!, this.pos[1]!, this.pos[2]!);
              if (k >= 0) {
                crowd.setGoal(agent, place.slots[k]!.position);
                this.phase[r] = Phase.Using;
                this.useUntil[r] = -1;
                this.moveAt[r] = t + USE_GIVE_UP;
                break;
              }
            }
            const spot = this.randomSpot(place);
            crowd.setGoal(agent, spot);
            this.moveAt[r] = t + this.rng.range(6, 25);
            // The anchor of a group: the others gather round where it goes.
            const g = this.records[r]!.group;
            if (g !== undefined) {
              this.groupSpot.set(g, spot);
              this.groupVer.set(g, (this.groupVer.get(g) ?? 0) + 1);
            }
          }
          break;
        }
        case Phase.Using: {
          stats.atPlace++;
          const place = this.places.get(activity.place)!;
          const slot = place.slots[this.useIdx[r]!];
          if (!slot) {
            this.phase[r] = Phase.AtPlace;
            break;
          }
          if (this.useUntil[r]! < 0) {
            // On the way: start using it on arrival; give up if it takes too long.
            crowd.position(agent, this.pos);
            const near = Math.hypot(this.pos[0]! - slot.position.x, this.pos[2]! - slot.position.z) < 0.8;
            if (near || (crowd.isIdle(agent) && Math.hypot(this.pos[0]! - slot.position.x, this.pos[2]! - slot.position.z) < APPROACH_RADIUS)) {
              crowd.pin(agent, slot.position, slot.yaw, false);
              this.useUntil[r] = t + this.rng.range(slot.use![0], slot.use![1]);
            } else if (t > this.moveAt[r]! || crowd.isIdle(agent)) {
              this.endUse(r, place.id);
              this.useUntil[r] = t; // counts as a use, for the cool-down
              this.phase[r] = Phase.AtPlace;
              this.moveAt[r] = t + this.rng.range(2, 6);
            }
          } else if (t >= this.useUntil[r]!) {
            crowd.unpin(agent);
            this.endUse(r, place.id);
            this.phase[r] = Phase.AtPlace;
            this.moveAt[r] = t + this.rng.range(1, 4);
          }
          break;
        }
        case Phase.AtSlot:
          stats.atSlot++;
          break;
        case Phase.Held: {
          stats.travelling++;
          if (late) stats.late++;
          if (crowd.isPinned(agent)) break; // standing there (or still getting up)
          crowd.position(agent, this.pos);
          const o = r * 4;
          const hx = this.holdSpot[o]!, hy = this.holdSpot[o + 1]!, hz = this.holdSpot[o + 2]!;
          const d = Math.hypot(this.pos[0]! - hx, this.pos[2]! - hz);
          // There: stand on the spot. Can't get there, or nearly there and held up in the
          // crowd: stand where they got to.
          const stuck = d < 1.0 && (crowd.heldTime?.(agent) ?? 0) > 3;
          if (d < 0.6) crowd.pin(agent, { x: hx, y: hy, z: hz }, this.holdSpot[o + 3]!, false);
          else if (crowd.isIdle(agent) || stuck) crowd.pin(agent, { x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! }, this.holdSpot[o + 3]!, false);
          if (crowd.isPinned(agent)) crowd.standStill?.(agent); // in everyone's way, from either side
          break;
        }
        case Phase.Errand: {
          stats.atPlace++;
          if (crowd.isPinned(agent)) break; // still getting up
          crowd.position(agent, this.pos);
          const ex = this.errandSpot[r * 3]!, ez = this.errandSpot[r * 3 + 2]!;
          const near = Math.hypot(this.pos[0]! - ex, this.pos[2]! - ez) < 0.9;
          if (near || crowd.isIdle(agent) || t > this.errandUntil[r]!) {
            crowd.stop(agent);
            this.phase[r] = Phase.ErrandAct;
            this.errandUntil[r] = t + ERRAND_ACT_SECONDS;
            crowd.lookAt?.(agent, ex, ez, ERRAND_ACT_SECONDS + 0.5);
          }
          break;
        }
        case Phase.ErrandAct:
          stats.atPlace++;
          if (t >= this.errandUntil[r]!) {
            const done = this.errandDone.get(r);
            this.errandDone.delete(r);
            done?.();
            // Back to the activity: its reserved slot, or the place.
            const pid = this.slotPlace[r];
            if (pid) {
              crowd.setGoal(agent, this.places.get(pid)!.slots[this.slotIndex[r]!]!.position);
              this.phase[r] = Phase.Travelling;
              this.insideSince[r] = -1;
            } else {
              this.phase[r] = Phase.AtPlace;
              this.moveAt[r] = t + this.rng.range(2, 6);
            }
          }
          break;
        case Phase.WaitSlot:
          stats.travelling++;
          if (late) stats.late++;
          if (this.takeSlot(r, agent, activity.mode === 'seat', crowd)) this.phase[r] = Phase.AtSlot;
          else if (t - this.waitSince[r]! > SLOT_WAIT_LIMIT) {
            // Still taken: give up on it and use the place freely instead.
            this.releaseSlot(r);
            this.phase[r] = Phase.AtPlace;
            this.moveAt[r] = t;
          }
          break;
      }
    }
    return stats;
  }

  /** One tick for a record without a body. */
  private stepAbstract(r: number, block: ScheduleBlock, t: number, late: boolean, stats: ScheduleStats): void {
    switch (this.phase[r]) {
      case Phase.Errand:
      case Phase.ErrandAct: {
        // Lost its body mid-errand: the errand completes, and it is back where it was.
        stats.atPlace++;
        const done = this.errandDone.get(r);
        this.errandDone.delete(r);
        done?.();
        if (this.slotPlace[r] && this.occupy(r)) this.phase[r] = Phase.AtSlot;
        else this.phase[r] = Phase.AtPlace;
        break;
      }
      case Phase.Waiting:
        stats.waiting++;
        if (t >= this.departAt[r]!) {
          if (this.mayGo(r)) this.departAbstract(r, block, t);
          else this.departAt[r] = t + 0.5;
        }
        break;
      case Phase.Travelling:
      case Phase.Queue:
      case Phase.Blocked:
        stats.travelling++;
        if (late) stats.late++;
        if (t >= this.arriveAt[r]!) this.arriveAbstract(r, block, t);
        break;
      case Phase.Using:
        // Lost its body while using something: done with it.
        this.endUse(r, this.act(r, block).place);
        this.phase[r] = Phase.AtPlace;
        stats.atPlace++;
        break;
      case Phase.AtPlace:
        stats.atPlace++;
        break;
      case Phase.AtSlot:
        stats.atSlot++;
        break;
      case Phase.WaitSlot:
        stats.travelling++;
        if (late) stats.late++;
        if (this.occupy(r)) this.phase[r] = Phase.AtSlot;
        else if (t - this.waitSince[r]! > SLOT_WAIT_LIMIT) {
          this.releaseSlot(r);
          this.phase[r] = Phase.AtPlace;
          this.moveAt[r] = t;
        }
        break;
    }
  }

  /**
   * Puts every scheduled NPC where its schedule says it should be at time `t`, instantly:
   * seated in its seat, standing at its spot, or somewhere in its wander place. Used when the
   * clock jumps (loading a save, skipping ahead).
   */
  /**
   * Settles record r between `prev` and `block` (index bi) at time t, as if the day had run: still
   * in prev's place if they wouldn't have left yet (waiting to go), or part-way along the route
   * they'd have taken, walking on (or travelling abstractly, without a body). Returns false if
   * they'd have arrived by now: then they're settled at the block's place as usual.
   */
  private settleBetween(r: number, prev: ScheduleBlock, block: ScheduleBlock, bi: number, t: number, crowd: CrowdBackend, agent: number): boolean {
    const rec = this.records[r]!;
    const from = this.places.get(prev.activity.place);
    if (!from) return false;
    const [lo, hi] = rec.departure;
    const who = rec.group !== undefined ? 1_000_000 + rec.group : rec.id;
    const leaveAt = prev.end + lo + hash01(who, bi) * (hi - lo);
    if (t < leaveAt) {
      // Not gone yet: where they were (in their seat), about to leave, as at a block change.
      this.settleInto(r, prev.activity, t, crowd, agent);
      this.releaseSlot(r);
      this.override[r] = null;
      this.phase[r] = Phase.Waiting;
      this.departAt[r] = leaveAt;
      return true;
    }
    this.setHere(r, this.randomSpot(from));
    this.inHidden[r] = -1;
    const goal = this.target(r, this.act(r, block));
    this.dest.set([goal.x, goal.y, goal.z], r * 3);
    this.planAbstract(r, leaveAt);
    if (t >= this.arriveAt[r]!) {
      // There by now.
      this.routes.delete(r);
      this.releaseSlot(r);
      return false;
    }
    this.walkingAt(r, t, this.pos);
    const at = { x: this.pos[0]!, y: this.pos[1]!, z: this.pos[2]! };
    this.phase[r] = Phase.Travelling;
    this.retries[r] = 0;
    if (agent >= 0) {
      // With a body: put it on the route and let it walk the rest.
      this.routes.delete(r);
      this.setHere(r, at);
      crowd.teleport(agent, at);
      crowd.setPose(agent, 0);
      crowd.setGoal(agent, goal);
    }
    return true;
  }

  settle(t: number, crowd: CrowdBackend, agentOf: (r: number) => number): void {
    this.leavers.fill(0);
    this.leaving.fill(-1);
    this.routes.clear();
    for (const occ of this.reserved.values()) occ.fill(-1);
    for (const occ of this.occupant.values()) occ.fill(-1);
    const recs = this.records;
    for (let r = 0; r < recs.length; r++) {
      const sch = recs[r]!.schedule;
      const agent = agentOf(r);
      if (!sch) continue;
      this.slotPlace[r] = null;
      this.slotIndex[r] = -1;
      this.onPlace[r] = null;
      this.onIndex[r] = -1;
      this.useIdx[r] = -1;
      this.inHidden[r] = -1;
      this.outAt[r] = -Infinity;
      if (agent >= 0 && this.phase[r] === Phase.Using) crowd.unpin(agent);
      this.stopWaiting(r);
      const bi = blockAt(sch.blocks, t);
      this.block[r] = bi;
      if (bi < 0) {
        this.phase[r] = Phase.Free;
        continue;
      }
      const block = sch.blocks[bi]!;
      this.override[r] = null;
      this.insideSince[r] = -1;
      // In the gap a plan leaves for the walk to the next block: still at the last place, or on
      // the way, as if the day had run. (A block's start is when they're due; once it has
      // started, they're there, as with a fixed timetable whose blocks follow on.)
      if (bi > 0 && t < block.start && this.settleBetween(r, sch.blocks[bi - 1]!, block, bi, t, crowd, agent)) continue;
      // Otherwise (before the first block, or already there): at the block's place, settled.
      this.settleInto(r, block.activity, t, crowd, agent);
    }
    // Nobody indoors out of sight keeps a body.
    for (let r = 0; r < recs.length; r++) {
      const agent = agentOf(r);
      if (agent >= 0 && this.indoors(r)) {
        crowd.unpin(agent);
        crowd.setActive?.(agent, false);
      }
    }
  }

  /** Puts a record at an activity's place, in its slot if one is free (or the fallback's), settled. */
  private settleInto(r: number, first: Activity, t: number, crowd: CrowdBackend, agent: number): void {
    // No slot free: try the activity's fallback, as a departure would.
    let activity = first;
    let seated = false;
    while (activity.mode !== 'wander') {
      const place = this.places.get(activity.place);
      const slot = place ? this.reserveSlot(r, place, activity) : null;
      if (slot) {
        if (!this.occupy(r)) {
          // Someone is still on it, about to go (a jump into the gap between their blocks):
          // wait beside it and take it when it frees, as on arriving.
          const near = this.besideSlot(r, slot.position);
          this.setHere(r, near);
          if (agent >= 0) {
            crowd.teleport(agent, near);
            crowd.setPose(agent, 0);
          }
          this.phase[r] = Phase.WaitSlot;
          this.waitSince[r] = t;
          this.settledAt(r, activity.place);
          return;
        }
        const sit = activity.mode === 'seat' && slot.kind === 'seat';
        this.setHere(r, slot.position);
        if (agent >= 0) {
          crowd.teleport(agent, slot.position);
          this.pinTo(r, agent, sit, crowd);
          crowd.setPose(agent, sit ? 1 : 0);
        }
        this.phase[r] = Phase.AtSlot;
        this.settledAt(r, activity.place);
        seated = true;
        break;
      }
      if (!activity.fallback) break;
      activity = activity.fallback;
      this.override[r] = activity;
    }
    if (seated) return;
    const place = this.places.get(activity.place);
    if (!place) return;
    const spot = this.randomSpot(place);
    this.setHere(r, spot);
    if (agent >= 0) crowd.teleport(agent, spot);
    this.phase[r] = Phase.AtPlace;
    this.settledAt(r, activity.place);
    this.moveAt[r] = t + this.rng.range(1, 10);
  }
}
