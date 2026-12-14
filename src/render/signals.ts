/**
 * Lights the map's signal heads (SignalDef): red, amber and green for drivers; for people
 * crossing, a red and a green figure, a countdown while the crossing clears, and a push-button
 * box on the pole with its "wait" lamp.
 *
 * The heads follow the same plans as the simulation (signalPlans, crossingLights). A stage on
 * demand moves a plan's offset as the simulation runs (SignalBank in src/traffic/signals.ts), so
 * the simulation sends the lights' state with its snapshots (StreetLights.write) and setState
 * applies it to the plans here; between snapshots, and without any, the heads follow the clock.
 *
 * A vehicle head shows the approach of the drivers it faces. A pedestrian head belongs to a
 * crossing with lights (or follows its junction's plan): the green figure while people may start
 * across, then the red figure flashing with the seconds left to clear, then the red figure.
 */
import { BoxGeometry, CanvasTexture, Group, Mesh, MeshStandardMaterial, PlaneGeometry, SRGBColorSpace } from 'three/webgpu';
import { allPlans, crossingLights, signalPlans } from '../traffic/lanes';
import { figureAt, lightAt, type SignalPlan } from '../traffic/signals';
import { readLights } from '../traffic/street';
import type { MapDef } from '../world/map';
import type { Approach } from '../world/streets';

interface Head {
  plan: SignalPlan;
  /** Vehicles: the approach shown; pedestrians: the axis of the road crossed. */
  approach: Approach;
  axis: 'x' | 'z';
  clearance: number;
  pedestrian: boolean;
  lamps: Mesh[];
  /** What's lit now (a code per kind), -1 none. */
  lit: number;
  /** Pedestrian heads: the crossing (crossingLights index, -1 none), the countdown panel and the button's "wait" lamp. */
  crossing: number;
  count?: { mesh: Mesh; ctx: CanvasRenderingContext2D; tex: CanvasTexture; shown: number };
  wait?: Mesh;
}

const COLORS = { red: '#ff2a1a', amber: '#ffaa10', green: '#2cff6a' } as const;

export class SignalLamps {
  readonly group = new Group();
  private heads: Head[] = [];
  private plans: SignalPlan[] = [];
  /** Per crossing (crossingLights order): its "wait" lamp lit, from the last state. */
  private lampLit = new Uint8Array(0);
  /** The clock of the last state (s), or NaN: the heads never run ahead of what the simulation has decided. */
  private stateClock = NaN;
  private readonly lamp = new BoxGeometry(0.2, 0.2, 0.04);
  private readonly box = new BoxGeometry(0.14, 0.24, 0.1);
  private readonly smallLamp = new BoxGeometry(0.08, 0.04, 0.02);
  private readonly panel = new PlaneGeometry(0.2, 0.16);
  private readonly off = new MeshStandardMaterial({ color: '#1c1c1c', roughness: 0.6 });
  private readonly boxMat = new MeshStandardMaterial({ color: '#c9b44a', roughness: 0.7 });
  private readonly on = {
    red: new MeshStandardMaterial({ color: COLORS.red, emissive: COLORS.red, emissiveIntensity: 2.6 }),
    amber: new MeshStandardMaterial({ color: COLORS.amber, emissive: COLORS.amber, emissiveIntensity: 2.6 }),
    green: new MeshStandardMaterial({ color: COLORS.green, emissive: COLORS.green, emissiveIntensity: 2.6 }),
  };
  private readonly fig = { figure: 'wait' as 'walk' | 'clear' | 'wait', left: 0 };

  setMap(map: MapDef): void {
    for (const h of this.heads) {
      for (const m of h.lamps) this.group.remove(m);
      if (h.count) {
        this.group.remove(h.count.mesh);
        h.count.tex.dispose();
        (h.count.mesh.material as MeshStandardMaterial).dispose();
      }
    }
    this.group.clear();
    this.heads = [];
    this.stateClock = NaN;
    const plans = signalPlans(map);
    this.plans = allPlans(map);
    const list = crossingLights(map);
    this.lampLit = new Uint8Array(list.length);
    if (!plans.size && !list.length) return;
    const lights = new Map(list.map((c, k) => [c.id, { c, k }]));
    for (const sd of map.signals ?? []) {
      let plan: SignalPlan | undefined;
      let axis: 'x' | 'z' = 'x';
      let clearance = 5;
      let crossing = -1;
      const pedestrian = sd.for === 'pedestrians';
      if (sd.junction) plan = plans.get(sd.junction);
      if (sd.crossing) {
        const e = lights.get(sd.crossing);
        if (e) {
          axis = e.c.axis;
          plan = e.c.plan;
          clearance = e.c.clearance;
          crossing = e.k;
        }
      }
      if (!plan) continue;
      // The head (see streets.signal): a box on the pole, its face towards f.
      const fx = -Math.sin(sd.yaw);
      const fz = -Math.cos(sd.yaw);
      const hx = sd.position.x + fx * 0.15;
      const hz = sd.position.z + fz * 0.15;
      const top = sd.position.y + 3;
      const n = pedestrian ? 2 : 3;
      const lamps: Mesh[] = [];
      for (let k = 0; k < n; k++) {
        const m = new Mesh(this.lamp, this.off);
        m.position.set(hx + fx * 0.18, top - 0.15 - k * 0.3, hz + fz * 0.18);
        m.rotation.y = sd.yaw;
        lamps.push(m);
        this.group.add(m);
      }
      // Drivers who see it head the other way from its face.
      const approach: Approach = Math.abs(fx) > Math.abs(fz) ? (fx < 0 ? '+x' : '-x') : fz < 0 ? '+z' : '-z';
      const head: Head = { plan, approach, axis, clearance, pedestrian, lamps, lit: -2, crossing };
      if (pedestrian) {
        // The countdown under the figures.
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 48;
        const ctx = canvas.getContext('2d')!;
        const tex = new CanvasTexture(canvas);
        tex.colorSpace = SRGBColorSpace;
        const mat = new MeshStandardMaterial({ color: '#000000', emissive: '#ffffff', emissiveMap: tex, emissiveIntensity: 1.8, roughness: 0.8 });
        const mesh = new Mesh(this.panel, mat);
        mesh.position.set(hx + fx * 0.205, top - 0.15 - 2 * 0.3 + 0.02, hz + fz * 0.205);
        mesh.rotation.y = sd.yaw;
        this.group.add(mesh);
        head.count = { mesh, ctx, tex, shown: -2 };
        this.drawCount(head, -1);
        if (crossing >= 0) {
          // The push-button box at hand height, and its "wait" lamp.
          const b = new Mesh(this.box, this.boxMat);
          b.position.set(sd.position.x + fx * 0.12, sd.position.y + 1.1, sd.position.z + fz * 0.12);
          b.rotation.y = sd.yaw;
          this.group.add(b);
          const w = new Mesh(this.smallLamp, this.off);
          w.position.set(sd.position.x + fx * 0.175, sd.position.y + 1.17, sd.position.z + fz * 0.175);
          w.rotation.y = sd.yaw;
          this.group.add(w);
          head.wait = w;
        }
      }
      this.heads.push(head);
    }
  }

  /** The simulation's lights (StreetLights.write): stages on demand, and which "wait" lamps are lit. */
  setState(state: Float32Array, clock?: number): void {
    this.stateClock = clock ?? NaN;
    const o = readLights(state, this.plans);
    const n = Math.min(this.lampLit.length, Math.floor((state.length - o) / 3));
    for (let k = 0; k < n; k++) this.lampLit[k] = state[o + k * 3 + 2]! > 0 ? 1 : 0;
  }

  /** Lights every head for world time t (s since midnight). */
  update(t: number): void {
    // The renderer's clock runs a little ahead of the last snapshot; a stage on demand isn't decided
    // until the simulation gets there (a crossing resting on green would flash amber).
    if (this.stateClock === this.stateClock) t = Math.min(t, this.stateClock);
    const flash = Math.floor(t * 2) % 2 === 0;
    for (const h of this.heads) {
      let lit: number;
      if (h.pedestrian) {
        const f = figureAt(h.plan, h.axis, t, h.clearance, this.fig);
        // 0 red, 1 green, 2 red flashing (off this half second)
        lit = f.figure === 'walk' ? 1 : f.figure === 'clear' ? (flash ? 0 : 2) : 0;
        this.drawCount(h, f.figure === 'clear' ? Math.ceil(f.left) : -1);
        if (h.wait) {
          const on = this.lampLit[h.crossing] === 1 && f.figure !== 'walk';
          const m = on ? this.on.amber : this.off;
          if (h.wait.material !== m) h.wait.material = m;
        }
      } else {
        const l = lightAt(h.plan, h.approach, t).light;
        lit = l === 'red' ? 0 : l === 'amber' ? 1 : 2;
      }
      if (lit === h.lit) continue;
      h.lit = lit;
      h.lamps.forEach((m, k) => {
        if (h.pedestrian) m.material = lit === k ? (k === 0 ? this.on.red : this.on.green) : this.off;
        else m.material = k !== lit ? this.off : k === 0 ? this.on.red : k === 1 ? this.on.amber : this.on.green;
      });
    }
  }

  /** The countdown panel: seconds left, or blank (-1). */
  private drawCount(h: Head, secs: number): void {
    const c = h.count;
    if (!c || c.shown === secs) return;
    c.shown = secs;
    const { ctx } = c;
    ctx.fillStyle = '#050505';
    ctx.fillRect(0, 0, 64, 48);
    if (secs >= 0) {
      ctx.fillStyle = COLORS.amber;
      ctx.font = 'bold 40px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(Math.min(99, secs)), 32, 26);
    }
    c.tex.needsUpdate = true;
  }
}
