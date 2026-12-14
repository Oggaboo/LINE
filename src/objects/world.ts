/**
 * World objects the simulation owns: doors and light switches.
 *
 * Doors are open, closed or locked:
 *  - open: people walk through.
 *  - closed: people walk through too, opening it as they reach it (a short hesitation for the
 *    handle); it swings shut a few seconds after the last person.
 *  - locked: cut out of route planning (navmesh flags), with a temporary wall across the opening.
 *    Routes through it are replanned when it locks; anyone who can't reach their destination
 *    any more waits as close as they can get and tries again every few seconds.
 *
 * Light switches control a place's lights. If people with a restoring role (say, the person in
 * charge of a room) are settled in a place whose lights go off, one of them walks to the switch,
 * turns the lights back on, and returns to what they were doing.
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { CrowdBackend } from '../crowd/types';
import { setDoorLocked, type NavWorld } from '../nav/navmesh';
import type { NpcRecord } from '../population/records';
import type { ScheduleSystem } from '../population/schedule';
import type { DoorDef, DoorState, MapDef, SwitchDef } from '../world/map';

export const DOOR_PARAMS = {
  /** People (or the player) within this distance of a closed door open it (metres). */
  openRadius: 1.4,
  /** A closed door swings shut this long after the last person (seconds). */
  closeAfter: 3,
  /** Opening/closing speed (fraction of fully open per second). */
  swingSpeed: 2.5,
  /** How long someone hesitates at a shut door to open it (seconds). */
  handleSeconds: 0.5,
  /** Someone who can't get past a locked door waits this far from it (metres, past the frame). */
  waitOffset: 0.9,
};

export const LIGHT_PARAMS = {
  /** Delay before someone reacts to the lights going off (seconds, random in range). */
  reaction: [3, 7] as [number, number],
  /** Give up on an errand that hasn't finished after this long, and try again. */
  errandTimeout: 90,
};

const STATE_CODE: Record<DoorState, number> = { open: 0, closed: 1, locked: 2 };

/** Grid cell size for finding the doors near a line of sight (metres). */
const SIGHT_CELL = 6;
const cell = (v: number) => Math.floor(v / SIGHT_CELL);
const cellKey = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);

/** True if segment a (ax0, az0)-(ax1, az1) properly crosses segment b (touching at an end counts). */
function segmentsCross(ax0: number, az0: number, ax1: number, az1: number, bx0: number, bz0: number, bx1: number, bz1: number): boolean {
  const dax = ax1 - ax0;
  const daz = az1 - az0;
  const dbx = bx1 - bx0;
  const dbz = bz1 - bz0;
  const den = dax * dbz - daz * dbx;
  if (den === 0) return false; // parallel: a line along a leaf isn't hidden by its edge
  const sx = bx0 - ax0;
  const sz = bz0 - az0;
  const t = (sx * dbz - sz * dbx) / den;
  const u = (sx * daz - sz * dax) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

export class WorldObjects {
  readonly doors: DoorDef[];
  readonly doorState: DoorState[];
  /** How open each door is, 0 shut .. 1 fully open. */
  readonly doorOpen: Float32Array;
  readonly switches: SwitchDef[];
  readonly lightOn: Uint8Array;
  /** Bumped whenever a door's state or a light changes. */
  version = 0;
  private lockedCount = 0;
  private readonly doorIndex = new Map<string, number>();
  private readonly switchIndex = new Map<string, number>();
  private readonly lastNear: Float64Array;
  private readonly reactAt: Float64Array;
  private readonly fixer: Int32Array;
  private readonly fixerSince: Float64Array;
  private readonly at = new Float64Array(3);
  /** Doors whose leaf can reach each grid cell (SIGHT_CELL m), for blocksSight. */
  private readonly sightGrid = new Map<number, number[]>();
  private readonly sightStamp: Uint32Array;
  private sightMark = 0;
  private readonly leaf = new Float64Array(4);

  constructor(
    map: MapDef,
    private readonly nav: NavWorld,
    private readonly rng: Rng,
  ) {
    this.doors = map.doors ?? [];
    this.doorState = this.doors.map((d) => d.state ?? 'open');
    this.lockedCount = this.doorState.filter((s) => s === 'locked').length;
    this.doorOpen = new Float32Array(this.doors.length).map((_, i) => (this.doorState[i] === 'open' ? 1 : 0));
    this.lastNear = new Float64Array(this.doors.length).fill(-1e9);
    this.doors.forEach((d, i) => this.doorIndex.set(d.id, i));
    this.switches = map.switches ?? [];
    this.lightOn = Uint8Array.from(this.switches, (s) => (s.on === false ? 0 : 1));
    this.switches.forEach((s, i) => this.switchIndex.set(s.id, i));
    this.reactAt = new Float64Array(this.switches.length).fill(Infinity);
    this.fixer = new Int32Array(this.switches.length).fill(-1);
    this.fixerSince = new Float64Array(this.switches.length);
    this.sightStamp = new Uint32Array(this.doors.length);
    this.doors.forEach((d, i) => {
      if (d.glass) return;
      // Every cell the leaf can reach: within a leaf's length of the hinge, whichever way it turns.
      const [hx, hz] = this.hinge(d);
      const r = d.width;
      for (let cx = cell(hx - r); cx <= cell(hx + r); cx++) {
        for (let cz = cell(hz - r); cz <= cell(hz + r); cz++) {
          const k = cellKey(cx, cz);
          const list = this.sightGrid.get(k);
          if (list) list.push(i);
          else this.sightGrid.set(k, [i]);
        }
      }
    });
  }

  /** Where a door's leaf is hinged (x, z): at one jamb, as the renderer draws it. */
  private hinge(d: DoorDef): [number, number] {
    return d.axis === 'x' ? [d.position.x - d.width / 2 + 0.02, d.position.z] : [d.position.x, d.position.z - d.width / 2 + 0.02];
  }

  /**
   * The leaf of door i as a segment (x0, z0, x1, z1) in `this.leaf`, at its current openness: a
   * swinging leaf turned up to 0.95 of a right angle from the hinge, a sliding one pulled into
   * the wall. The same geometry the renderer draws (src/render/world-objects.ts).
   */
  private leafAt(i: number): void {
    const d = this.doors[i]!;
    const open = this.doorOpen[i]!;
    const [hx, hz] = this.hinge(d);
    const w = d.width - 0.04;
    const base = d.axis === 'x' ? 0 : -Math.PI / 2;
    // A sliding leaf covers the doorway from the hinge side as far as it hasn't slid away.
    const len = d.slide ? w * (1 - 0.95 * open) : w;
    const turn = d.slide ? base : base + (d.swing ?? 1) * (d.axis === 'x' ? -1 : 1) * open * (Math.PI / 2) * 0.95;
    // A turn of r about the vertical takes the leaf's +x to (cos r, -sin r) in (x, z).
    const o = this.leaf;
    o[0] = hx;
    o[1] = hz;
    o[2] = hx + Math.cos(turn) * len;
    o[3] = hz - Math.sin(turn) * len;
  }

  /**
   * True if a door's leaf hides (bx, bz) from someone at (ax, ay, az): the line between them
   * crosses the leaf of a door on that floor, as it stands now (shut, swinging, or open against
   * the wall's normal). Glass doors hide nothing. Navmesh walls are the caller's business
   * (clearOfEdges); a doorway is floor in the navmesh whether its door is shut or not, so only
   * this sees a shut door.
   */
  blocksSight(ax: number, ay: number, az: number, bx: number, bz: number): boolean {
    if (this.sightGrid.size === 0) return false;
    const mark = ++this.sightMark;
    const x0 = cell(Math.min(ax, bx));
    const x1 = cell(Math.max(ax, bx));
    const z0 = cell(Math.min(az, bz));
    const z1 = cell(Math.max(az, bz));
    const o = this.leaf;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.sightGrid.get(cellKey(cx, cz));
        if (!list) continue;
        for (const i of list) {
          if (this.sightStamp[i] === mark) continue;
          this.sightStamp[i] = mark;
          const d = this.doors[i]!;
          if (Math.abs(d.position.y - ay) > 1.5) continue; // another floor
          this.leafAt(i);
          if (segmentsCross(ax, az, bx, bz, o[0]!, o[1]!, o[2]!, o[3]!)) return true;
        }
      }
    }
    return false;
  }

  door(id: string): number {
    return this.doorIndex.get(id) ?? -1;
  }

  /** Sets a door's state. Locking replans routes through it; returns false for unknown ids. */
  setDoor(id: string, state: DoorState, crowd: CrowdBackend): boolean {
    const i = this.door(id);
    if (i < 0) return false;
    const was = this.doorState[i]!;
    if (was === state) return true;
    this.doorState[i] = state;
    if ((was === 'locked') !== (state === 'locked')) {
      this.lockedCount += state === 'locked' ? 1 : -1;
      setDoorLocked(this.nav, id, state === 'locked');
      const d = this.doors[i]!;
      crowd.replanNear?.(d.position.x, d.position.y, d.position.z, d.width / 2 + 1);
      this.updateBlockers(crowd);
    }
    this.version++;
    return true;
  }

  /** Player use: open <-> closed (a locked door stays locked). */
  toggleDoor(id: string, crowd: CrowdBackend): void {
    const i = this.door(id);
    if (i < 0 || this.doorState[i] === 'locked') return;
    this.setDoor(id, this.doorState[i] === 'open' ? 'closed' : 'open', crowd);
  }

  /** Turns a place's lights on or off. */
  setLight(id: string, on: boolean, t: number): void {
    const i = this.switchIndex.get(id);
    if (i === undefined || !!this.lightOn[i] === on) return;
    this.lightOn[i] = on ? 1 : 0;
    this.reactAt[i] = on ? Infinity : t + this.rng.range(LIGHT_PARAMS.reaction[0], LIGHT_PARAMS.reaction[1]);
    this.fixer[i] = -1;
    this.version++;
  }

  hasLocked(): boolean {
    return this.lockedCount > 0;
  }

  /**
   * For a route from `from` to `to` that can't be completed: the locked doors that may be in the
   * way (on either end's floor, nearest first, at most four), each as the two points where
   * someone would wait, one on each side.
   */
  lockedApproaches(from: Vec3, to: Vec3): Array<[Vec3, Vec3]> {
    if (!this.lockedCount) return [];
    const out: Array<{ d: number; pair: [Vec3, Vec3] }> = [];
    this.doors.forEach((d, i) => {
      if (this.doorState[i] !== 'locked') return;
      const p = d.position;
      const dist = (q: Vec3) => (Math.abs(q.y - p.y) > 1.5 ? Infinity : Math.hypot(q.x - p.x, q.z - p.z));
      const dd = Math.min(dist(from), dist(to));
      if (dd === Infinity) return;
      const off = d.depth / 2 + DOOR_PARAMS.waitOffset;
      const [nx, nz] = d.axis === 'x' ? [0, 1] : [1, 0];
      out.push({
        d: dd,
        pair: [
          { x: p.x + nx * off, y: p.y, z: p.z + nz * off },
          { x: p.x - nx * off, y: p.y, z: p.z - nz * off },
        ],
      });
    });
    return out.sort((a, b) => a.d - b.d).slice(0, 4).map((o) => o.pair);
  }

  switchIdOf(i: number): string {
    return this.switches[i]!.id;
  }

  /** Temporary walls across locked doors, for the crowd. */
  private updateBlockers(crowd: CrowdBackend): void {
    if (!crowd.setBlockers) return;
    const segs: number[] = [];
    this.doors.forEach((d, i) => {
      if (this.doorState[i] !== 'locked') return;
      const h = d.width / 2;
      const { x, y, z } = d.position;
      if (d.axis === 'x') segs.push(x - h, y, z, x + h, y, z, 0, 1);
      else segs.push(x, y, z - h, x, y, z + h, 1, 0);
    });
    crowd.setBlockers(Float64Array.from(segs));
  }

  /** Re-applies navmesh flags and blockers (after a crowd backend switch). */
  attach(crowd: CrowdBackend): void {
    this.updateBlockers(crowd);
    // The crowd's own glances at the player don't see through a shut door either.
    crowd.setSightBlock?.((ax, ay, az, bx, bz) => this.blocksSight(ax, ay, az, bx, bz));
  }

  /**
   * One tick: doors swing for whoever is near them (NPCs pause at shut ones), and people with
   * a restoring role go and turn lights back on.
   */
  step(
    t: number,
    dt: number,
    crowd: CrowdBackend,
    schedules: ScheduleSystem | null,
    records: readonly NpcRecord[],
    agentOf: (r: number) => number,
    player: Vec3 | null,
  ): void {
    const P = DOOR_PARAMS;
    for (let i = 0; i < this.doors.length; i++) {
      const d = this.doors[i]!;
      const state = this.doorState[i]!;
      let target = state === 'open' ? 1 : 0;
      if (state === 'closed') {
        let near = false;
        const shut = this.doorOpen[i]! < 0.2;
        crowd.forEachNear?.(d.position.x, d.position.y, d.position.z, P.openRadius, (a) => {
          if (!this.goingThrough(d, a, crowd)) return;
          near = true;
          if (shut) crowd.pause?.(a, P.handleSeconds);
        });
        if (player && Math.hypot(player.x - d.position.x, player.z - d.position.z) < P.openRadius && Math.abs(player.y - d.position.y) < 1.5) near = true;
        if (near) this.lastNear[i] = t;
        if (t - this.lastNear[i]! < P.closeAfter) target = 1;
      }
      const o = this.doorOpen[i]!;
      if (o !== target) {
        const step = P.swingSpeed * dt;
        this.doorOpen[i] = target > o ? Math.min(target, o + step) : Math.max(target, o - step);
      }
    }

    if (!schedules) return;
    for (let s = 0; s < this.switches.length; s++) {
      if (this.lightOn[s] || t < this.reactAt[s]!) continue;
      const sw = this.switches[s]!;
      const roles = sw.restoreRoles ?? [];
      if (!roles.length) continue;
      const f = this.fixer[s]!;
      if (f >= 0) {
        // On the way; give up after a while (the errand may have been interrupted) and retry.
        if (t - this.fixerSince[s]! > LIGHT_PARAMS.errandTimeout) this.fixer[s] = -1;
        continue;
      }
      // The nearest person with a restoring role who is settled in that place.
      let best = -1;
      let bestD = Infinity;
      const pos = new Float64Array(3);
      for (let r = 0; r < records.length; r++) {
        if (!roles.includes(records[r]!.role) || schedules.settledIn(r) !== sw.place) continue;
        const a = agentOf(r);
        if (a < 0) continue;
        crowd.position(a, pos);
        const dd = Math.hypot(pos[0]! - sw.use.x, pos[2]! - sw.use.z);
        if (dd < bestD) {
          bestD = dd;
          best = r;
        }
      }
      if (best < 0) {
        this.reactAt[s] = t + 5; // nobody here to fix it; look again shortly
        continue;
      }
      const id = sw.id;
      if (schedules.startErrand(best, agentOf(best), sw.use, t, crowd, () => this.setLight(id, true, t))) {
        this.fixer[s] = best;
        this.fixerSince[s] = t;
      }
    }
  }

  /**
   * The nearest closed door (one that swings shut behind people) within `radius` of a point on
   * its storey: its index, with its middle and the unit normal across it into `out` (x, y, z, nx,
   * nz, half its width); -1 if none.
   */
  doorNear(x: number, y: number, z: number, radius: number, out: Float64Array): number {
    let best = -1;
    let bestD = radius;
    for (let i = 0; i < this.doors.length; i++) {
      const d = this.doors[i]!;
      if (this.doorState[i] !== 'closed' || Math.abs(d.position.y - y) > 1.5) continue;
      const dd = Math.hypot(d.position.x - x, d.position.z - z);
      if (dd > bestD) continue;
      bestD = dd;
      best = i;
    }
    if (best < 0) return -1;
    const d = this.doors[best]!;
    out[0] = d.position.x;
    out[1] = d.position.y;
    out[2] = d.position.z;
    // In a wall along x, it's crossed along z, and the other way about.
    out[3] = d.axis === 'x' ? 0 : 1;
    out[4] = d.axis === 'x' ? 1 : 0;
    out[5] = d.width / 2;
    return best;
  }

  /** Keeps shut door i open for `seconds` from `t` (someone holding it), as if someone were going through. */
  holdOpen(i: number, t: number, seconds: number): void {
    if (this.doorState[i] !== 'closed') return;
    this.lastNear[i] = Math.max(this.lastNear[i]!, t + seconds - DOOR_PARAMS.closeAfter);
  }

  /**
   * True if agent `a`, near door `d`, is going through it: in the doorway, or heading at it from
   * in front or behind. Not someone walking past along the wall (a front door on a pavement
   * doesn't open for everyone going by), nor someone standing about near it.
   */
  private goingThrough(d: DoorDef, a: number, crowd: CrowdBackend): boolean {
    if (!crowd.velocity) return true;
    crowd.position(a, this.at);
    const across = d.axis === 'x' ? this.at[2]! - d.position.z : this.at[0]! - d.position.x;
    const along = d.axis === 'x' ? this.at[0]! - d.position.x : this.at[2]! - d.position.z;
    if (Math.abs(along) > d.width / 2 + 0.5) return false;
    if (Math.abs(across) < 0.5) return true;
    crowd.velocity(a, this.at);
    const va = d.axis === 'x' ? this.at[2]! : this.at[0]!;
    const speed = Math.hypot(this.at[0]!, this.at[2]!);
    return speed > 0.1 && across * va < 0 && Math.abs(va) > 0.4 * speed;
  }

  /** Compact state for the renderer: per door (state code, openness), per switch (on). */
  snapshot(): { doors: Float32Array; lights: Uint8Array } {
    const doors = new Float32Array(this.doors.length * 2);
    for (let i = 0; i < this.doors.length; i++) {
      doors[i * 2] = STATE_CODE[this.doorState[i]!];
      doors[i * 2 + 1] = this.doorOpen[i]!;
    }
    return { doors, lights: this.lightOn.slice() };
  }
}
