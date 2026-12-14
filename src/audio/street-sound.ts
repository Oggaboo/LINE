/**
 * The street's sound (docs/engine/sound.md): a spatial Web Audio layer of synthesised greybox
 * sounds, fed by what the simulation already sends the renderer. Engines and tyres from the
 * vehicles' speeds, horns from their horn light (LIGHT_HORN), the crossings' beeps from the lights'
 * state (StreetLights.write), footsteps from people's velocities, and a crowd murmur that rises
 * with how many people are near. Main thread only, like render: the simulation never imports it.
 *
 * Browsers (iPhone Safari above all) only let sound start from a user gesture: nothing is made
 * until `unlock` runs inside one (see `attach`), and nothing plays while the page is hidden.
 *
 * Levels: every source goes through a PannerNode with the inverse distance model (6 dB quieter
 * for each doubling of distance), placed where it is in the world, heard from the camera.
 */
import { AGENT_STRIDE } from '../sim/protocol';
import { LIGHT_HORN, VEHICLE_STRIDE } from '../traffic/traffic';

/** Tunable numbers (docs/engine/sound.md says where each comes from). */
export const SOUND = {
  /** Overall level, 0..1. */
  master: 0.8,
  /** Vehicles heard with an engine voice of their own (the nearest), and how far. */
  engines: 6,
  engineRange: 70,
  /** Engine note: firing frequency at idle (Hz) and how it rises with speed (Hz per m/s). */
  idleHz: 30,
  hzPerMs: 3,
  /** Tyre noise starts above this speed (m/s) and is full at tyreFull. */
  tyreFrom: 5,
  tyreFull: 15,
  /** Horn: two tones sounded together (Hz), and the longest one plays (s). */
  horn: [420, 350] as readonly [number, number],
  hornMax: 1.5,
  /** Crossing with lights: a tick at `tickHz` Hz, `ticks` a second on the green figure; a locator tone once a second otherwise; heard within `crossingRange` m. */
  tickHz: 880,
  ticks: 8,
  locatorHz: 600,
  crossingRange: 30,
  /** People whose steps are heard (the nearest walking), their step length (m), and the player's. */
  steppers: 6,
  stepLength: 0.7,
  /** Crowd murmur: people counted within `murmurRange` m; level 10 log10(sum 1/r^2) dB, mapped to gain from `murmurFloor` dB (silent) up. */
  murmurRange: 40,
  murmurFloor: -12,
  murmurGain: 0.05,
};

interface Voice {
  id: number;
  osc: OscillatorNode;
  filter: BiquadFilterNode;
  engine: GainNode;
  tyre: GainNode;
  panner: PannerNode;
}

interface Track {
  x: number;
  y: number;
  z: number;
  v: number;
  t: number;
  bus: boolean;
  horn: boolean;
}

export interface Listener {
  x: number;
  y: number;
  z: number;
  /** Facing (yaw: 0 looks down -z). */
  yaw: number;
}

export class StreetSound {
  private ctx: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices: Voice[] = [];
  private murmur: { gain: GainNode; panner: PannerNode } | null = null;
  private tracks = new Map<number, Track>();
  private horns = new Map<number, { stop: () => void; until: number }>();
  /** Crossings (x, y, z) in StreetLights order, what each shows (0 wait, 1 walk, 2 clearing), and when each next beeps (audio time). */
  private crossings: Array<{ x: number; y: number; z: number }> = [];
  private figures = new Uint8Array(0);
  private nextBeep = new Float64Array(0);
  /** People: step timers by record id. */
  private steps = new Map<number, number>();
  private playerStep = 0;
  private last: Listener | null = null;
  private lastPlayer = { x: 0, z: 0, t: 0, v: 0 };
  private muted = false;

  /** Starts on the first tap, click or key on `target` (the only way browsers allow), and pauses while the page is hidden. */
  attach(target: EventTarget = window): void {
    const go = (): void => {
      this.unlock();
      if (this.ctx?.state === 'running') for (const e of ['pointerdown', 'touchend', 'keydown']) target.removeEventListener(e, go);
    };
    for (const e of ['pointerdown', 'touchend', 'keydown']) target.addEventListener(e, go);
    document.addEventListener('visibilitychange', () => {
      if (!this.ctx) return;
      if (document.hidden) void this.ctx.suspend();
      else void this.ctx.resume();
    });
  }

  /** Whether sound is running (after a gesture). */
  get running(): boolean {
    return this.ctx?.state === 'running';
  }

  get isMuted(): boolean {
    return this.muted;
  }

  /** Must run inside a user gesture: creates the context (or resumes it) and plays a moment of silence, which is what unlocks it on iOS. */
  unlock(): void {
    if (!this.ctx) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      this.ctx = ctx;
      const comp = ctx.createDynamicsCompressor();
      comp.connect(ctx.destination);
      this.out = ctx.createGain();
      this.out.gain.value = this.muted ? 0 : SOUND.master;
      this.out.connect(comp);
      // Two seconds of white noise, looped and sliced for tyres, steps and the murmur.
      const n = ctx.sampleRate * 2;
      this.noise = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = this.noise.getChannelData(0);
      let seed = 12345;
      for (let i = 0; i < n; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        d[i] = (seed / 0x7fffffff) * 2 - 1;
      }
      this.build();
    }
    const ctx = this.ctx;
    const silent = ctx.createBufferSource();
    silent.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    silent.connect(ctx.destination);
    silent.start(0);
    if (ctx.state !== 'running') void ctx.resume();
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (this.out && this.ctx) this.out.gain.setTargetAtTime(m ? 0 : SOUND.master, this.ctx.currentTime, 0.05);
  }

  /** Where the crossings with lights are (StreetLights order: crossingLights(map)), for their beeps. */
  setCrossings(points: Array<{ x: number; y: number; z: number }>): void {
    this.crossings = points;
    this.figures = new Uint8Array(points.length);
    this.nextBeep = new Float64Array(points.length);
  }

  /** The lights' state from a snapshot (StreetLights.write): what each crossing shows. */
  lights(state: Float32Array): void {
    const o = 1 + (state[0] ?? 0) * 2;
    for (let k = 0; k < this.figures.length && o + k * 3 < state.length; k++) this.figures[k] = state[o + k * 3]!;
  }

  /** A vehicles snapshot (VEHICLE_STRIDE floats each): speeds from how far each moved, horns as they start. */
  vehicles(buf: Float32Array, now: number): void {
    const seen = new Set<number>();
    for (let o = 0; o + VEHICLE_STRIDE <= buf.length; o += VEHICLE_STRIDE) {
      const id = buf[o + 9]!;
      seen.add(id);
      const x = buf[o]!;
      const y = buf[o + 1]!;
      const z = buf[o + 2]!;
      const horn = ((buf[o + 8]! | 0) & LIGHT_HORN) !== 0;
      const tr = this.tracks.get(id);
      if (tr) {
        const dt = (now - tr.t) / 1000;
        if (dt > 0.01) {
          const v = Math.hypot(x - tr.x, z - tr.z) / dt;
          tr.v += (Math.min(v, 40) - tr.v) * Math.min(1, dt / 0.3);
          tr.x = x;
          tr.y = y;
          tr.z = z;
          tr.t = now;
        }
        if (horn && !tr.horn) this.hornAt(id, x, y, z);
        tr.horn = horn;
      } else this.tracks.set(id, { x, y, z, v: 0, t: now, bus: buf[o + 7]! >= 300, horn });
    }
    for (const id of this.tracks.keys()) if (!seen.has(id)) this.tracks.delete(id);
  }

  /** Each frame: the listener (camera), people (an agents snapshot, AGENT_STRIDE floats each), and the player's feet if walking. */
  update(now: number, listener: Listener, agents: Float32Array | null, player: { x: number; y: number; z: number; grounded: boolean } | null): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || !this.out) return;
    const at = ctx.currentTime;
    this.listen(listener, at);
    this.engines(listener, at);
    this.beeps(listener, at);
    const L = listener;
    // Horns that have gone on too long, or whose vehicle has gone.
    for (const [id, h] of this.horns) {
      const tr = this.tracks.get(id);
      if (!tr || !tr.horn || at > h.until) {
        h.stop();
        this.horns.delete(id);
      }
    }
    // People: the murmur from everyone near, and the steps of the nearest few walking.
    let sum = 0;
    const walkers: Array<{ id: number; d: number; o: number }> = [];
    if (agents) {
      const R = SOUND.murmurRange;
      for (let o = 0; o + AGENT_STRIDE <= agents.length; o += AGENT_STRIDE) {
        const dx = agents[o]! - L.x;
        const dz = agents[o + 2]! - L.z;
        const dy = agents[o + 1]! - L.y;
        if (Math.abs(dy) > 4) continue;
        const d2 = dx * dx + dz * dz;
        if (d2 > R * R) continue;
        sum += 1 / Math.max(1, d2);
        const v = Math.hypot(agents[o + 3]!, agents[o + 4]!);
        if (v > 0.3 && d2 < 400) walkers.push({ id: agents[o + 9]!, d: d2, o });
      }
    }
    if (this.murmur) {
      const db = sum > 0 ? 10 * Math.log10(sum) : -100;
      const g = db <= SOUND.murmurFloor ? 0 : SOUND.murmurGain * Math.pow(10, Math.min(db, 12) / 20);
      this.murmur.gain.gain.setTargetAtTime(g, at, 0.4);
      this.murmur.panner.positionX.setTargetAtTime(L.x, at, 0.1);
      this.murmur.panner.positionY.setTargetAtTime(L.y + 1.5, at, 0.1);
      this.murmur.panner.positionZ.setTargetAtTime(L.z, at, 0.1);
    }
    const dt = this.last ? Math.min(0.1, (now - this.lastPlayer.t) / 1000) : 0;
    walkers.sort((a, b) => a.d - b.d);
    const keep = new Set<number>();
    for (const w of walkers.slice(0, SOUND.steppers)) {
      keep.add(w.id);
      const o = w.o;
      const v = Math.hypot(agents![o + 3]!, agents![o + 4]!);
      let ph = (this.steps.get(w.id) ?? Math.random()) + (dt * v) / SOUND.stepLength;
      if (ph >= 1) {
        ph -= 1;
        this.step(agents![o]!, agents![o + 1]!, agents![o + 2]!, 0.5, at);
      }
      this.steps.set(w.id, ph);
    }
    for (const id of this.steps.keys()) if (!keep.has(id)) this.steps.delete(id);
    // The player's own steps.
    if (player) {
      const lp = this.lastPlayer;
      const v = dt > 0 ? Math.hypot(player.x - lp.x, player.z - lp.z) / dt : 0;
      lp.v += (Math.min(v, 10) - lp.v) * Math.min(1, dt / 0.15);
      lp.x = player.x;
      lp.z = player.z;
      if (player.grounded && lp.v > 0.4) {
        this.playerStep += (dt * lp.v) / SOUND.stepLength;
        if (this.playerStep >= 1) {
          this.playerStep -= 1;
          this.step(player.x, player.y, player.z, 0.8, at);
        }
      }
    }
    this.lastPlayer.t = now;
    this.last = listener;
  }

  private build(): void {
    const ctx = this.ctx!;
    for (let k = 0; k < SOUND.engines; k++) {
      const panner = this.panner();
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = SOUND.idleHz;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 250;
      const engine = ctx.createGain();
      engine.gain.value = 0;
      osc.connect(filter).connect(engine).connect(panner);
      const src = this.loop();
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.value = 900;
      band.Q.value = 0.6;
      const tyre = ctx.createGain();
      tyre.gain.value = 0;
      src.connect(band).connect(tyre).connect(panner);
      osc.start();
      this.voices.push({ id: -1, osc, filter, engine, tyre, panner });
    }
    // The murmur: noise shaped like voices (a band round 500 Hz), slowly wavering.
    const src = this.loop();
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 500;
    band.Q.value = 0.8;
    const low = ctx.createBiquadFilter();
    low.type = 'lowpass';
    low.frequency.value = 1400;
    const waver = ctx.createGain();
    waver.gain.value = 0.8;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 3.1;
    const depth = ctx.createGain();
    depth.gain.value = 0.25;
    lfo.connect(depth).connect(waver.gain);
    lfo.start();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const panner = this.panner();
    panner.refDistance = 100; // all round the listener: no fall-off of its own
    src.connect(band).connect(low).connect(waver).connect(gain).connect(panner);
    this.murmur = { gain, panner };
  }

  private panner(): PannerNode {
    const p = this.ctx!.createPanner();
    p.panningModel = 'equalpower';
    p.distanceModel = 'inverse';
    p.refDistance = 2;
    p.rolloffFactor = 1;
    p.maxDistance = 200;
    p.connect(this.out!);
    return p;
  }

  private loop(): AudioBufferSourceNode {
    const s = this.ctx!.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.loopStart = Math.random();
    s.start(0, Math.random() * 1.5);
    return s;
  }

  private listen(L: Listener, at: number): void {
    const l = this.ctx!.listener;
    const fx = -Math.sin(L.yaw);
    const fz = -Math.cos(L.yaw);
    if (l.positionX) {
      l.positionX.setTargetAtTime(L.x, at, 0.02);
      l.positionY.setTargetAtTime(L.y, at, 0.02);
      l.positionZ.setTargetAtTime(L.z, at, 0.02);
      l.forwardX.setTargetAtTime(fx, at, 0.02);
      l.forwardY.setTargetAtTime(0, at, 0.02);
      l.forwardZ.setTargetAtTime(fz, at, 0.02);
      l.upX.value = 0;
      l.upY.value = 1;
      l.upZ.value = 0;
    } else {
      // Older Safari.
      l.setPosition(L.x, L.y, L.z);
      l.setOrientation(fx, 0, fz, 0, 1, 0);
    }
  }

  /** The nearest vehicles get the engine voices; a voice keeps its vehicle while it stays among them. */
  private engines(L: Listener, at: number): void {
    const R = SOUND.engineRange;
    const near = [...this.tracks.entries()]
      .map(([id, t]) => ({ id, t, d: Math.hypot(t.x - L.x, t.z - L.z) }))
      .filter((e) => e.d < R)
      .sort((a, b) => a.d - b.d)
      .slice(0, this.voices.length);
    const want = new Set(near.map((e) => e.id));
    for (const v of this.voices) if (v.id >= 0 && !want.has(v.id)) v.id = -1;
    for (const e of near) {
      let v = this.voices.find((x) => x.id === e.id);
      if (!v) {
        v = this.voices.find((x) => x.id < 0);
        if (!v) continue;
        v.id = e.id;
        v.panner.positionX.value = e.t.x;
        v.panner.positionY.value = e.t.y + 0.5;
        v.panner.positionZ.value = e.t.z;
      }
      const t = e.t;
      v.panner.positionX.setTargetAtTime(t.x, at, 0.05);
      v.panner.positionY.setTargetAtTime(t.y + 0.5, at, 0.05);
      v.panner.positionZ.setTargetAtTime(t.z, at, 0.05);
      const hz = (SOUND.idleHz + SOUND.hzPerMs * Math.min(t.v, 15)) * (t.bus ? 0.7 : 1);
      v.osc.frequency.setTargetAtTime(hz, at, 0.2);
      v.filter.frequency.setTargetAtTime(200 + 25 * t.v, at, 0.2);
      v.engine.gain.setTargetAtTime((t.bus ? 0.16 : 0.08) * (0.7 + 0.03 * Math.min(t.v, 10)), at, 0.2);
      const tyre = Math.max(0, Math.min(1, (t.v - SOUND.tyreFrom) / (SOUND.tyreFull - SOUND.tyreFrom)));
      v.tyre.gain.setTargetAtTime(0.12 * tyre, at, 0.2);
    }
    for (const v of this.voices) {
      if (v.id >= 0) continue;
      v.engine.gain.setTargetAtTime(0, at, 0.2);
      v.tyre.gain.setTargetAtTime(0, at, 0.2);
    }
  }

  private hornAt(id: number, x: number, y: number, z: number): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || this.horns.has(id)) return;
    const at = ctx.currentTime;
    const panner = this.panner();
    panner.positionX.value = x;
    panner.positionY.value = y + 0.8;
    panner.positionZ.value = z;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.25, at + 0.02);
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 1500;
    band.Q.value = 0.4;
    band.connect(gain).connect(panner);
    const oscs = SOUND.horn.map((hz) => {
      const o = ctx.createOscillator();
      o.type = 'square';
      o.frequency.value = hz;
      o.connect(band);
      o.start(at);
      return o;
    });
    this.horns.set(id, {
      until: at + SOUND.hornMax,
      stop: () => {
        const t = ctx.currentTime;
        gain.gain.setTargetAtTime(0, t, 0.02);
        for (const o of oscs) o.stop(t + 0.15);
        oscs[0]!.onended = () => panner.disconnect();
      },
    });
  }

  /** The crossings near the listener: ticks on the green figure, a locator tone otherwise. */
  private beeps(L: Listener, at: number): void {
    for (let k = 0; k < this.crossings.length; k++) {
      const c = this.crossings[k]!;
      if (Math.hypot(c.x - L.x, c.z - L.z) > SOUND.crossingRange || Math.abs(c.y - L.y) > 4) continue;
      const walk = this.figures[k] === 1;
      while (this.nextBeep[k]! < at + 0.1) {
        const t = Math.max(at, this.nextBeep[k]!);
        this.pip(c.x, c.y, c.z, walk ? SOUND.tickHz : SOUND.locatorHz, walk ? 0.012 : 0.04, walk ? 0.12 : 0.05, t);
        this.nextBeep[k] = t + (walk ? 1 / SOUND.ticks : 1);
      }
      // The figure turned green with a locator tone still to come: tick from now.
      if (walk && this.nextBeep[k]! > at + 1 / SOUND.ticks + 0.1) this.nextBeep[k] = at;
    }
  }

  private pip(x: number, y: number, z: number, hz: number, len: number, level: number, t: number): void {
    const ctx = this.ctx!;
    const panner = this.panner();
    panner.positionX.value = x;
    panner.positionY.value = y + 1.1;
    panner.positionZ.value = z;
    const o = ctx.createOscillator();
    o.type = 'square';
    o.frequency.value = hz;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level, t + 0.002);
    g.gain.setValueAtTime(level, t + len);
    g.gain.linearRampToValueAtTime(0, t + len + 0.004);
    o.connect(g).connect(panner);
    o.start(t);
    o.stop(t + len + 0.01);
    o.onended = () => panner.disconnect();
  }

  /** One footstep: a short burst of filtered noise. */
  private step(x: number, y: number, z: number, level: number, t: number): void {
    const ctx = this.ctx!;
    const panner = this.panner();
    panner.positionX.value = x;
    panner.positionY.value = y;
    panner.positionZ.value = z;
    const s = ctx.createBufferSource();
    s.buffer = this.noise;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 1200 + Math.random() * 800;
    band.Q.value = 1.2;
    const g = ctx.createGain();
    const peak = 0.12 * level;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    s.connect(band).connect(g).connect(panner);
    s.start(t, Math.random() * 1.8, 0.09);
    s.onended = () => panner.disconnect();
  }
}
