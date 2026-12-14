/**
 * Chunk lookup and the portal graph: which chunk a point is in, and how many portal hops
 * separate two chunks. A map without chunks is treated as a single chunk.
 */
import type { MapDef } from './map';

export class ChunkGraph {
  /** Chunk names by index (one "World" chunk when the map declares none). */
  readonly names: string[];
  private readonly boxes: Float64Array;
  /** Portal hops between chunks, count × count (Infinity: not connected). */
  private readonly hops: Float64Array;

  constructor(map: MapDef) {
    const chunks = map.chunks ?? [];
    const n = Math.max(1, chunks.length);
    this.names = chunks.length ? chunks.map((c) => c.name) : ['World'];
    this.boxes = new Float64Array(chunks.length * 6);
    chunks.forEach((c, i) => this.boxes.set([c.min.x, c.min.y, c.min.z, c.max.x, c.max.y, c.max.z], i * 6));
    const index = new Map(chunks.map((c, i) => [c.id, i]));
    const adj: number[][] = Array.from({ length: n }, () => []);
    for (const p of map.portals ?? []) {
      const a = index.get(p.a);
      const b = index.get(p.b);
      if (a === undefined || b === undefined) throw new Error(`Portal ${p.a} <-> ${p.b} names an unknown chunk`);
      adj[a]!.push(b);
      adj[b]!.push(a);
    }
    // Breadth-first search from every chunk (chunk counts are small).
    this.hops = new Float64Array(n * n).fill(Infinity);
    for (let s = 0; s < n; s++) {
      const queue = [s];
      this.hops[s * n + s] = 0;
      for (let q = 0; q < queue.length; q++) {
        const c = queue[q]!;
        for (const d of adj[c]!) {
          if (this.hops[s * n + d] !== Infinity) continue;
          this.hops[s * n + d] = this.hops[s * n + c]! + 1;
          queue.push(d);
        }
      }
    }
  }

  get count(): number {
    return this.names.length;
  }

  /** The chunk containing a point (the first whose box contains it), or -1 if none. */
  chunkAt(x: number, y: number, z: number): number {
    const b = this.boxes;
    if (b.length === 0) return 0;
    for (let i = 0, o = 0; o < b.length; i++, o += 6) {
      if (x >= b[o]! && y >= b[o + 1]! && z >= b[o + 2]! && x < b[o + 3]! && y < b[o + 4]! && z < b[o + 5]!) return i;
    }
    return -1;
  }

  /** Portal hops between two chunks (Infinity if not connected or either is -1). */
  distance(a: number, b: number): number {
    if (a < 0 || b < 0) return Infinity;
    return this.hops[a * this.count + b]!;
  }
}
