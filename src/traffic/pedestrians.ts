/**
 * People at crossings with lights (docs/engine/traffic.md "Crossing against the lights"): who
 * presses the button, who gives up waiting for the green figure and goes on red once there's a
 * gap, and how one going sets others off. The crowd does the walking (CrowdLine.setCrossOnRed:
 * once someone has decided, a red light is to them a road without lights, and they still wait
 * for a gap); this decides.
 *
 * Willingness to go rises with the wait (a hazard that grows with time, the form fitted to waiting
 * times at signalised crossings), a few go as soon as there's a gap, someone stepping off nearby
 * makes those beside them likelier to follow for a few seconds, and others standing waiting hold
 * people back a little. Every draw is a person's own (a hash of who they are and how many draws
 * they've had), so one person's choice never reshuffles anyone else's luck.
 */

/** What the crossing model needs of the crowd (CrowdLine has all of these). */
export interface CrossingCrowd {
  readonly count: number;
  position(i: number, out: Float64Array): void;
  kerbHold(i: number): number;
  crossingOnRed(i: number): number;
  setCrossOnRed(i: number, gap: number): void;
  takeRedSteps(): Array<{ agent: number; crossing: number; gap: number }>;
  crossingAt(x: number, z: number): number;
  isActive?(i: number): boolean;
}

export const CROSSING_PARAMS = {
  /** Share of people who go on red as soon as there's a gap (Guo et al. 2011: about 10% "high risk"). */
  eager: 0.1,
  /**
   * For the rest, the hazard of going rises with the wait as a Weibull's: shape `shape`, scale
   * `scale` s (median about 0.83 x scale; estimate, after Guo et al. 2011's survival curves:
   * about half still waiting at about 50 s). `compliance` multiplies the scale and divides
   * `eager`: higher, more patient (Pelé et al. 2017 found 76% of people arriving on red crossed in one city and 6% in
   * another).
   */
  shape: 2,
  scale: 60,
  compliance: 1,
  /** Someone stepping off on red within `followRadius` m makes those waiting this many times likelier to go, for `followFor` s (Faria et al. 2010: 1.5 to 2.5). */
  follow: 2,
  followFor: 3,
  followRadius: 3,
  /** Each other person waiting within `followRadius` m divides the hazard by (1 + this) (estimate, after Pelé et al. 2017). */
  othersWaiting: 0.15,
  /** The gap people accept on red (s, mean and SD; clamped 2.5 to 8): the time before the next vehicle reaches their line. */
  gap: [4, 0.8] as readonly [number, number],
  /**
   * Pressing the button on arriving at a red figure: alone (nobody else waiting), with others
   * there, and once the "wait" lamp is lit (people skip it when they think it's been pressed).
   * Estimates.
   */
  pressAlone: 0.8,
  pressCrowd: 0.25,
  pressLit: 0.05,
  /** Seconds from arriving to the press (reaching for the button). */
  pressDelay: 1.5,
} as const;

/** The crossing model's parameters (CROSSING_PARAMS), to change per scenario. */
export type CrossingParams = { -readonly [K in keyof typeof CROSSING_PARAMS]: (typeof CROSSING_PARAMS)[K] extends number ? number : readonly [number, number] };

/** One person's state at the kerb. */
interface Waiting {
  /** The crossing (index) they're held at. */
  crossing: number;
  /** Seconds held there. */
  wait: number;
  /** Decided to go on red. */
  going: boolean;
  /** Seconds since they were last held or on the crossing (to let go of the state). */
  away: number;
  /** Pressed (or decided not to). */
  pressDone: boolean;
  /** Whose visit it is (the person's key: a crowd slot can be reused by someone else). */
  key: number;
  /** The visit's record in the stats. */
  visit: CrossingVisit;
}

/**
 * One person's visit to a crossing at a red figure, from arriving to how it ended. Survival
 * analysis needs every visit, not only those that end on red: someone the green figure releases,
 * who walks off, or who is still waiting when a run ends, counts up to then and no further.
 */
export interface CrossingVisit {
  /** The crossing (index). */
  crossing: number;
  /** When they arrived at the kerb (sim time, s). */
  arrived: number;
  /** Seconds waited when they decided to go on red (undefined: never decided). */
  decided?: number;
  /** The decision was the eager kind: going at the first gap, whatever the wait. */
  eager?: boolean;
  /**
   * How the visit ended: `red` stepped off on red; `green` the green figure came first (with a
   * decision made, the green overtook it); `left` walked off; `open` still there (see
   * CrossingBehaviour.finish).
   */
  end: 'red' | 'green' | 'left' | 'open';
  /** Seconds from arriving to the end (to now while open, once finish has been called). */
  ended: number;
}

export interface CrossingStats {
  /** People who have waited at a red figure (each wait counted once). */
  waited: number;
  /** Of them, how many stepped off on red, and how long each had waited (s) and the gap they took (s). */
  wentOnRed: number;
  waits: number[];
  gaps: number[];
  /** Those who went straight after someone near them did (within followFor s). */
  followed: number;
  /** Button presses. */
  presses: number;
  /** How long each person who waited for the green figure had waited (s). */
  served: number[];
  /** Every visit at a red figure, however it ended: deciding and stepping off told apart. */
  visits: CrossingVisit[];
  /** Decisions to go on red that the green figure overtook before a gap came (the wait at each decision, s). */
  overtaken: number[];
}

export class CrossingBehaviour {
  params: CrossingParams = { ...CROSSING_PARAMS };
  private readonly state = new Map<number, Waiting>();
  /** Recent steps off on red: crossing, x, z, time. */
  private recent: Array<{ crossing: number; x: number; z: number; t: number; key: number }> = [];
  private readonly draws = new Map<number, number>();
  private readonly pos = new Float64Array(3);
  readonly stats: CrossingStats = { waited: 0, wentOnRed: 0, waits: [], gaps: [], followed: 0, presses: 0, served: [], visits: [], overtaken: [] };
  /** Agent indices waiting (scratch). */
  private held: number[] = [];

  /**
   * @param keyOf a stable key for agent i (its record), for its own draws
   */
  constructor(
    private readonly keyOf: (i: number) => number,
    private readonly seed = 1,
  ) {}

  /** The last step's time (s). */
  private now = 0;

  /** Forget everyone (after a jump in time): their visits end as walked off. */
  reset(): void {
    for (const w of this.state.values()) this.close(w, 'left', this.now);
    this.state.clear();
    this.recent = [];
  }

  /**
   * One step. `figures[k]`: 0 wait, 1 walk, 2 clearing for crossing k; `lamp(k)`: whether its
   * "wait" lamp is lit; `press(k)`: someone presses its button. `player`: where the player is, and
   * the crossing (index) they're on against the lights (-1 none).
   */
  step(dt: number, t: number, crowd: CrossingCrowd, figures: ArrayLike<number>, lamp: (k: number) => boolean, press: (k: number) => void, player?: { x: number; z: number; against: number }): void {
    const P = this.params;
    this.now = t;
    // Steps off on red since last time: logged, and they set others off.
    for (const s of crowd.takeRedSteps()) {
      const key = this.keyOf(s.agent);
      crowd.position(s.agent, this.pos);
      this.recent.push({ crossing: s.crossing, x: this.pos[0]!, z: this.pos[2]!, t, key });
      const w = this.mine(s.agent, key);
      if (w) this.close(w, 'red', t);
      this.stats.wentOnRed++;
      this.stats.waits.push(w ? w.wait : 0);
      this.stats.gaps.push(s.gap);
      if (this.recent.some((r) => r.key !== key && r.crossing === s.crossing && t - r.t < P.followFor && Math.hypot(r.x - this.pos[0]!, r.z - this.pos[2]!) < P.followRadius)) this.stats.followed++;
    }
    if (player && player.against >= 0 && !this.recent.some((r) => r.key === -2 && t - r.t < 5)) this.recent.push({ crossing: player.against, x: player.x, z: player.z, t, key: -2 });
    this.recent = this.recent.filter((r) => t - r.t < P.followFor);
    // Who's held at a red figure now.
    this.held.length = 0;
    const n = crowd.count;
    for (let i = 0; i < n; i++) {
      const k = crowd.kerbHold(i);
      let w = this.state.has(i) ? this.mine(i, this.keyOf(i)) : undefined;
      if (k < -1 && w?.going) {
        // Decided to go, and at the kerb waiting for a gap: still theirs.
        w.away = 0;
        continue;
      }
      if (k >= 0 && (crowd.isActive?.(i) ?? true)) {
        if (!w || w.crossing !== k) {
          if (w) this.close(w, 'left', t);
          const visit: CrossingVisit = { crossing: k, arrived: t, end: 'open', ended: 0 };
          this.stats.visits.push(visit);
          w = { crossing: k, wait: 0, going: false, away: 0, pressDone: false, key: this.keyOf(i), visit };
          this.state.set(i, w);
          this.stats.waited++;
        }
        w.away = 0;
        this.held.push(i);
      } else if (w) {
        // Not held: on their way (across, on red or on the green), or gone off elsewhere.
        crowd.position(i, this.pos);
        const onIt = w.going && crowd.crossingOnRed(i) >= 0 && crowd.crossingAt(this.pos[0]!, this.pos[2]!) === w.crossing;
        w.away = onIt ? 0 : w.away + dt;
        if (figures[w.crossing] === 1 || w.away > 3) {
          if (w.going) crowd.setCrossOnRed(i, 0);
          else if (figures[w.crossing] === 1 && w.away < 1) this.stats.served.push(w.wait);
          if (w.visit.end === 'open') {
            if (figures[w.crossing] === 1 && (w.going || w.away < 1)) {
              this.close(w, 'green', t);
              if (w.going) this.stats.overtaken.push(w.visit.decided ?? w.wait);
            } else this.close(w, 'left', t - w.away);
          }
          this.state.delete(i);
        }
      }
    }
    // Everyone held: press, wait, maybe go.
    for (const i of this.held) {
      const w = this.state.get(i)!;
      w.wait += dt;
      if (w.going) continue;
      crowd.position(i, this.pos);
      const x = this.pos[0]!;
      const z = this.pos[2]!;
      let others = 0;
      for (const j of this.held) {
        if (j === i) continue;
        const wj = this.state.get(j)!;
        if (wj.crossing !== w.crossing) continue;
        crowd.position(j, this.pos);
        if (Math.hypot(this.pos[0]! - x, this.pos[2]! - z) < P.followRadius) others++;
      }
      const key = this.keyOf(i);
      if (!w.pressDone && w.wait >= P.pressDelay) {
        w.pressDone = true;
        const p = lamp(w.crossing) ? P.pressLit : others === 0 ? P.pressAlone : P.pressCrowd;
        if (this.draw(key) < p) {
          press(w.crossing);
          this.stats.presses++;
        }
      }
      const eager = this.trait(key, 1) < P.eager / Math.max(0.01, P.compliance);
      let go = false;
      if (eager) go = true;
      else {
        const lam = P.scale * P.compliance;
        const k = P.shape;
        // Weibull hazard at this wait, times the others' influence.
        let h = (k / lam) * Math.pow(w.wait / lam, k - 1);
        h /= 1 + P.othersWaiting * others;
        const near = this.recent.some((r) => r.crossing === w.crossing && r.key !== key && Math.hypot(r.x - x, r.z - z) < P.followRadius);
        if (near) h *= P.follow;
        go = this.draw(key) < 1 - Math.exp(-h * dt);
      }
      if (go) {
        w.going = true;
        w.visit.decided = w.wait;
        w.visit.eager = eager;
        const g = Math.max(2.5, Math.min(8, P.gap[0] + P.gap[1] * this.normal(key)));
        crowd.setCrossOnRed(i, g);
      }
    }
  }

  /**
   * Ends the visits still open at time `t` (the end of a run; default the last step) at their length so far, so they
   * count up to then in the time at risk. They stay `open`.
   */
  finish(t = this.now): void {
    for (const w of this.state.values()) if (w.visit.end === 'open') w.visit.ended = t - w.visit.arrived;
  }

  /** Agent i's state, if it's still their visit (a reused slot is someone else: theirs is dropped, walked off). */
  private mine(i: number, key: number): Waiting | undefined {
    const w = this.state.get(i);
    if (w && w.key !== key) {
      this.close(w, 'left', this.now);
      this.state.delete(i);
      return undefined;
    }
    return w;
  }

  /** Ends a visit, if still open. */
  private close(w: Waiting, end: CrossingVisit['end'], t: number): void {
    if (w.visit.end !== 'open') return;
    w.visit.end = end;
    w.visit.ended = Math.max(0, t - w.visit.arrived);
  }

  /** A uniform draw of the person's own, 0..1. */
  private draw(key: number): number {
    const c = (this.draws.get(key) ?? 0) + 1;
    this.draws.set(key, c);
    return hash01(key, c, this.seed);
  }

  /** A standard normal draw of the person's own. */
  private normal(key: number): number {
    const u = Math.max(1e-9, this.draw(key));
    const v = this.draw(key);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /** A fixed trait of the person, 0..1 (the same every time). */
  private trait(key: number, which: number): number {
    return hash01(key, -which, this.seed + 7919);
  }
}

/** A hash of three integers to [0, 1) (splitmix-style). */
export function hash01(a: number, b: number, c: number): number {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul(b | 0, 0x85ebca77) ^ Math.imul(c | 0, 0xc2b2ae3d)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
