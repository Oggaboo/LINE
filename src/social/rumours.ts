/**
 * Rumours: how word of something gets round, and how it changes on the way.
 *
 * A rumour is about something that happened, with a disputed detail (who started it: one of
 * `versions`). People who saw it believe what they saw, mostly; everyone else believes what they
 * were told:
 *
 * - **Word of mouth**: someone who knows, standing or walking near someone who doesn't (within
 *   1.5 m), tells them now and then.
 * - **Phones**: a message reaches someone's contacts at once, wherever they are.
 * - **The video**: someone who filmed it sends it on; whoever gets it forwards it to their own
 *   contacts now and then, so it spreads much further than word of mouth, and believing what you
 *   saw on video is surer than being told.
 * - **Drift**: each retelling loses a little reliability, and the less reliable the teller's
 *   version, the likelier it flips ("he started it" becomes "the other one did"), so different
 *   people end up believing different things.
 *
 * Deterministic: its own random stream, stepped by the clock.
 */
import type { Rng } from '../core/rng';
import type { EventWorld } from '../events/world';

export const RUMOUR_PARAMS = {
  /** How often people near each other pass it on (s). */
  talkEvery: 2,
  /** ...and the chance each time someone who knows tells someone near who doesn't. */
  talkChance: 0.12,
  /** Reliability kept with each retelling: by word of mouth, by message. */
  keepTold: 0.8,
  keepPhone: 0.85,
  /** A video is believed this surely. */
  video: 0.95,
  /** Chance of the disputed detail flipping on a retelling: base, plus this times (1 - reliability). */
  flipBase: 0.04,
  flipUnreliable: 0.3,
  /** How often someone with the video forwards it (s), and the chance each time. */
  forwardEvery: 120,
  forwardChance: 0.3,
};

export type HeardVia = 'saw' | 'told' | 'phone' | 'video';

export interface Belief {
  /** Which version they believe (an index into the rumour's versions). */
  version: number;
  reliability: number;
  t: number;
  via: HeardVia;
}

export interface Rumour {
  id: number;
  about: string;
  /** The disputed detail's possible values (records: who started it). */
  versions: readonly number[];
  /** What really happened (index into versions). */
  truth: number;
  t: number;
}

export class Rumours {
  readonly rumours: Rumour[] = [];
  private readonly beliefs = new Map<number, Map<number, Belief>>();
  /** People holding a video, and when they last forwarded it, per rumour. */
  private readonly videos = new Map<number, Map<number, number>>();
  private nextTalk = -Infinity;
  private readonly pos = new Float64Array(3);

  constructor(
    private readonly rng: Rng,
    /** Who someone messages (friends, classmates). */
    private readonly contacts: (r: number) => readonly number[],
  ) {}

  /** A new rumour about something that just happened. */
  start(about: string, versions: readonly number[], truth: number, t: number): Rumour {
    const r: Rumour = { id: this.rumours.length, about, versions, truth, t };
    this.rumours.push(r);
    return r;
  }

  /** What r believes about rumour id, or null if they haven't heard. */
  belief(r: number, id: number): Belief | null {
    return this.beliefs.get(r)?.get(id) ?? null;
  }

  /** Someone saw it: they believe what they saw (mostly; it was quick). */
  saw(r: number, id: number, t: number): void {
    const rm = this.rumours[id]!;
    const wrong = this.rng.next() < 0.12;
    this.set(r, id, { version: wrong ? this.other(rm, rm.truth) : rm.truth, reliability: 0.9, t, via: 'saw' });
  }

  /** r was in it: they know what happened, and no retelling or video changes their mind. */
  knows(r: number, id: number, t: number): void {
    this.set(r, id, { version: this.rumours[id]!.truth, reliability: 1, t, via: 'saw' });
  }

  /** r messages everyone in their contacts about it. */
  phone(r: number, id: number, t: number): number {
    const b = this.belief(r, id);
    if (!b) return 0;
    let n = 0;
    for (const c of this.contacts(r)) if (this.pass(r, c, id, t, 'phone')) n++;
    return n;
  }

  /** r filmed it: they have the video, and send it on. */
  filmed(r: number, id: number, t: number): void {
    this.set(r, id, { version: this.rumours[id]!.truth, reliability: RUMOUR_PARAMS.video, t, via: 'video' });
    let v = this.videos.get(id);
    if (!v) this.videos.set(id, (v = new Map()));
    v.set(r, t - RUMOUR_PARAMS.forwardEvery); // forwards straight away
  }

  /** Word of mouth between people near each other, and videos going round. Call every tick. */
  step(w: EventWorld): void {
    const t = w.time;
    if (t < this.nextTalk) return;
    this.nextTalk = t + RUMOUR_PARAMS.talkEvery;
    const P = RUMOUR_PARAMS;
    for (const [r, bs] of this.beliefs) {
      if (!w.hasBody(r) || w.isSeated(r)) continue;
      for (const id of bs.keys()) {
        if (this.rng.next() > P.talkChance) continue;
        w.positionOf(r, this.pos);
        let told = false;
        w.forEachNear(this.pos[0]!, this.pos[1]!, this.pos[2]!, 1.5, (c) => {
          if (told || c === r || this.belief(c, id)) return;
          told = this.pass(r, c, id, t, 'told');
        });
      }
    }
    for (const [id, holders] of this.videos) {
      for (const [r, last] of [...holders]) {
        if (t - last < P.forwardEvery) continue;
        holders.set(r, t);
        if (this.rng.next() > P.forwardChance) continue;
        for (const c of this.contacts(r)) {
          const had = this.belief(c, id);
          // (Seeing the video is surer than a glimpse, not surer than being in it.)
          if (had && had.reliability >= P.video) continue;
          this.set(c, id, { version: this.rumours[id]!.truth, reliability: P.video, t, via: 'video' });
          if (!holders.has(c)) holders.set(c, t);
        }
      }
    }
  }

  /** How many know, and how many believe each version. */
  stats(id: number): { knowers: number; versions: number[]; byVia: Record<HeardVia, number> } {
    const rm = this.rumours[id]!;
    const versions = rm.versions.map(() => 0);
    const byVia: Record<HeardVia, number> = { saw: 0, told: 0, phone: 0, video: 0 };
    let knowers = 0;
    for (const bs of this.beliefs.values()) {
      const b = bs.get(id);
      if (!b) continue;
      knowers++;
      versions[b.version]!++;
      byVia[b.via]++;
    }
    return { knowers, versions, byVia };
  }

  private pass(from: number, to: number, id: number, t: number, via: 'told' | 'phone'): boolean {
    if (to === from) return false;
    const b = this.belief(from, id)!;
    const had = this.belief(to, id);
    if (had && had.reliability >= b.reliability) return false;
    const P = RUMOUR_PARAMS;
    const rm = this.rumours[id]!;
    const flip = this.rng.next() < P.flipBase + P.flipUnreliable * (1 - b.reliability);
    this.set(to, id, {
      version: flip ? this.other(rm, b.version) : b.version,
      reliability: b.reliability * (via === 'phone' ? P.keepPhone : P.keepTold),
      t,
      via,
    });
    return true;
  }

  private other(rm: Rumour, v: number): number {
    if (rm.versions.length < 2) return v;
    let o = this.rng.int(rm.versions.length - 1);
    if (o >= v) o++;
    return o;
  }

  private set(r: number, id: number, b: Belief): void {
    let bs = this.beliefs.get(r);
    if (!bs) this.beliefs.set(r, (bs = new Map()));
    bs.set(id, b);
  }
}
