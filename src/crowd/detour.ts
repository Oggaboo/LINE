/**
 * Detour's own crowd (DetourCrowd, WebAssembly) behind the CrowdBackend interface, kept for
 * head-to-head comparison with the CROWDLINE core.
 */
import { Crowd, type CrowdAgent, type NavMesh } from 'recast-navigation';
import type { Vec3 } from '../core/math';
import { CROSSING_AREA, LOCKED_FLAG, NAV_AREA_COST, ROAD_AREA } from '../nav/navmesh';
import type { CrowdBackend, CrowdStats } from './types';

const RADIUS = 0.25;

export class DetourCrowdBackend implements CrowdBackend {
  readonly kind = 'detour' as const;
  /** DetourCrowd allocates per agent in WebAssembly memory and can't keep up beyond this anyway. */
  readonly maxCount = 5000;
  private crowd: Crowd;
  private agents: CrowdAgent[] = [];
  private speeds: number[] = [];
  private targets: Array<Vec3 | null> = [];
  private capacity: number;

  constructor(private readonly navMesh: NavMesh, capacity = 256) {
    this.capacity = Math.max(16, capacity);
    this.crowd = this.makeCrowd(this.capacity);
  }

  private makeCrowd(capacity: number): Crowd {
    const crowd = new Crowd(this.navMesh, { maxAgents: capacity, maxAgentRadius: RADIUS * 2 });
    crowd.getFilter(0).excludeFlags = LOCKED_FLAG; // locked doors are out of bounds for routes
    crowd.getFilter(0).setAreaCost(ROAD_AREA, NAV_AREA_COST.road); // keep to pavements and crossings
    crowd.getFilter(0).setAreaCost(CROSSING_AREA, NAV_AREA_COST.crossing);
    return crowd;
  }

  get count(): number {
    return this.agents.length;
  }

  private params(speed: number) {
    return {
      radius: RADIUS,
      height: 1.8,
      maxSpeed: speed,
      maxAcceleration: 4,
      collisionQueryRange: RADIUS * 12,
      pathOptimizationRange: RADIUS * 30,
      separationWeight: 1.5,
    };
  }

  add(p: Vec3, speed: number): void {
    if (this.agents.length >= this.capacity) this.rebuild(this.capacity * 2);
    this.agents.push(this.crowd.addAgent(p, this.params(speed)));
    this.speeds.push(speed);
    this.targets.push(null);
  }

  /** DetourCrowd has a fixed capacity: grow by recreating it with the agents where they are. */
  private rebuild(capacity: number): void {
    const positions = this.agents.map((a) => a.position());
    this.crowd.destroy();
    this.capacity = capacity;
    this.crowd = this.makeCrowd(capacity);
    this.agents = positions.map((p, i) => this.crowd.addAgent(p, this.params(this.speeds[i]!)));
    this.agents.forEach((a, i) => {
      const t = this.targets[i];
      if (t) a.requestMoveTarget(t);
    });
  }

  removeLast(k: number): void {
    for (let r = 0; r < k && this.agents.length; r++) {
      this.crowd.removeAgent(this.agents.pop()!);
      this.speeds.pop();
      this.targets.pop();
    }
  }

  setGoal(i: number, goal: Vec3): void {
    this.targets[i] = goal;
    if (!this.agents[i]!.requestMoveTarget(goal)) this.targets[i] = null;
  }

  stop(i: number): void {
    this.targets[i] = null;
    this.agents[i]!.resetMoveTarget();
  }

  isIdle(i: number): boolean {
    const t = this.targets[i];
    if (!t) return true;
    const p = this.agents[i]!.position();
    if (Math.hypot(p.x - t.x, p.z - t.z) < 0.6 && Math.abs(p.y - t.y) < 1.2) {
      this.targets[i] = null;
      this.agents[i]!.resetMoveTarget();
      return true;
    }
    return false;
  }

  velocity(i: number, out: Float64Array): void {
    const v = this.agents[i]!.velocity();
    out[0] = v.x;
    out[1] = v.y;
    out[2] = v.z;
  }

  setSpeed(i: number, speed: number): void {
    if (Math.abs(this.speeds[i]! - speed) < 1e-3) return;
    this.speeds[i] = speed;
    this.agents[i]!.updateParameters({ maxSpeed: speed });
  }

  position(i: number, out: Float64Array): void {
    const p = this.agents[i]!.position();
    out[0] = p.x;
    out[1] = p.y;
    out[2] = p.z;
  }

  step(dt: number): CrowdStats {
    this.crowd.update(dt);
    return { paths: 0, queued: 0, steered: this.agents.length, bumps: 0 };
  }

  get activeCount(): number {
    return this.agents.length;
  }

  write(out: Float32Array, rows?: Int32Array): number {
    let o = 0;
    let k = 0;
    for (const a of this.agents) {
      if (rows) rows[k] = k;
      k++;
      const p = a.position();
      const v = a.velocity();
      out[o++] = p.x;
      out[o++] = p.y;
      out[o++] = p.z;
      out[o++] = v.x;
      out[o++] = v.z;
      out[o++] = 0; // no bump reactions in Detour
      out[o++] = NaN; // no head turns
      out[o++] = 0; // no seated pose
      out[o++] = NaN; // faces direction of travel
      o += 2; // record id and gesture: filled in by the simulation
    }
    return k;
  }

  // DetourCrowd has no notion of slots: pinned agents just stop where they are.
  private pinnedSet = new Set<number>();

  pin(i: number, p: Vec3): void {
    this.agents[i]!.teleport(p);
    this.agents[i]!.resetMoveTarget();
    this.targets[i] = null;
    this.pinnedSet.add(i);
  }

  unpin(i: number): void {
    this.pinnedSet.delete(i);
  }

  isPinned(i: number): boolean {
    return this.pinnedSet.has(i);
  }

  teleport(i: number, p: Vec3): void {
    this.agents[i]!.teleport(p);
    this.agents[i]!.resetMoveTarget();
    this.targets[i] = null;
    this.pinnedSet.delete(i);
  }

  setPose(): void {}

  dispose(): void {
    this.crowd.destroy();
    this.agents = [];
  }
}
