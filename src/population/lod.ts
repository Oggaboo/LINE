/**
 * Population LOD: which records have a physical body.
 *
 * Every record always exists and follows its schedule. Only records near the viewer, in its
 * chunk or the chunks next to it (in portal hops), get a body in the crowd; the rest carry on
 * abstractly (see ScheduleSystem). The rules keep the switch invisible:
 *
 *  - A body is only removed when all of these hold: it has been out of view for a while, it is
 *    out of the relevant area (two or more portal hops away, so walls and floors are between
 *    it and the viewer, and further than `keepRadius`), and it is outside a small bubble
 *    around the viewer. Someone standing behind you never vanishes.
 *  - A body is only added where the viewer can't see it.
 *  - Relevance follows intent: a record travelling *towards* the relevant area gets its body at
 *    the start of its trip (where there's room), not dropped into a crowd mid-route; abstract
 *    travel ignores congestion, so mid-route bodies would land in jams.
 *
 * Out of sight indoors (`LodHost.indoors`: in a building whose inside isn't built) nobody has a
 * body: one that arrives there goes as soon as nobody can see it go, or the door has shut behind
 * it (`LodHost.canVanish`), however close the viewer; one coming out (`LodHost.emerging`) gets its
 * body at the door, even in view, since it's walking out of it.
 *
 * Somewhere something is going on (an event playing out: `LodHost.scenes`) counts as relevant
 * too, as if someone stood there: everyone within `sceneRadius` of it on its floor keeps a body,
 * or gets one, and anyone the host says to keep (`LodHost.keep`: the people in it) is never
 * removed, so walking away from a fight doesn't take it apart.
 *
 * "In view" is deliberately generous: inside the camera's frustum (with a margin), closer than
 * `viewDistance`, and in the viewer's own chunk or within `nearOtherChunk` of the viewer (which
 * covers looking through a door or down a stairwell).
 */
import type { ChunkGraph } from '../world/chunks';

/** The player's camera, as the simulation sees it. */
export interface Viewer {
  /** Feet position. */
  x: number;
  y: number;
  z: number;
  /** Camera yaw and pitch (radians, same convention as the player). */
  yaw: number;
  pitch: number;
  /** Vertical field of view (radians) and aspect ratio (width / height). */
  fovY: number;
  aspect: number;
}

export const LOD_PARAMS = {
  /** Never remove a body within this distance of the viewer (metres). */
  bubble: 8,
  /** Records within this distance always get a body, whatever their chunk. */
  keepRadius: 25,
  /**
   * Hysteresis: a body stays relevant this far beyond the relevance boundary (metres; vertical
   * for chunk edges such as a stair between storeys, horizontal for keepRadius), so people
   * walking along a boundary don't flip between body and no body.
   */
  keepMargin: 1,
  keepRadiusMargin: 5,
  /** Everyone within this distance of a scene (horizontally, on its floor) has a body. */
  sceneRadius: 18,
  /** ...on its floor: within this height of it (metres). */
  sceneHeight: 2.5,
  /** Chunks within this many portal hops of the viewer's get bodies. */
  chunkHops: 1,
  /** A body must have been out of view this long before it can be removed (seconds). */
  unseenSeconds: 4,
  /** Beyond this distance nothing counts as in view. */
  viewDistance: 90,
  /** People in another chunk count as in view within this distance (doors, stairwells). */
  nearOtherChunk: 12,
  /** Extra angle around the frustum that still counts as in view (radians). */
  frustumMargin: 0.2,
  /** Records evaluated per tick: all of them every `slices` ticks. */
  slices: 6,
  /** Most bodies added or removed per tick, so a teleport doesn't cause one long tick. */
  maxChangesPerTick: 60,
};

export interface LodStats {
  bodies: number;
  /** Totals since the map loaded. */
  spawned: number;
  despawned: number;
  /** The viewer's chunk index, or -1. */
  viewerChunk: number;
}

export interface LodHost {
  count: number;
  hasBody(r: number): boolean;
  /** Body or abstract position of record r. */
  positionOf(r: number, out: Float64Array): void;
  /** Destination of record r if it is travelling (true), else false. */
  destinationOf(r: number, out: Float64Array): boolean;
  spawn(r: number): void;
  despawn(r: number): void;
  /** Never remove this record's body (it has a part in something going on). */
  keep?(r: number): boolean;
  /** Where something is going on now: treated as relevant, like the viewer's surroundings. */
  scenes?(): ReadonlyArray<{ x: number; y: number; z: number }>;
  /** Out of sight indoors: no body (see PlaceDef.hidden). */
  indoors?(r: number): boolean;
  /** Indoors, and its body can go even in view (the door has shut behind it). */
  canVanish?(r: number): boolean;
  /** Just coming out of somewhere hidden: give it a body now, even in view. */
  emerging?(r: number): boolean;
}

export class PopulationLod {
  readonly stats: LodStats = { bodies: 0, spawned: 0, despawned: 0, viewerChunk: -1 };
  private unseen: Float64Array;
  private cursor = 0;
  private readonly p = new Float64Array(3);
  private readonly q = new Float64Array(3);

  constructor(
    private readonly chunks: ChunkGraph,
    count: number,
  ) {
    this.unseen = new Float64Array(count);
  }

  /** True if a point (feet position) could be seen from the viewer. */
  visible(v: Viewer, x: number, y: number, z: number, viewerChunk: number): boolean {
    const P = LOD_PARAMS;
    const dx = x - v.x;
    const dy = y + 1 - (v.y + 1.6); // body centre vs eye
    const dz = z - v.z;
    const d = Math.hypot(dx, dy, dz);
    if (d < 1.5) return true;
    if (d > P.viewDistance) return false;
    if (d > P.nearOtherChunk && this.chunks.chunkAt(x, y + 0.5, z) !== viewerChunk) return false;
    // Camera space: forward (-sin yaw, -cos yaw), right (cos yaw, -sin yaw).
    const fwd = -Math.sin(v.yaw) * dx - Math.cos(v.yaw) * dz;
    const right = Math.cos(v.yaw) * dx - Math.sin(v.yaw) * dz;
    const halfV = v.fovY / 2 + P.frustumMargin;
    const halfH = Math.atan(Math.tan(v.fovY / 2) * v.aspect) + P.frustumMargin;
    const yawOff = Math.atan2(right, fwd);
    if (Math.abs(yawOff) > halfH) return false;
    const pitchOff = Math.atan2(dy, Math.hypot(fwd, right)) - v.pitch;
    return Math.abs(pitchOff) <= halfV;
  }

  /**
   * Re-evaluates a slice of records. With no viewer, every record gets a body (headless runs,
   * benchmarks without a camera).
   */
  update(dt: number, viewer: Viewer | null, host: LodHost): void {
    const P = LOD_PARAMS;
    const n = host.count;
    let changes = 0;
    if (!viewer) {
      for (let r = 0; r < n && changes < P.maxChangesPerTick * 10; r++) {
        const inside = !!host.indoors?.(r) && !host.keep?.(r);
        if (host.hasBody(r) === !inside) continue;
        if (inside) {
          host.despawn(r);
          this.stats.despawned++;
        } else {
          host.spawn(r);
          this.stats.spawned++;
        }
        changes++;
      }
      this.countBodies(host);
      this.stats.viewerChunk = -1;
      return;
    }
    const vc = this.chunks.chunkAt(viewer.x, viewer.y + 0.5, viewer.z);
    this.stats.viewerChunk = vc;
    const scenes = host.scenes?.() ?? [];
    const inScene = (x: number, y: number, z: number, margin: number) => {
      for (const s of scenes) if (Math.abs(y - s.y) < P.sceneHeight && Math.hypot(x - s.x, z - s.z) < P.sceneRadius + margin) return true;
      return false;
    };
    const per = Math.ceil(n / P.slices);
    const sliceDt = dt * P.slices;
    for (let k = 0; k < per && changes < P.maxChangesPerTick; k++) {
      const r = this.cursor;
      this.cursor = (this.cursor + 1) % n;
      host.positionOf(r, this.p);
      const x = this.p[0]!, y = this.p[1]!, z = this.p[2]!;
      const d = Math.hypot(x - viewer.x, y - viewer.y, z - viewer.z);
      const seen = this.visible(viewer, x, y, z, vc);
      this.unseen[r] = seen ? 0 : this.unseen[r]! + sliceDt;
      const hops = this.chunks.distance(vc, this.chunks.chunkAt(x, y + 0.5, z));
      // Heading into the relevant area counts as being in it.
      let heading = false;
      if (host.destinationOf(r, this.q)) {
        const q = this.q;
        heading = this.chunks.distance(vc, this.chunks.chunkAt(q[0]!, q[1]! + 0.5, q[2]!)) <= P.chunkHops || Math.hypot(q[0]! - viewer.x, q[1]! - viewer.y, q[2]! - viewer.z) < P.keepRadius;
      }
      const inside = !!host.indoors?.(r);
      if (inside) {
        // Gone in: the body goes once nobody sees it go (or the door has shut behind it).
        if (host.hasBody(r) && !host.keep?.(r) && (!seen || !!host.canVanish?.(r))) {
          host.despawn(r);
          this.stats.despawned++;
          changes++;
        }
        continue;
      }
      if (host.hasBody(r)) {
        // Keep the body unless clearly out of the relevant area (with hysteresis).
        const keep =
          heading ||
          !!host.keep?.(r) ||
          (scenes.length > 0 && inScene(x, y, z, P.keepRadiusMargin)) ||
          hops <= P.chunkHops ||
          d < P.keepRadius + P.keepRadiusMargin ||
          this.chunks.distance(vc, this.chunks.chunkAt(x, y + 0.5 + P.keepMargin, z)) <= P.chunkHops ||
          this.chunks.distance(vc, this.chunks.chunkAt(x, y + 0.5 - P.keepMargin, z)) <= P.chunkHops;
        if (!keep && !seen && d > P.bubble && this.unseen[r]! >= P.unseenSeconds) {
          host.despawn(r);
          this.stats.despawned++;
          changes++;
        }
      } else if ((heading || hops <= P.chunkHops || d < P.keepRadius || (scenes.length > 0 && inScene(x, y, z, 0))) && (!seen || !!host.emerging?.(r))) {
        // A new body lives at least `unseenSeconds` before it can be removed again.
        this.unseen[r] = 0;
        host.spawn(r);
        this.stats.spawned++;
        changes++;
      }
    }
    this.countBodies(host);
  }

  private countBodies(host: LodHost): void {
    let b = 0;
    for (let r = 0; r < host.count; r++) if (host.hasBody(r)) b++;
    this.stats.bodies = b;
  }
}
