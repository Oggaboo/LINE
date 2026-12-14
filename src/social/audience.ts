/**
 * An audience: the people who notice something going on (an argument, say) and how much of
 * their attention it has. Each person who can see or hear it has an attention level (0..1) that
 * rises towards what the scene deserves (its heat, their curiosity, how close they are) and
 * falls back slowly once it calms down or they're told to carry on. What they do follows from
 * it:
 *
 * - **Seated**: they turn in their seats to look (head and upper body), whisper to a neighbour,
 *   a few get a phone out under the desk, and when it gets heated a bold one stands up to see.
 * - **Walking past**: they slow down and look (rubbernecking); a few stop at a social distance
 *   to watch, until they're told to move along or it's over.
 * - **Through a wall** (muffled shouting next door): a glance at the wall, and back to work.
 *
 * The audience keeps the scene's **noise** (whispers, an "ooh" when it erupts) and its mean
 * attention, which an event can read (a class's attention and noise follow the argument), and it
 * winds down by itself after the scene ends.
 */
import type { Vec3 } from '../core/math';
import type { Rng } from '../core/rng';
import type { EventWorld } from '../events/world';

export const AUDIENCE_PARAMS = {
  /** How far away people notice it (m), on its storey. */
  range: 14,
  /** Attention rises at this rate (per s) towards its target, and falls at this. */
  rise: 0.6,
  fall: 0.06,
  /** Looking at it from this attention on. */
  lookAt: 0.3,
  /** Whispering to a neighbour from this attention on (chance per look, about every 2 s). */
  whisperAt: 0.45,
  whisperChance: 0.08,
  /** A phone out (curious, unconforming people) from this attention and heat on. */
  phoneAt: 0.6,
  /** Standing up to see (bold people) once it's this heated. */
  standHeat: 0.7,
  /** Passers-by stop to watch from this attention on (curious ones). */
  stopAt: 0.65,
  /** ...at about this far from it (m), for at most this long (s). */
  stopDistance: 3.5,
  stopSeconds: 25,
  /** How quickly the noise dies away (per s). */
  noiseFall: 0.25,
};

/** What one person in the audience is doing. */
interface Member {
  r: number;
  attention: number;
  /** How they take it in: 'seated', 'standing' (still), 'passing', 'muffled' (next door). */
  mode: 'seated' | 'standing' | 'passing' | 'muffled';
  stood: boolean;
  stopped: boolean;
  stopUntil: number;
  nextLook: number;
  lastSeen: number;
}

export class Audience {
  /** How heated the scene is now (0..1); set by the event each step. */
  heat = 0;
  /** Whether the scene is still going on. */
  live = true;
  /** Noise the audience is making (0..1). */
  noise = 0;
  /** People told to carry on until this time: attention held down. */
  private quietUntil = -Infinity;
  private readonly members = new Map<number, Member>();
  private nextScan = -Infinity;
  private last = NaN;
  private readonly pos = new Float64Array(3);
  private readonly spot = new Float64Array(3);

  /**
   * `focus` is where it's happening; `principals` are the people in it (not audience).
   * `loud` is how loud it is (a shout is 1), for who hears it.
   */
  constructor(
    readonly focus: Vec3,
    private readonly principals: readonly number[],
    private readonly rng: Rng,
    public loud = 0.5,
  ) {}

  /** Mean attention of everyone who noticed (0..1). */
  get attention(): number {
    let s = 0;
    let n = 0;
    for (const m of this.members.values()) {
      if (m.mode === 'muffled') continue;
      s += m.attention;
      n++;
    }
    return n ? s / n : 0;
  }

  /** How many are paying it real attention (looking). */
  get watching(): number {
    let n = 0;
    for (const m of this.members.values()) if (m.mode !== 'muffled' && m.attention >= AUDIENCE_PARAMS.lookAt) n++;
    return n;
  }

  /** People who noticed it, by how: [seated, standing, passing, muffled]. */
  get counts(): [number, number, number, number] {
    const c: [number, number, number, number] = [0, 0, 0, 0];
    for (const m of this.members.values()) c[['seated', 'standing', 'passing', 'muffled'].indexOf(m.mode)]!++;
    return c;
  }

  /** How many stood up to see, and how many passers-by stopped. */
  get stoodUp(): number {
    let n = 0;
    for (const m of this.members.values()) if (m.stood) n++;
    return n;
  }

  get stopped(): number {
    let n = 0;
    for (const m of this.members.values()) if (m.stopped) n++;
    return n;
  }

  /** Everyone told to get on with what they were doing: attention down for a while. */
  carryOn(w: EventWorld, seconds = 40): void {
    this.quietUntil = w.time + seconds;
  }

  /** Those standing up sit back down. */
  sitDown(w: EventWorld): number {
    let n = 0;
    for (const m of this.members.values()) {
      if (!m.stood) continue;
      m.stood = false;
      w.sitDown(m.r);
      n++;
    }
    return n;
  }

  /** Those stopped to watch walk on. */
  moveAlong(w: EventWorld): number {
    let n = 0;
    for (const m of this.members.values()) {
      if (!m.stopped) continue;
      m.stopped = false;
      m.attention = Math.min(m.attention, 0.35);
      w.release(m.r);
      n++;
    }
    return n;
  }

  /** A sudden turn (shouting, someone sent out): an "ooh" from a few of those watching. */
  erupt(w: EventWorld): number {
    let n = 0;
    for (const m of this.members.values()) {
      if (n >= 3) break;
      if (m.mode === 'muffled' || m.attention < 0.5 || this.rng.next() > 0.15) continue;
      w.say(m.r, 'ooh');
      this.noise = Math.min(1, this.noise + 0.08);
      n++;
    }
    return n;
  }

  /** Who noticed, and what they do. Call every tick; it works at about twice a second. */
  step(w: EventWorld): void {
    const t = w.time;
    const dt = Number.isNaN(this.last) ? 0 : Math.min(1, t - this.last);
    this.last = t;
    this.noise = Math.max(0, this.noise - AUDIENCE_PARAMS.noiseFall * dt * this.noise - 0.01 * dt);
    if (t >= this.nextScan) {
      this.nextScan = t + 0.5;
      this.scan(w);
    }
    const P = AUDIENCE_PARAMS;
    const quiet = t < this.quietUntil;
    for (const m of this.members.values()) {
      const pe = w.personality(m.r);
      // What the scene deserves from this person.
      let target = 0;
      if (this.live && t - m.lastSeen < 2) {
        target = Math.min(1, 0.2 + this.heat * (0.7 + 0.6 * pe.curiosity));
        if (m.mode === 'muffled') target *= 0.35;
        if (quiet) target *= 0.4 + 0.6 * pe.curiosity * (1 - pe.conformity);
      }
      m.attention += (target - m.attention) * Math.min(1, (target > m.attention ? P.rise : P.fall) * dt);
      if (t < m.nextLook || !w.hasBody(m.r)) continue;
      m.nextLook = t + this.rng.range(1.5, 2.5);
      this.act(w, m, pe.curiosity, pe.conformity, pe.boldness);
    }
  }

  private act(w: EventWorld, m: Member, curiosity: number, conformity: number, boldness: number): void {
    const P = AUDIENCE_PARAMS;
    const f = this.focus;
    const a = m.attention;
    const t = w.time;
    if (a >= P.lookAt) w.lookAt(m.r, f.x, f.z, 2.6);
    // Done watching: back to work, sit down, walk on.
    if (a < P.lookAt * 0.6) {
      if (m.stood) {
        m.stood = false;
        w.sitDown(m.r);
      }
      if (m.stopped) {
        m.stopped = false;
        w.release(m.r);
      }
      return;
    }
    if (m.mode === 'muffled') return;
    if (m.stopped && t > m.stopUntil) {
      m.stopped = false;
      w.release(m.r);
    }
    if (a >= P.whisperAt && this.rng.next() < P.whisperChance * (0.5 + curiosity)) {
      w.say(m.r, 'whisper');
      this.noise = Math.min(1, this.noise + 0.04);
    }
    if (m.mode === 'seated') {
      if (a >= P.phoneAt && this.heat > 0.45 && curiosity > 0.6 && conformity < 0.45 && this.rng.next() < 0.3) w.gesture(m.r, 'phone', this.rng.range(5, 9));
      if (!m.stood && this.heat >= P.standHeat && a > 0.75 && boldness > 0.65 && curiosity > 0.5 && this.rng.next() < 0.25) {
        m.stood = true;
        w.standUp(m.r);
        this.noise = Math.min(1, this.noise + 0.03);
      }
    } else if (m.mode === 'passing') {
      w.slow(m.r, 1.5);
      // A few stop to watch, at a social distance on their side of it.
      if (!m.stopped && a >= P.stopAt && curiosity > 0.55 && this.rng.next() < 0.3 && !w.isHeld(m.r)) {
        w.positionOf(m.r, this.pos);
        const dx = this.pos[0]! - f.x;
        const dz = this.pos[2]! - f.z;
        const d = Math.hypot(dx, dz) || 1;
        const k = P.stopDistance / d;
        if (w.walkableNear(f.x + dx * k, f.y, f.z + dz * k, 1, this.spot)) {
          if (w.goTo(m.r, { x: this.spot[0]!, y: this.spot[1]!, z: this.spot[2]! }, Math.atan2(dx, dz))) {
            m.stopped = true;
            m.stopUntil = t + this.rng.range(P.stopSeconds * 0.5, P.stopSeconds);
          }
        }
      }
    }
  }

  /** Finds who notices it now. */
  private scan(w: EventWorld): void {
    const f = this.focus;
    const t = w.time;
    if (!this.live) return;
    w.forEachNear(f.x, f.y, f.z, AUDIENCE_PARAMS.range, (r) => {
      if (this.principals.includes(r)) return;
      let m = this.members.get(r);
      const heard = w.hearsAt(f.x, f.y, f.z, r, Math.max(0.3, this.loud));
      const seen = w.sees(r, f.x, f.y, f.z, AUDIENCE_PARAMS.range);
      if (!seen && heard === 'no') return;
      if (!m) {
        m = { r, attention: 0, mode: 'passing', stood: false, stopped: false, stopUntil: 0, nextLook: t + this.rng.range(0.3, 1.2), lastSeen: t };
        this.members.set(r, m);
      }
      m.lastSeen = t;
      if (!m.stopped) m.mode = !seen && heard === 'muffled' ? 'muffled' : w.isSeated(r) ? 'seated' : w.atSlot(r) ? 'standing' : 'passing';
    });
  }

  /** The scene is over: attention falls away; anyone still stopped walks on. */
  end(w: EventWorld): void {
    this.live = false;
    this.heat = 0;
    this.moveAlong(w);
  }
}
