/**
 * The sky: aircraft on their flight paths (src/time/flights.ts), drawn from the clock.
 *
 * A plane 300 m up and a kilometre away is far beyond the camera's range and the fog. Each one is
 * drawn closer along the same line of sight and shrunk in proportion (so it covers the same part of
 * the view), at a distance still beyond the buildings, so they hide it as they should; its
 * materials ignore the fog. Greybox airliners: fuselage, swept wings, engines, tail, gear down,
 * landing and navigation lights, a flashing strobe.
 */
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, type PerspectiveCamera } from 'three/webgpu';
import { flightAttitude, flightPosition, type FlightDef } from '../time/flights';

/** Planes farther than this are drawn at this distance, scaled down to match (m). */
const DRAW_AT = 320;

// Seen from below, a white airliner is lit by the sky and the ground, not left black: some fill.
const body = new MeshStandardMaterial({ color: '#eef0f3', roughness: 0.55, metalness: 0.05, emissive: '#8a9099', emissiveIntensity: 0.55, fog: false });
const grey = new MeshStandardMaterial({ color: '#b9bec6', roughness: 0.6, emissive: '#6d727a', emissiveIntensity: 0.5, fog: false });
const dark = new MeshStandardMaterial({ color: '#30353d', roughness: 0.8, fog: false });
const white = new MeshBasicMaterial({ color: '#fffbe8', fog: false });
const red = new MeshBasicMaterial({ color: '#ff2a2a', fog: false });
const green = new MeshBasicMaterial({ color: '#2aff6a', fog: false });

function box(w: number, h: number, d: number, m: MeshStandardMaterial | MeshBasicMaterial, x: number, y: number, z: number, ry = 0): Mesh {
  const mesh = new Mesh(new BoxGeometry(w, h, d), m);
  mesh.position.set(x, y, z);
  mesh.rotation.y = ry;
  return mesh;
}

/** A narrow-body airliner about 38 m long and 36 m across, nose towards -z (built once, then cloned). */
function airliner(): Group {
  const g = new Group();
  g.add(box(3.9, 4.0, 30, body, 0, 0, 0)); // fuselage
  g.add(box(3.0, 3.0, 4, body, 0, -0.2, -17)); // nose
  g.add(box(2.2, 2.4, 4, body, 0, 0.5, 17)); // tail cone
  g.add(box(2.6, 0.6, 1.0, dark, 0, 0.9, -18.6)); // cockpit windows
  for (const side of [-1, 1]) {
    // Swept wing: two boxes, root and outer panel.
    g.add(box(8, 0.5, 6.2, body, side * 5.5, -1.2, 1.5, side * 0.32));
    g.add(box(10, 0.35, 3.4, body, side * 13.5, -0.9, 5.4, side * 0.4));
    g.add(box(2.3, 2.3, 4.2, grey, side * 5.9, -2.6, -1.5)); // engine
    g.add(box(0.8, 1.6, 0.3, body, side * 17.8, -0.2, 7.2)); // winglet
    g.add(box(5.4, 0.3, 2.4, body, side * 3.6, 1.0, 16.5, side * 0.5)); // tailplane
    g.add(box(0.5, 1.6, 0.9, dark, side * 2.6, -3.0, 2.5)); // main gear
    g.add(box(0.5, 0.5, 0.5, side < 0 ? red : green, side * 18.2, -0.6, 7.0)); // navigation lights
    g.add(box(0.5, 0.5, 0.6, white, side * 3.2, -1.5, -1.2)); // landing lights
  }
  g.add(box(0.5, 6.5, 5.5, body, 0, 4.6, 15.5)); // fin
  g.add(box(0.4, 1.4, 0.6, dark, 0, -2.7, -14)); // nose gear
  const strobe = box(0.5, 0.5, 0.5, white, 0, 2.3, 0);
  strobe.name = 'strobe';
  g.add(strobe);
  g.traverse((o) => {
    o.castShadow = false;
    o.receiveShadow = false;
  });
  return g;
}

let model: Group | null = null;

export class SkyLayer {
  readonly group = new Group();
  private planes: Array<{ f: FlightDef; group: Group; strobe: Mesh; yaw: number; pitch: number }> = [];
  private readonly p = new Float64Array(3);

  /** The flights to draw (replaces any before). */
  setFlights(flights: readonly FlightDef[]): void {
    for (const pl of this.planes) this.group.remove(pl.group);
    this.planes = flights.map((f) => {
      const group = (model ??= airliner()).clone();
      group.visible = false;
      this.group.add(group);
      const att = flightAttitude(f);
      // On approach the nose is a little up while the path goes down.
      return { f, group, strobe: group.getObjectByName('strobe') as Mesh, yaw: att.yaw, pitch: att.pitch + 0.09 };
    });
  }

  /** Places every plane in the air at world time `time` (s since midnight), seen from `camera`. */
  update(time: number, camera: PerspectiveCamera): void {
    const c = camera.position;
    for (const pl of this.planes) {
      if (!flightPosition(pl.f, time, this.p)) {
        pl.group.visible = false;
        continue;
      }
      const dx = this.p[0]! - c.x;
      const dy = this.p[1]! - c.y;
      const dz = this.p[2]! - c.z;
      const d = Math.hypot(dx, dy, dz);
      const k = d > DRAW_AT ? DRAW_AT / d : 1;
      pl.group.visible = true;
      pl.group.position.set(c.x + dx * k, c.y + dy * k, c.z + dz * k);
      pl.group.scale.setScalar(k);
      pl.group.rotation.set(pl.pitch, pl.yaw, 0, 'YXZ');
      pl.strobe.visible = time % 1.3 < 0.08;
    }
  }
}
