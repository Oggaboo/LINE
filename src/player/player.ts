/**
 * First-person player: a Rapier kinematic capsule driven by a character controller.
 * Collides with every map primitive flagged `collide` (stairs are ramps, see world/map.ts).
 */
import RAPIER from '@dimforge/rapier3d-compat';
import type { Vec3 } from '../core/math';
import { primVertices } from '../world/geometry';
import type { MapDef } from '../world/map';

export interface MoveInput {
  /** Strafe, -1 (left) to 1 (right). */
  x: number;
  /** Forward, -1 (back) to 1 (forward). */
  z: number;
  sprint: boolean;
  /** True on the frame jump was pressed. */
  jump: boolean;
  /** Fly mode only: -1 down, 1 up. */
  vertical: number;
}

const RADIUS = 0.3;
const HEIGHT = 1.8;
const HALF_SEGMENT = HEIGHT / 2 - RADIUS;
const EYE_HEIGHT = 1.62;
const WALK = 4.0;
const SPRINT = 7.5;
const FLY = 10;
const FLY_FAST = 25;
const GRAVITY = 22;
const JUMP_SPEED = 6.5;
const MAX_PITCH = Math.PI / 2 - 0.01;

let rapierReady: Promise<void> | null = null;
export function initPhysics(): Promise<void> {
  rapierReady ??= RAPIER.init();
  return rapierReady;
}

export class Player {
  private world: RAPIER.World;
  private body: RAPIER.RigidBody;
  private collider: RAPIER.Collider;
  /** One collider per door, filling the opening; enabled while the door is shut. */
  private doorColliders: RAPIER.Collider[] = [];
  private controller: RAPIER.KinematicCharacterController;
  private vy = 0;
  yaw = 0;
  pitch = 0;
  grounded = false;
  flying = false;
  private spawn: { position: Vec3; yaw: number };

  constructor(map: MapDef) {
    this.spawn = map.spawn;
    this.world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    for (const prim of map.prims) {
      if (!prim.collide) continue;
      if (prim.kind === 'box') {
        const { min: a, max: b } = prim;
        this.world.createCollider(
          RAPIER.ColliderDesc.cuboid((b.x - a.x) / 2, (b.y - a.y) / 2, (b.z - a.z) / 2).setTranslation(
            (a.x + b.x) / 2,
            (a.y + b.y) / 2,
            (a.z + b.z) / 2,
          ),
        );
      } else {
        const pts = new Float32Array(primVertices(prim).flatMap((v) => [v.x, v.y, v.z]));
        const desc = RAPIER.ColliderDesc.convexHull(pts);
        if (desc) this.world.createCollider(desc);
      }
    }
    const p = map.spawn.position;
    this.body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, p.y + HEIGHT / 2 + 0.05, p.z),
    );
    for (const d of map.doors ?? []) {
      const hw = d.width / 2;
      const hd = d.depth / 2;
      const desc = d.axis === 'x' ? RAPIER.ColliderDesc.cuboid(hw, d.height / 2, hd) : RAPIER.ColliderDesc.cuboid(hd, d.height / 2, hw);
      const c = this.world.createCollider(desc.setTranslation(d.position.x, d.position.y + d.height / 2, d.position.z));
      c.setEnabled(d.state === 'closed' || d.state === 'locked');
      this.doorColliders.push(c);
    }
    this.collider = this.world.createCollider(RAPIER.ColliderDesc.capsule(HALF_SEGMENT, RADIUS), this.body);
    this.controller = this.world.createCharacterController(0.02);
    this.controller.enableAutostep(0.35, 0.15, false);
    this.controller.enableSnapToGround(0.4);
    this.controller.setMaxSlopeClimbAngle((46 * Math.PI) / 180);
    this.controller.setMinSlopeSlideAngle((50 * Math.PI) / 180);
    this.controller.setSlideEnabled(true);
    this.yaw = map.spawn.yaw;
    this.world.step(); // register colliders with the query pipeline
  }

  /** Feet position. */
  get position(): Vec3 {
    const t = this.body.translation();
    return { x: t.x, y: t.y - HEIGHT / 2, z: t.z };
  }

  get eye(): Vec3 {
    const p = this.position;
    return { x: p.x, y: p.y + EYE_HEIGHT, z: p.z };
  }

  look(dYaw: number, dPitch: number): void {
    this.yaw -= dYaw;
    this.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, this.pitch - dPitch));
  }

  respawn(): void {
    const p = this.spawn.position;
    this.body.setTranslation({ x: p.x, y: p.y + HEIGHT / 2 + 0.05, z: p.z }, true);
    this.yaw = this.spawn.yaw;
    this.pitch = 0;
    this.vy = 0;
  }

  /** Moves the player (feet position) and optionally sets the view. */
  teleport(p: Vec3, yaw = this.yaw, pitch = this.pitch): void {
    this.body.setTranslation({ x: p.x, y: p.y + HEIGHT / 2 + 0.05, z: p.z }, true);
    this.yaw = yaw;
    this.pitch = pitch;
    this.vy = 0;
  }

  /** Advances by `dt` seconds, in sub-steps of at most 1/60 s so slow frames don't slow the player. */
  /** Someone shoved the player: a push along (x, z), in m/s, that dies away in about half a second. */
  push(x: number, z: number): void {
    this.shove.x += x;
    this.shove.z += z;
  }
  private readonly shove = { x: 0, z: 0 };

  update(dt: number, input: MoveInput): void {
    const steps = Math.min(8, Math.max(1, Math.ceil(dt / (1 / 60))));
    for (let i = 0; i < steps; i++) this.substep(dt / steps, i === 0 ? input : { ...input, jump: false });
  }

  private substep(dt: number, input: MoveInput): void {
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    // Camera looks down -z at yaw 0; forward = (-sin, -cos), right = (cos, -sin).
    const len = Math.hypot(input.x, input.z);
    const ix = len > 1 ? input.x / len : input.x;
    const iz = len > 1 ? input.z / len : input.z;

    if (this.flying) {
      const speed = input.sprint ? FLY_FAST : FLY;
      const cp = Math.cos(this.pitch);
      const fx = -sin * cp;
      const fy = Math.sin(this.pitch);
      const fz = -cos * cp;
      const t = this.body.translation();
      this.body.setTranslation(
        {
          x: t.x + (fx * iz + cos * ix) * speed * dt,
          y: t.y + (fy * iz + input.vertical) * speed * dt,
          z: t.z + (fz * iz - sin * ix) * speed * dt,
        },
        true,
      );
      this.vy = 0;
      this.grounded = false;
      return;
    }

    const speed = input.sprint ? SPRINT : WALK;
    const decay = Math.exp(-6 * dt);
    this.shove.x *= decay;
    this.shove.z *= decay;
    const vx = (-sin * iz + cos * ix) * speed + this.shove.x;
    const vz = (-cos * iz - sin * ix) * speed + this.shove.z;
    if (this.grounded && input.jump) this.vy = JUMP_SPEED;
    this.vy -= GRAVITY * dt;

    this.controller.computeColliderMovement(this.collider, { x: vx * dt, y: this.vy * dt, z: vz * dt });
    const move = this.controller.computedMovement();
    this.grounded = this.controller.computedGrounded();
    if (this.grounded && this.vy < 0) this.vy = 0;
    // Bumped a ceiling: stop rising.
    if (this.vy > 0 && move.y < this.vy * dt * 0.5) this.vy = 0;

    const t = this.body.translation();
    this.body.setNextKinematicTranslation({ x: t.x + move.x, y: t.y + move.y, z: t.z + move.z });
    this.world.step();

    if (this.position.y < -30) this.respawn();
  }

  /** Door states from the simulation (state code, openness per door): shut doors block. */
  setDoors(doors: Float32Array): void {
    for (let i = 0; i < this.doorColliders.length; i++) {
      const shut = (doors[i * 2 + 1] ?? 1) < 0.3;
      const c = this.doorColliders[i]!;
      if (c.isEnabled() !== shut) c.setEnabled(shut);
    }
  }

  dispose(): void {
    this.world.removeCharacterController(this.controller);
    this.world.free();
  }
}
