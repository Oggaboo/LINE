/**
 * First-person arms: the player's own two arms in front of the camera. They play the same
 * keyframed gestures as everyone else (src/sim/gestures.ts) when the player does something
 * (stepping in, shoving, waving, holding a phone up to film), and stay out of sight otherwise.
 *
 * Drawn on top of everything (no depth test), so they never poke into a wall. `visible` turns
 * them off (the engine panel's Arms toggle).
 */
import { BoxGeometry, Group, Mesh, MeshStandardNodeMaterial, type PerspectiveCamera } from 'three/webgpu';
import { gestureIndex, samplePose } from '../sim/gestures';

const UPPER = 0.3;
const FORE = 0.28;

interface Arm {
  shoulder: Group;
  elbow: Group;
}

export class Arms {
  readonly group = new Group();
  private readonly arms: [Arm, Arm];
  private readonly phone: Group;
  private gesture = 0;
  private start = 0;
  private until = 0;
  private amount = 0;
  private phoneUp = false;
  private readonly pose = new Float32Array(8);
  visible = true;

  constructor(skin = 0xc99272, sleeve = 0x2e3f5e) {
    const mat = (color: number) => {
      const m = new MeshStandardNodeMaterial({ color, roughness: 0.8, metalness: 0 });
      m.depthTest = false;
      m.depthWrite = false;
      return m;
    };
    const sleeveMat = mat(sleeve);
    const skinMat = mat(skin);
    const box = (w: number, h: number, d: number, m: MeshStandardNodeMaterial, y: number) => {
      const mesh = new Mesh(new BoxGeometry(w, h, d), m);
      mesh.position.y = y;
      mesh.renderOrder = 1000;
      mesh.frustumCulled = false;
      return mesh;
    };
    const makeArm = (side: 1 | -1): Arm => {
      const shoulder = new Group();
      shoulder.position.set(side * 0.2, -0.3, 0.06);
      shoulder.add(box(0.095, UPPER, 0.095, sleeveMat, -UPPER / 2));
      const elbow = new Group();
      elbow.position.y = -UPPER;
      elbow.add(box(0.085, FORE, 0.085, sleeveMat, -FORE / 2 + 0.03));
      elbow.add(box(0.08, 0.1, 0.045, skinMat, -FORE - 0.04));
      shoulder.add(elbow);
      this.group.add(shoulder);
      return { shoulder, elbow };
    };
    this.arms = [makeArm(1), makeArm(-1)];
    // A phone held up in front, screen towards the player (placed in view, where the right hand
    // is when filming: simpler than following the hand through two joints).
    this.phone = new Group();
    this.phone.add(box(0.075, 0.15, 0.012, mat(0x16181c), 0));
    const screen = box(0.066, 0.136, 0.002, mat(0x9cc7ee), 0);
    screen.position.z = 0.007;
    (screen.material as MeshStandardNodeMaterial).emissive.set(0x4d86bd);
    this.phone.add(screen);
    this.phone.position.set(0.11, -0.13, -0.36);
    this.phone.rotation.set(-0.12, -0.15, 0);
    this.phone.visible = false;
    this.group.add(this.phone);
  }

  /** Plays a gesture (by name) for `seconds`. */
  play(name: string, seconds = 1.2, now = performance.now()): void {
    const k = gestureIndex(name);
    if (k <= 0) return;
    if (k !== this.gesture || now > this.until) this.start = now;
    this.gesture = k;
    this.until = now + seconds * 1000;
  }

  /** Holds the phone up (filming) or puts it away. */
  setPhone(on: boolean): void {
    this.phoneUp = on;
  }

  get filming(): boolean {
    return this.phoneUp;
  }

  /** Follows the camera and animates; call once a frame. */
  update(camera: PerspectiveCamera, now: number, dt: number): void {
    this.group.position.copy(camera.position);
    this.group.quaternion.copy(camera.quaternion);
    const active = now < this.until || this.phoneUp;
    this.amount += ((active ? 1 : 0) - this.amount) * Math.min(1, dt * 9);
    const show = this.visible && this.amount > 0.01;
    this.group.visible = show;
    if (!show) return;
    const k = now < this.until ? this.gesture : gestureIndex('phone');
    samplePose(k, (now - this.start) / 1000, 0, this.amount, this.pose);
    // Arms hang down at rest (out of sight); a gesture's shoulder angle swings them forward and up.
    const [r, l] = this.arms;
    r.shoulder.rotation.set(this.pose[0]!, 0, 0.08);
    r.elbow.rotation.x = this.pose[1]!;
    l.shoulder.rotation.set(this.pose[2]!, 0, -0.08);
    l.elbow.rotation.x = this.pose[3]!;
    this.phone.visible = this.phoneUp && k === gestureIndex('phone') && this.amount > 0.6;
  }
}
