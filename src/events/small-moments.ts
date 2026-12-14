/**
 * Small moments (docs/engine/small-moments.md): short, visible things that happen to people
 * going about their day. Someone trips at a kerb and catches themselves; drops their shopping,
 * and a passer-by helps or doesn't; runs because they're late; stops a stranger to ask the way
 * or for a photo; holds a door for the person behind.
 *
 * Each moment is an event type for the director (casting, reservations, the log), made from data
 * (`MomentDef`), so any map can have them. They are cast near the player, from people walking
 * by, and played out with bodies: the point is to be seen.
 *
 * Whether a stranger helps comes from the situation's rate for one passer-by on their own (Levine,
 * Norenzayan and Philbrick 2001 measured it in 23 cities; ours are estimates [E] inside their
 * cities' range), made smaller for each onlooker the more there are, by the bystander effect's
 * size in Fischer et al.'s meta-analysis (2011) for that many others. Each onlooker is a little
 * less likely to help, but with more of them someone more often does, as in observed public
 * events.
 *
 * `MomentPacer` (R12) decides when: a minute or two apart near the player, never constant, and
 * favouring what the player hasn't seen much of. How much they have seen of each kind of moment
 * is a score built from line of sight and distance while one plays out, fading over time.
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { CastContext, EventDirector, EventRun, EventType } from './director';
import type { Script } from './script';
import type { EventWorld } from './world';

/** What happens. */
export type MomentKind = 'trip' | 'drop' | 'late' | 'ask' | 'door';

/** One moment in the catalogue. */
export interface MomentDef {
  /** Its event type's id. */
  id: string;
  label: string;
  kind: MomentKind;
  /** How likely the pacer is to pick it, before what the player has seen of it (relative). */
  weight: number;
  /** Only outdoors (true) or only indoors (false); absent: anywhere. */
  outdoors?: boolean;
  /**
   * Only at these anchors (MapDef.anchors, and those every map has: see EventWorld.anchorNear):
   * whoever it happens to is within MomentParams.anchorRange of one. Absent: anywhere.
   */
  anchors?: readonly string[];
  /** 'drop': what they're carrying (CARRY ids, NpcRecord.carry): people carrying it are cast first. */
  carry?: readonly string[];
  /**
   * 'drop', 'trip': the chance that one passer-by on their own helps (picks things up, asks if
   * they're alright). Each onlooker's chance is smaller the more there are (see helpChance).
   */
  help?: number;
  /** 'ask': what's asked, and the chance the person asked stops to help. */
  ask?: 'way' | 'photo';
  agree?: number;
  /**
   * How long it takes (s): 'drop', picking things up alone (a helper halves it); 'trip', the look
   * round after; 'late', the run; 'ask', the answer or the photo; 'door', the shortest and longest
   * it's held (as long as the person behind takes to get there at a stroll, and a little more).
   */
  seconds: [number, number];
}

export interface MomentParams {
  /** Onlookers: people within this distance (m) who can see it look round. */
  watchRange: number;
  /** Helpers come from within this distance (m) (and can see it). */
  helpRange: number;
  /**
   * The bystander effect: how much less likely each onlooker is to help with 1, 2, 3, 4, and 5 or
   * more others about, as an effect size (Hedges' g; see helpChance).
   */
  bystander: readonly number[];
  /** At most this many help at once. */
  maxHelpers: number;
  /** A moment with anchors happens within this distance (m) of one. */
  anchorRange: number;
  /** Cast from people between these distances (m) from the player, in their line of sight. */
  castRange: [number, number];
  /** 'late': someone counts as late with less than this much time (s) to spare at their own pace. */
  lateSpare: number;
  /** 'door': the person behind is at most this far (m) from the door, and at least this far behind. */
  doorBehind: [number, number];
  /** 'ask': the person asked is coming towards the asker, between these distances (m). */
  askFrom: [number, number];
}

export const MOMENT_PARAMS: MomentParams = {
  watchRange: 8,
  helpRange: 5,
  // Fischer et al. 2011 (Psychol Bull 137:517), by number of other bystanders (newton's card): -0.12,
  // -0.21, -0.45, -0.38, -0.49. Not a fitted curve; kept from getting weaker with more people
  // (4 takes 3's -0.45).
  bystander: [-0.12, -0.21, -0.45, -0.45, -0.49],
  maxHelpers: 2,
  anchorRange: 3,
  castRange: [5, 25],
  lateSpare: 20,
  doorBehind: [1.5, 8],
  askFrom: [3, 9],
};

/**
 * The catalogue every map can use. Rates marked [E] are estimates, to be replaced by the
 * research cards' figures (Levine et al. 2001 by situation; requests for directions and photos).
 */
export const SMALL_MOMENTS: readonly MomentDef[] = [
  { id: 'trip-kerb', label: 'Trips at the kerb', kind: 'trip', weight: 1, outdoors: true, anchors: ['kerb'], help: 0.5, seconds: [1.5, 3] },
  { id: 'trip', label: 'Trips', kind: 'trip', weight: 0.5, help: 0.5, seconds: [1.5, 3] },
  { id: 'drop-shopping', label: 'Drops their shopping', kind: 'drop', weight: 1, carry: ['bag', 'box', 'flowers'], help: 0.5, seconds: [8, 14] },
  { id: 'drop-coffee', label: 'Drops their coffee', kind: 'drop', weight: 0.6, carry: ['coffee'], help: 0.2, seconds: [3, 6] },
  { id: 'late', label: 'Running late', kind: 'late', weight: 0.8, seconds: [8, 16] },
  { id: 'ask-way', label: 'Asks a stranger the way', kind: 'ask', weight: 1, ask: 'way', agree: 0.75, seconds: [5, 9] },
  { id: 'ask-photo', label: 'Asks a stranger for a photo', kind: 'ask', weight: 0.4, outdoors: true, ask: 'photo', agree: 0.6, seconds: [4, 7] },
  { id: 'hold-door', label: 'Holds a door', kind: 'door', weight: 1, seconds: [4, 12] },
];

/** Converts an effect size (Hedges' g) to a log odds ratio: π/√3 (Chinn 2000). */
const G_TO_LOG_ODDS = Math.PI / Math.sqrt(3);

/**
 * Each onlooker's chance to help, of n who can see it: the rate for one passer-by on their own
 * (`p1`), with its odds shifted by the bystander effect for the n − 1 others (`bystander`, an
 * effect size by how many; the last for that many or more). With p1 0.5, each one's chance is
 * about 0.45 with one other and 0.29 with five or more; the chance that anyone helps rises with
 * the crowd (0.69 with two), as observed in real public events (Philpot et al. 2020).
 */
export function helpChance(p1: number, n: number, bystander: readonly number[]): number {
  if (n <= 0) return 0;
  if (n === 1 || !bystander.length) return p1;
  const p = Math.min(0.999, Math.max(0.001, p1));
  const g = bystander[Math.min(n - 1, bystander.length) - 1]!;
  return 1 / (1 + Math.exp(-(Math.log(p / (1 - p)) + G_TO_LOG_ODDS * g)));
}

/** What the pacer asks for: a moment near this point (the player). */
export interface MomentRequest {
  near: Vec3;
}

/** Who a moment happens to, and with. */
export interface MomentCast {
  /** Whoever it happens to (trips, drops, runs, asks, holds the door). */
  who: number;
  /** The other person: the one asked, or the one behind at the door (-1: the player). */
  other: number;
  /** 'door': the door, its middle (x, y, z), the unit normal across it in the direction of travel, and its half width. */
  door?: { i: number; x: number; y: number; z: number; nx: number; nz: number; half: number };
  /** 'late': when they're due, and where. */
  due?: number;
}

const pos = new Float64Array(3);
const pos2 = new Float64Array(3);
const pos3 = new Float64Array(3);
const vel = new Float64Array(3);
const vel2 = new Float64Array(3);
const spot = new Float64Array(6);
const here = new Float64Array(3);

/** The event types for a catalogue (registered with the director; started by the pacer or on request). */
export function momentTypes(defs: readonly MomentDef[] = SMALL_MOMENTS, params: Partial<MomentParams> = {}): EventType<MomentCast>[] {
  const P = { ...MOMENT_PARAMS, ...params };
  return defs.map((def) => ({
    id: def.id,
    label: def.label,
    certainty: 'preventable',
    maxSeconds: 90,
    feed: true,
    player: def.kind === 'drop' ? [{ id: 'help', on: 'member', label: 'help pick it up' }] : undefined,
    cast: (w, ctx) => cast(w as EventWorld, ctx, def, P),
    members: (c) => (c.other >= 0 ? [c.who, c.other] : [c.who]),
    script: (w, run, c) => script(w as EventWorld, run, c, def, P),
  }));
}

// ---- Casting ----

/** Someone walking by on their way, free to be in it, in full detail, at a walking pace. */
function walker(w: EventWorld, ctx: CastContext, r: number): boolean {
  if (ctx.reserved(r) || w.isHeld(r) || (w.isCasual?.(r) ?? false) || !(w.walking?.(r) ?? false)) return false;
  if (w.detailed && !w.detailed(r)) return false;
  if (!w.velocityOf?.(r, vel)) return false;
  if (Math.hypot(vel[0]!, vel[2]!) <= 0.5) return false;
  // Not out in the road: a moment there would stop them in front of the cars.
  if (w.onCarriageway) {
    w.positionOf(r, here);
    if (w.onCarriageway(here[0]!, here[1]!, here[2]!)) return false;
  }
  return true;
}

function cast(w: EventWorld, ctx: CastContext, def: MomentDef, P: MomentParams): MomentCast | null {
  const near = (ctx.request as MomentRequest | undefined)?.near ?? w.viewer;
  if (!near) return null;
  // Everyone walking by in sight of the player, at a distance they can take it in.
  const pool: number[] = [];
  w.forEachNear(near.x, near.y, near.z, P.castRange[1], (r) => {
    if (!walker(w, ctx, r)) return;
    w.positionOf(r, pos);
    const d = Math.hypot(pos[0]! - near.x, pos[2]! - near.z);
    if (d < P.castRange[0] || Math.abs(pos[1]! - near.y) > 2) return;
    if (w.lineOfSight && !w.lineOfSight(near.x, near.y, near.z, pos[0]!, pos[2]!)) return;
    if (def.outdoors !== undefined && w.outdoors(pos[0]!, pos[1]!, pos[2]!) !== def.outdoors) return;
    if (def.anchors && !w.anchorNear?.(def.anchors, pos[0]!, pos[1]!, pos[2]!, P.anchorRange, pos2)) return;
    pool.push(r);
  });
  if (!pool.length) return null;
  // In a random order (their own stream), people carrying the right thing first.
  for (let k = pool.length - 1; k > 0; k--) {
    const j = ctx.rng.int(k + 1);
    [pool[k], pool[j]] = [pool[j]!, pool[k]!];
  }
  if (def.carry) {
    const has = (r: number) => def.carry!.includes(w.records[r]?.carry ?? 'none');
    pool.sort((a, b) => Number(has(b)) - Number(has(a)));
  }
  for (const r of pool) {
    const c = castOne(w, ctx, def, P, r);
    if (c) return c;
  }
  return null;
}

function castOne(w: EventWorld, ctx: CastContext, def: MomentDef, P: MomentParams, r: number): MomentCast | null {
  switch (def.kind) {
    case 'trip':
    case 'drop':
      return { who: r, other: -2 };
    case 'late': {
      if (!w.trip) return null;
      const due = w.trip(r, pos2);
      if (!Number.isFinite(due)) return null;
      w.positionOf(r, pos);
      const need = Math.hypot(pos2[0]! - pos[0]!, pos2[2]! - pos[2]!) / (w.records[r]?.speed ?? 1.34);
      const spare = due - w.time - need;
      // Late, but not hopelessly: running could still get them there.
      return spare < P.lateSpare && spare > -need / 2 ? { who: r, other: -2, due } : null;
    }
    case 'ask': {
      // Someone coming towards them, a stranger, not busy on the phone.
      w.positionOf(r, pos);
      let best = -1;
      let bestD = Infinity;
      w.forEachNear(pos[0]!, pos[1]!, pos[2]!, P.askFrom[1], (o) => {
        if (o === r || !walker(w, ctx, o)) return;
        if ((w.familiarity?.(r, o) ?? 0) > 0) return;
        const g = w.gestureOf?.(o) ?? 'none';
        if (g === 'phone' || g === 'callPhone' || g === 'text') return;
        w.positionOf(o, pos2);
        const dx = pos[0]! - pos2[0]!;
        const dz = pos[2]! - pos2[2]!;
        const d = Math.hypot(dx, dz);
        if (d < P.askFrom[0]) return;
        w.velocityOf!(o, vel2);
        const s = Math.hypot(vel2[0]!, vel2[2]!);
        // Coming this way, close enough to stop: their path passes within 1.2 m.
        if (vel2[0]! * dx + vel2[2]! * dz < 0.5 * d * s || Math.abs(vel2[0]! * dz - vel2[2]! * dx) / s > 1.2) return;
        if (d < bestD) {
          bestD = d;
          best = o;
        }
      });
      return best >= 0 ? { who: r, other: best } : null;
    }
    case 'door': {
      if (!w.doorNear || !w.holdDoor) return null;
      w.positionOf(r, pos);
      const i = w.doorNear(pos[0]!, pos[1]!, pos[2]!, 3, spot);
      if (i < 0) return null;
      const [dx, dy, dz, nx, nz, half] = spot as unknown as number[];
      w.velocityOf!(r, vel);
      // Heading for it, not through it yet.
      const toward = (x: number, z: number, vx: number, vz: number) => {
        const ex = dx! - x;
        const ez = dz! - z;
        const s = Math.hypot(vx, vz);
        return s > 0.3 && vx * ex + vz * ez > 0.5 * s * Math.hypot(ex, ez);
      };
      const across = (pos[0]! - dx!) * nx! + (pos[2]! - dz!) * nz!;
      if (Math.abs(across) < 0.2 || !toward(pos[0]!, pos[2]!, vel[0]!, vel[2]!)) return null;
      const dir = across < 0 ? 1 : -1; // the way they're going across it
      const door = { i, x: dx!, y: dy!, z: dz!, nx: nx! * dir, nz: nz! * dir, half: half! };
      // Going somewhere through it, not just passing close: where they're off to is beyond, and
      // their route goes through the doorway when that's known (someone walking along a row of
      // front doors to one further on has a destination beyond them all).
      const ax = dx! + door.nz * (half! + 0.2);
      const az = dz! - door.nx * (half! + 0.2);
      const bx = dx! - door.nz * (half! + 0.2);
      const bz = dz! + door.nx * (half! + 0.2);
      const beyond = (o: number) => {
        if (w.routeThrough?.(o, ax, az, bx, bz, dy!) === false) return false;
        if (!w.trip || !Number.isFinite(w.trip(o, pos3))) return true;
        return (pos3[0]! - dx!) * door.nx + (pos3[2]! - dz!) * door.nz > 0.3;
      };
      if (!beyond(r)) return null;
      // Someone behind, on the same side, heading for the same door: the player or another walker.
      const ahead = Math.hypot(pos[0]! - dx!, pos[2]! - dz!);
      const behind = (x: number, z: number, vx: number, vz: number) => {
        const dd = Math.hypot(x - dx!, z - dz!);
        const side = (x - dx!) * door.nx + (z - dz!) * door.nz;
        return side < 0 && dd > ahead + P.doorBehind[0] && dd < P.doorBehind[1] && toward(x, z, vx, vz);
      };
      if (w.playerAt?.(pos2)) {
        const v = w.playerVelocity?.() ?? { x: 0, z: 0 };
        if (behind(pos2[0]!, pos2[2]!, v.x, v.z)) return { who: r, other: -1, door };
      }
      let follower = -1;
      w.forEachNear(dx!, dy!, dz!, P.doorBehind[1] + 1, (o) => {
        if (follower >= 0 || o === r || !walker(w, ctx, o)) return;
        w.positionOf(o, pos2);
        w.velocityOf!(o, vel2);
        if (behind(pos2[0]!, pos2[2]!, vel2[0]!, vel2[2]!) && beyond(o)) follower = o;
      });
      return follower >= 0 ? { who: r, other: follower, door } : null;
    }
  }
}

// ---- Playing them out ----

/** People within `range` of a point who can see it, nearest first (not `skip`). */
function onlookers(w: EventWorld, x: number, y: number, z: number, range: number, skip: readonly number[]): number[] {
  const out: Array<[number, number]> = [];
  w.forEachNear(x, y, z, range, (o) => {
    if (skip.includes(o) || w.isSeated(o) || !w.sees(o, x, y, z, range)) return;
    w.positionOf(o, pos2);
    out.push([o, Math.hypot(pos2[0]! - x, pos2[2]! - z)]);
  });
  return out.sort((a, b) => a[1] - b[1]).map((e) => e[0]);
}

/** Who of `watching` (nearest first) helps: each with helpChance, scaled by their politeness. */
function helpers(w: EventWorld, rng: Rng, watching: readonly number[], p1: number, P: MomentParams, x: number, z: number): number[] {
  const out: number[] = [];
  const p = helpChance(p1, watching.length, P.bystander);
  for (const o of watching) {
    if (out.length >= P.maxHelpers) break;
    w.positionOf(o, pos2);
    if (Math.hypot(pos2[0]! - x, pos2[2]! - z) > P.helpRange || w.isHeld(o)) continue;
    const polite = w.personality(o).politeness;
    if (rng.next() < p * (0.6 + 0.8 * polite)) out.push(o);
  }
  return out;
}

function* script(w: EventWorld, run: EventRun, c: MomentCast, def: MomentDef, P: MomentParams): Script {
  const rng = run.rng;
  const r = c.who;
  w.positionOf(r, pos);
  const x = pos[0]!, y = pos[1]!, z = pos[2]!;
  run.setScene(x, y, z);
  const secs = () => rng.range(def.seconds[0], def.seconds[1]);
  switch (def.kind) {
    case 'trip': {
      w.velocityOf?.(r, vel);
      const s = Math.hypot(vel[0]!, vel[2]!) || 1;
      run.happened();
      w.gesture(r, 'stumble', 1.3);
      w.stagger(r, vel[0]! / s, vel[2]! / s, 0.5);
      if (rng.next() < 0.6) w.say(r, 'oops');
      const watching = onlookers(w, x, y, z, P.watchRange, [r]);
      for (const o of watching) w.lookAt(o, x, z, rng.range(1, 2.5), true);
      const help = helpers(w, rng, watching, def.help ?? 0, P, x, z);
      run.note('onlookers', watching.length);
      run.note('helpers', help.length);
      yield run.wait(0.8);
      if (help.length) {
        w.say(help[0]!, 'allRight', r);
        yield run.wait(1.2);
        w.say(r, 'thanks', help[0]!);
      }
      yield run.wait(secs());
      return help.length ? 'asked if alright' : 'caught themselves';
    }
    case 'drop': {
      w.velocityOf?.(r, vel);
      const yaw = Math.atan2(-vel[0]!, -vel[2]!);
      if (!w.goTo(r, { x, y, z }, yaw)) return 'carried on';
      run.happened();
      run.stage('dropped');
      w.say(r, 'oops');
      w.gesture(r, 'pickUp', 30);
      const watching = onlookers(w, x, y, z, P.watchRange, [r]);
      for (const o of watching) w.lookAt(o, x, z, rng.range(1, 2), true);
      const help = helpers(w, rng, watching, def.help ?? 0, P, x, z);
      run.note('onlookers', watching.length);
      run.note('helpers', help.length);
      for (const h of help) {
        run.involve(h);
        w.approach(h, r, 0.8);
      }
      let byPlayer = false;
      const alone = secs();
      if (help.length) {
        yield run.until(() => help.every((h) => w.arrived(h)), 6);
        for (const h of help) {
          if (w.arrived(h)) w.gesture(h, 'pickUp', 30);
        }
      }
      // Picking it all up: quicker with help; the player can help too (E on them).
      const end = w.time + (help.length ? alone * 0.5 : alone);
      yield run.until(() => {
        if (run.takePlayerActs().some((a) => a.action === 'help')) byPlayer = true;
        return byPlayer || w.time >= end;
      }, end - w.time + 0.5);
      w.gesture(r, 'none', 0.1);
      for (const h of help) {
        w.gesture(h, 'offer', 1.2);
        w.remember(r, 'a stranger helped me pick my things up', h);
      }
      if (byPlayer) {
        run.stage('the player helped');
        w.say(r, 'thanks');
        w.changeOpinion?.(r, 0.3);
      } else if (help.length) w.say(r, 'thanks', help[0]!);
      yield run.wait(1.5);
      for (const h of help) if (w.isHeld(h)) w.release(h);
      return byPlayer ? 'helped by the player' : help.length ? 'helped' : 'picked it up alone';
    }
    case 'late': {
      run.happened();
      if (rng.next() < 0.5) w.say(r, 'late');
      const dash = secs();
      w.hurry(r, 2, dash);
      for (const o of onlookers(w, x, y, z, P.watchRange, [r])) w.lookAt(o, x, z, rng.range(0.6, 1.5), true);
      // Till they get there (or give up on it).
      yield run.until(() => !(w.walking?.(r) ?? false), dash + 45);
      const due = c.due ?? w.time;
      run.note('spare', Math.round(due - w.time));
      return w.walking?.(r) ? 'still running' : w.time <= due + 5 ? 'made it' : 'missed it';
    }
    case 'ask': {
      const o = c.other;
      w.positionOf(o, pos2);
      w.velocityOf?.(o, vel2);
      // Steps into their path (just to the side of it, on their own side) and waits, facing them.
      const s = Math.hypot(vel2[0]!, vel2[2]!) || 1;
      const ux = vel2[0]! / s;
      const uz = vel2[2]! / s;
      const along = Math.max(1.5, (x - pos2[0]!) * ux + (z - pos2[2]!) * uz);
      let fx = pos2[0]! + ux * along;
      let fz = pos2[2]! + uz * along;
      const ox = x - fx;
      const oz = z - fz;
      const off = Math.hypot(ox, oz);
      if (off > 0.6) {
        fx += (ox / off) * 0.6;
        fz += (oz / off) * 0.6;
      }
      const at = w.walkableNear(fx, y, fz, 1, spot) ? { x: spot[0]!, y: spot[1]!, z: spot[2]! } : { x, y, z };
      if (!w.goTo(r, at, Math.atan2(-(pos2[0]! - at.x), -(pos2[2]! - at.z)))) return 'carried on';
      if (!(yield run.until(() => w.distance(r, o) < 2.4, 8))) return 'missed them';
      run.happened();
      w.say(r, def.ask === 'photo' ? 'askPhoto' : 'askWay', o);
      w.gesture(r, 'chat', 2);
      const agree = rng.next() < (def.agree ?? 0.5) * (0.6 + 0.8 * w.personality(o).politeness);
      run.note('agreed', agree ? 1 : 0);
      if (!agree) {
        w.say(o, 'noThanks', r);
        w.release(o);
        yield run.wait(0.6);
        w.gesture(r, 'shrug', 1.5);
        yield run.wait(1.5);
        return 'brushed off';
      }
      w.approach(o, r, 1.1);
      yield run.until(() => w.arrived(o), 5);
      w.face(o, x, z, 2);
      if (def.ask === 'photo') {
        // They step back to be in it; the stranger takes it.
        w.say(o, 'photoOk', r);
        w.positionOf(o, pos2);
        const dx = x - pos2[0]!;
        const dz = z - pos2[2]!;
        const d = Math.hypot(dx, dz) || 1;
        if (w.walkableNear(pos2[0]! + (dx / d) * 2.8, y, pos2[2]! + (dz / d) * 2.8, 1, spot)) {
          w.goTo(r, { x: spot[0]!, y: spot[1]!, z: spot[2]! }, Math.atan2(dx / d, dz / d));
          yield run.until(() => w.arrived(r), 4);
        }
        const shot = secs();
        w.gesture(o, 'photo', shot);
        yield run.wait(shot);
        w.gesture(o, 'offer', 1.2);
      } else {
        // Points the way, and they look where they point.
        const a = rng.range(0, Math.PI * 2);
        const px = x + Math.sin(a) * 20;
        const pz = z + Math.cos(a) * 20;
        w.say(o, 'showWay', r);
        w.face(o, px, pz, 3);
        w.gesture(o, 'point', 2.5);
        w.lookAt(r, px, pz, 2.5, true);
        yield run.wait(secs());
      }
      w.say(r, 'thanks', o);
      yield run.wait(1.2);
      return 'helped';
    }
    case 'door': {
      const d = c.door!;
      const o = c.other;
      // Through, and to the side of the doorway, out of the way, facing back: the side away from
      // where the one behind is going, when that's known (standing on their line, just inside a
      // doorway, holds them up more than the door would).
      let side = 1;
      if (o >= 0 && w.trip && Number.isFinite(w.trip(o, pos3))) side = (pos3[0]! - d.x) * -d.nz + (pos3[2]! - d.z) * d.nx > 0 ? -1 : 1;
      const sx = d.x + d.nx * 0.9 + side * -d.nz * (d.half + 0.45);
      const sz = d.z + d.nz * 0.9 + side * d.nx * (d.half + 0.45);
      if (!w.walkableNear(sx, d.y, sz, 0.8, spot)) return 'carried on';
      if (!w.goTo(r, { x: spot[0]!, y: spot[1]!, z: spot[2]! }, Math.atan2(d.nx, d.nz))) return 'carried on';
      yield run.until(() => w.arrived(r), 5);
      run.happened();
      // As long as it takes them to get here at a stroll, and a little more; no longer than that.
      const where = (out: Float64Array) => (o >= 0 ? (w.positionOf(o, out), true) : (w.playerAt?.(out) ?? false));
      const far = where(pos2) ? Math.hypot(pos2[0]! - d.x, pos2[2]! - d.z) : 0;
      const hold = Math.max(def.seconds[0], Math.min(def.seconds[1], far / 1.1 + 3));
      w.holdDoor!(d.i, hold + 2);
      w.gesture(r, 'holdDoor', hold);
      // People speed up a little for someone holding a door (Santamaria and Rosenbaum 2011).
      if (o >= 0) {
        run.involve(o);
        w.hurry(o, 1.3, 3);
      }
      const through = () => where(pos2) && (pos2[0]! - d.x) * d.nx + (pos2[2]! - d.z) * d.nz > 0.3;
      let said = false;
      const passed = yield run.until(() => {
        if (!said && where(pos2) && Math.hypot(pos2[0]! - d.x, pos2[2]! - d.z) < 2.5) {
          said = true;
          w.say(r, 'afterYou', o >= 0 ? o : undefined);
        }
        return through();
      }, hold);
      w.gesture(r, 'none', 0.1);
      run.note('held', passed ? 1 : 0);
      if (!passed) {
        w.gesture(r, 'shrug', 1.2);
        yield run.wait(1);
        return 'gave up';
      }
      if (o >= 0) w.say(o, 'thanks', r);
      yield run.wait(1);
      return 'held';
    }
  }
}

// ---- When: the pacer (R12) ----

export interface PacerParams {
  /** Between one moment near the player and the next (s): drawn between these. */
  gap: [number, number];
  /** The same moment not again near the player within this long (s). */
  again: number;
  /** Nothing could be cast: try again after this long (s). */
  retry: number;
  /** Seen: a second of a moment in sight counts fully up to this distance (m)... */
  close: number;
  /** ...and not at all from here (m). */
  far: number;
  /** What's been seen fades: halves over this long (s). */
  halfLife: number;
  /** How much having seen a moment puts it off: its weight × exp(−seen / this) (seconds seen). */
  seenScale: number;
}

export const PACER_PARAMS: PacerParams = {
  gap: [60, 150],
  again: 300,
  retry: 10,
  close: 10,
  far: 40,
  halfLife: 1800,
  seenScale: 20,
};

/**
 * Starts small moments near the player, spaced: a minute or two apart (never two at once),
 * the same one not again for a while, and favouring what the player hasn't seen much of.
 */
export class MomentPacer {
  readonly params: PacerParams;
  /**
   * How much of each kind of moment the player has seen (seconds in sight, nearer counting more;
   * fading), by MomentKind: a trip at the kerb and a trip anywhere look the same.
   */
  readonly seen = new Map<string, number>();
  /** Moments started near the player: when, which. */
  readonly started: Array<{ t: number; id: string }> = [];
  private readonly lastStart = new Map<string, number>();
  /** The kind of the last one started (none twice running). */
  private lastKind: MomentKind | null = null;
  private readonly ids: string[];
  private readonly weight = new Map<string, number>();
  private readonly kindOf = new Map<string, MomentKind>();
  private nextAt = -Infinity;
  private lastT = -Infinity;

  constructor(
    defs: readonly MomentDef[],
    private readonly rng: Rng,
    params: Partial<PacerParams> = {},
  ) {
    this.params = { ...PACER_PARAMS, ...params };
    this.ids = defs.map((d) => d.id);
    for (const d of defs) {
      this.weight.set(d.id, d.weight);
      this.kindOf.set(d.id, d.kind);
    }
  }

  /** After a jump: nothing counts as recent, and the first moment comes after a gap. */
  reset(): void {
    this.lastT = -Infinity;
    this.nextAt = -Infinity;
    this.lastStart.clear();
    this.lastKind = null;
  }

  /** How likely each moment is to be picked next (before whether it can be cast), from its weight and what's been seen of its kind. */
  chance(id: string): number {
    return (this.weight.get(id) ?? 0) * Math.exp(-(this.seen.get(this.kindOf.get(id) ?? id) ?? 0) / this.params.seenScale);
  }

  step(w: EventWorld, director: EventDirector): void {
    const t = w.time;
    const P = this.params;
    const dt = t - this.lastT;
    this.lastT = t;
    if (!(dt >= 0 && dt < 5)) {
      // The first step, or a jump: wait a gap before the first one.
      this.nextAt = t + this.rng.range(P.gap[0] / 2, P.gap[1] / 2);
      return;
    }
    const near = w.viewer;
    if (!near) return;
    // What the player sees of the moments under way, and what they've seen fading.
    const fade = Math.pow(0.5, dt / P.halfLife);
    for (const [id, v] of this.seen) this.seen.set(id, v * fade);
    let running = 0;
    for (const e of director.active) {
      if (!this.weight.has(e.type) || !e.live) continue;
      running++;
      const at = e.where;
      if (!at || Math.abs(at.y - near.y) > 3) continue;
      const d = Math.hypot(at.x - near.x, at.z - near.z);
      if (d >= P.far || (w.lineOfSight && !w.lineOfSight(near.x, near.y, near.z, at.x, at.z))) continue;
      const k = d <= P.close ? 1 : (P.far - d) / (P.far - P.close);
      const kind = this.kindOf.get(e.type)!;
      this.seen.set(kind, (this.seen.get(kind) ?? 0) + k * dt);
    }
    if (running || t < this.nextAt) return;
    // Which: by weight, put off by what's been seen, none again too soon, and not the same kind
    // twice running (a short moment adds little to seen); the same kind only if nothing else can
    // be cast.
    const ready = this.ids.filter((id) => t - (this.lastStart.get(id) ?? -Infinity) >= P.again);
    const other = ready.filter((id) => this.kindOf.get(id) !== this.lastKind);
    for (const pool of [other, ready.filter((id) => this.kindOf.get(id) === this.lastKind)]) {
      while (pool.length) {
        let total = 0;
        for (const id of pool) total += this.chance(id);
        let u = this.rng.next() * total;
        let k = 0;
        while (k < pool.length - 1 && (u -= this.chance(pool[k]!)) > 0) k++;
        const id = pool.splice(k, 1)[0]!;
        const entry = director.start(id, w, { near: { x: near.x, y: near.y, z: near.z } } satisfies MomentRequest);
        if (entry) {
          this.lastStart.set(id, t);
          this.lastKind = this.kindOf.get(id)!;
          this.started.push({ t, id });
          this.nextAt = t + this.rng.range(P.gap[0], P.gap[1]);
          return;
        }
      }
    }
    this.nextAt = t + P.retry;
  }
}
