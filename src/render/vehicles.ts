/**
 * Draws vehicles from the simulation's snapshots (VEHICLE_STRIDE floats each, see
 * src/traffic/traffic.ts): an instanced body and cabin in the car's paint, tail and head lamps,
 * brake lights while braking, indicators blinking before a turn or during a lane change, hazards
 * (both sides) on a vehicle double-parked, and buses as one tall box with a band of windows.
 * Positions are interpolated between snapshots by vehicle id. Vehicle LOD: beyond FAR metres a
 * vehicle is its body alone; beyond CULL, or out of view, nothing.
 */
import { BoxGeometry, Color, DynamicDrawUsage, Frustum, InstancedMesh, Matrix4, MeshStandardMaterial, type PerspectiveCamera } from 'three/webgpu';
import { LIGHT_BRAKE, LIGHT_HAZARD, LIGHT_LEFT, LIGHT_RIGHT, VEHICLE_STRIDE } from '../traffic/traffic';

/** Most vehicles drawn. */
const MAX = 2048;
/** Beyond this (m) a vehicle is its body only. */
const FAR = 70;
/** Beyond this (m) it isn't drawn. */
const CULL = 260;
/** Indicators: one flash every this many ms (about 90 a minute), lit for the first part. */
const BLINK_MS = 660;
const BLINK_ON = 360;

/** Car paints, about as common as on the road (white, black, greys and silver first). */
const PAINT = ['#e8e8e4', '#1c1e21', '#85898e', '#b9bdc1', '#e8e8e4', '#24272b', '#2a4a7a', '#8a1d1d', '#9a9ea3', '#3e5640', '#5a4636', '#1f3550'];
const VAN = ['#f0f0ec', '#e2e2de', '#c8cbcf', '#2c3e66'];
const TAXI = '#f0c21a';
const BUS = '#b8282a';

/** Parts with a local offset and size (fractions of the vehicle's length, width, height). */
interface Part {
  mesh: InstancedMesh;
  count: number;
}

export class VehicleMeshes {
  private readonly body: Part;
  private readonly cabin: Part;
  private readonly tail: Part;
  private readonly head: Part;
  private readonly brake: Part;
  private readonly blink: Part;
  readonly meshes: InstancedMesh[];
  private prev: Float32Array | null = null;
  private curr: Float32Array | null = null;
  private currAt = 0;
  private readonly prevRow = new Map<number, number>();
  private readonly frustum = new Frustum();
  private readonly pv = new Matrix4();
  private readonly color = new Color();
  /** Vehicles drawn last frame (for the HUD), and of them, in full. */
  readonly stats = { total: 0, drawn: 0, full: 0 };

  constructor() {
    const unit = new BoxGeometry(1, 1, 1);
    const part = (mat: MeshStandardMaterial, n: number, shadow: boolean): Part => {
      const mesh = new InstancedMesh(unit, mat, n);
      mesh.instanceMatrix.setUsage(DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.castShadow = shadow;
      mesh.receiveShadow = shadow;
      mesh.count = 0;
      return { mesh, count: 0 };
    };
    this.body = part(new MeshStandardMaterial({ color: '#ffffff', roughness: 0.4, metalness: 0.25 }), MAX, true);
    this.cabin = part(new MeshStandardMaterial({ color: '#2a3036', roughness: 0.15, metalness: 0.6 }), MAX, true);
    this.tail = part(new MeshStandardMaterial({ color: '#5a0d0d', emissive: '#7a1010', emissiveIntensity: 0.6 }), MAX * 2, false);
    this.head = part(new MeshStandardMaterial({ color: '#f4f1e6', emissive: '#fff6dc', emissiveIntensity: 0.5 }), MAX * 2, false);
    this.brake = part(new MeshStandardMaterial({ color: '#ff2a1a', emissive: '#ff1a0a', emissiveIntensity: 2.4 }), MAX * 2, false);
    this.blink = part(new MeshStandardMaterial({ color: '#ffb020', emissive: '#ff9a00', emissiveIntensity: 2.6 }), MAX * 4, false);
    // Instance colours on the body (paint); created by the first setColorAt.
    this.body.mesh.setColorAt(0, this.color.set('#ffffff'));
    this.meshes = [this.body, this.cabin, this.tail, this.head, this.brake, this.blink].map((p) => p.mesh);
  }

  /** Called when a snapshot arrives (or a replay frame comes up). */
  push(vehicles: Float32Array, now: number): void {
    this.prev = this.curr ?? vehicles;
    this.curr = vehicles;
    this.currAt = now;
    this.prevRow.clear();
    const a = this.prev;
    for (let o = 0, k = 0; o < a.length; o += VEHICLE_STRIDE, k++) this.prevRow.set(a[o + 9]!, k);
  }

  clear(): void {
    this.prev = this.curr = null;
    for (const m of this.meshes) m.count = 0;
    this.stats.total = this.stats.drawn = this.stats.full = 0;
  }

  /** Writes interpolated, culled instances. `tickMs` is the time between snapshots. */
  update(now: number, tickMs: number, camera: PerspectiveCamera): void {
    const b = this.curr;
    for (const p of [this.body, this.cabin, this.tail, this.head, this.brake, this.blink]) p.count = 0;
    if (!b) {
      for (const m of this.meshes) m.count = 0;
      return;
    }
    const a = this.prev!;
    const t = Math.min(1, Math.max(0, (now - this.currAt) / Math.max(1, tickMs)));
    camera.updateMatrixWorld();
    this.pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.pv);
    const planes = this.frustum.planes;
    const cx = camera.position.x;
    const cz = camera.position.z;
    const blinkOn = now % BLINK_MS < BLINK_ON;
    const n = Math.min(MAX, b.length / VEHICLE_STRIDE);
    this.stats.total = n;
    let full = 0;
    for (let row = 0; row < n; row++) {
      const o = row * VEHICLE_STRIDE;
      let x = b[o]!;
      let y = b[o + 1]!;
      let z = b[o + 2]!;
      let yaw = b[o + 3]!;
      const pr = this.prevRow.get(b[o + 9]!);
      if (pr !== undefined) {
        const p = pr * VEHICLE_STRIDE;
        x = a[p]! + (x - a[p]!) * t;
        y = a[p + 1]! + (y - a[p + 1]!) * t;
        z = a[p + 2]! + (z - a[p + 2]!) * t;
        let d = yaw - a[p + 3]!;
        d -= Math.round(d / (2 * Math.PI)) * 2 * Math.PI;
        yaw = a[p + 3]! + d * t;
      }
      const dist = Math.hypot(x - cx, z - cz);
      if (dist > CULL) continue;
      let visible = true;
      for (const pl of planes) {
        if (pl.normal.x * x + pl.normal.y * (y + 0.8) + pl.normal.z * z + pl.constant < -3) {
          visible = false;
          break;
        }
      }
      if (!visible) continue;
      const L = b[o + 4]!;
      const W = b[o + 5]!;
      const H = b[o + 6]!;
      const paint = b[o + 7]!;
      const lights = b[o + 8]! | 0;
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      const bus = paint >= 300;
      const van = (paint >= 100 && paint < 200) || bus;
      const taxi = paint >= 200 && paint < 300;
      // Body: from 0.22 m off the road; a van or a bus is one tall box, a car a lower body and a cabin.
      const bodyH = van ? H - 0.25 : H * 0.42;
      const k = this.body.count++;
      put(this.body.mesh, k, x, y, z, c, s, 0, 0.22 + bodyH / 2, 0, W, bodyH, L);
      this.color.set(bus ? BUS : taxi ? TAXI : van ? VAN[(paint - 100) % VAN.length]! : PAINT[paint % PAINT.length]!);
      this.body.mesh.setColorAt(k, this.color);
      if (dist > FAR) continue;
      full++;
      if (!van) put(this.cabin.mesh, this.cabin.count++, x, y, z, c, s, 0, 0.22 + bodyH + (H - 0.22 - bodyH) / 2, 0.08 * L, W * 0.9, H - 0.22 - bodyH, L * 0.52);
      else if (bus) put(this.cabin.mesh, this.cabin.count++, x, y, z, c, s, 0, H * 0.62, 0, W + 0.02, H * 0.3, L * 0.9); // a band of windows down both sides
      else put(this.cabin.mesh, this.cabin.count++, x, y, z, c, s, 0, H * 0.62, -L / 2 - 0.005, W * 0.86, H * 0.28, 0.02);
      // Lamps: at the corners, front (local -z) and back (+z).
      const ly = 0.22 + Math.min(bodyH, 0.6) * 0.7;
      const hw = W / 2 - 0.22;
      const back = L / 2 + 0.01;
      for (const side of [-1, 1]) {
        put(this.tail.mesh, this.tail.count++, x, y, z, c, s, side * hw, ly, back, 0.3, 0.12, 0.04);
        put(this.head.mesh, this.head.count++, x, y, z, c, s, side * hw, ly, -back, 0.3, 0.12, 0.04);
        if (lights & LIGHT_BRAKE) put(this.brake.mesh, this.brake.count++, x, y, z, c, s, side * hw, ly, back + 0.01, 0.32, 0.14, 0.04);
      }
      // Indicators blink on the turning side, front and back corners. Left of heading is local -x.
      // Hazards: both sides at once.
      if (blinkOn && lights & (LIGHT_LEFT | LIGHT_RIGHT | LIGHT_HAZARD)) {
        for (const side of [-1, 1]) {
          if (!(lights & LIGHT_HAZARD) && !(lights & (side < 0 ? LIGHT_LEFT : LIGHT_RIGHT))) continue;
          const ix = side * (W / 2 - 0.04);
          put(this.blink.mesh, this.blink.count++, x, y, z, c, s, ix, ly, back + 0.02, 0.1, 0.1, 0.04);
          put(this.blink.mesh, this.blink.count++, x, y, z, c, s, ix, ly, -back - 0.02, 0.1, 0.1, 0.04);
        }
      }
    }
    for (const p of [this.body, this.cabin, this.tail, this.head, this.brake, this.blink]) {
      p.mesh.count = p.count;
      p.mesh.instanceMatrix.needsUpdate = true;
    }
    if (this.body.mesh.instanceColor) this.body.mesh.instanceColor.needsUpdate = true;
    this.stats.drawn = this.body.count;
    this.stats.full = full;
  }
}

/**
 * Instance k of `mesh`: a box of size (sx, sy, sz) at local offset (ox, oy, oz) from a vehicle at
 * (x, y, z) turned by yaw (cos c, sin s; 0 faces -z, its front at local -z).
 */
function put(mesh: InstancedMesh, k: number, x: number, y: number, z: number, c: number, s: number, ox: number, oy: number, oz: number, sx: number, sy: number, sz: number): void {
  const e = mesh.instanceMatrix.array as Float32Array;
  const o = k * 16;
  e[o] = c * sx;
  e[o + 1] = 0;
  e[o + 2] = -s * sx;
  e[o + 3] = 0;
  e[o + 4] = 0;
  e[o + 5] = sy;
  e[o + 6] = 0;
  e[o + 7] = 0;
  e[o + 8] = s * sz;
  e[o + 9] = 0;
  e[o + 10] = c * sz;
  e[o + 11] = 0;
  e[o + 12] = x + c * ox + s * oz;
  e[o + 13] = y + oy;
  e[o + 14] = z - s * ox + c * oz;
  e[o + 15] = 1;
}
