/**
 * Spatial indexes on the XZ plane, stored as flat arrays (CSR layout) so lookups allocate
 * nothing and stay cache-friendly at thousands of queries per tick.
 */

export interface GridBounds {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/**
 * A static grid of items (segments, triangles) by their XZ bounding boxes.
 * `itemsIn(cell)` returns indices into the caller's own item arrays.
 */
export class StaticGrid {
  readonly cols: number;
  readonly rows: number;
  /** cellStart[c]..cellStart[c+1] index into `items`. */
  readonly cellStart: Int32Array;
  readonly items: Int32Array;

  constructor(
    readonly bounds: GridBounds,
    readonly cellSize: number,
    count: number,
    boxOf: (i: number, out: Float64Array) => void,
  ) {
    this.cols = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / cellSize));
    this.rows = Math.max(1, Math.ceil((bounds.maxZ - bounds.minZ) / cellSize));
    const cells = this.cols * this.rows;
    const counts = new Int32Array(cells + 1);
    const box = new Float64Array(4); // minX, minZ, maxX, maxZ
    const ranges = new Int32Array(count * 4);
    for (let i = 0; i < count; i++) {
      boxOf(i, box);
      const c0 = this.col(box[0]!);
      const r0 = this.row(box[1]!);
      const c1 = this.col(box[2]!);
      const r1 = this.row(box[3]!);
      ranges.set([c0, r0, c1, r1], i * 4);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) counts[r * this.cols + c + 1]!++;
    }
    for (let c = 0; c < cells; c++) counts[c + 1]! += counts[c]!;
    this.cellStart = counts;
    this.items = new Int32Array(counts[cells]!);
    const fill = counts.slice(0, cells);
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      for (let r = ranges[o + 1]!; r <= ranges[o + 3]!; r++) {
        for (let c = ranges[o]!; c <= ranges[o + 2]!; c++) this.items[fill[r * this.cols + c]!++] = i;
      }
    }
  }

  col(x: number): number {
    return Math.min(this.cols - 1, Math.max(0, Math.floor((x - this.bounds.minX) / this.cellSize)));
  }

  row(z: number): number {
    return Math.min(this.rows - 1, Math.max(0, Math.floor((z - this.bounds.minZ) / this.cellSize)));
  }

  cellAt(x: number, z: number): number {
    return this.row(z) * this.cols + this.col(x);
  }
}

/**
 * A grid of moving points rebuilt every tick with a counting sort: O(n), no allocation.
 */
export class DynamicGrid {
  readonly cols: number;
  readonly rows: number;
  readonly cellStart: Int32Array;
  sorted: Int32Array;
  private cellOf: Int32Array;
  private cursor: Int32Array;

  constructor(
    readonly bounds: GridBounds,
    readonly cellSize: number,
    capacity: number,
  ) {
    this.cols = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / cellSize));
    this.rows = Math.max(1, Math.ceil((bounds.maxZ - bounds.minZ) / cellSize));
    this.cellStart = new Int32Array(this.cols * this.rows + 1);
    this.cursor = new Int32Array(this.cols * this.rows);
    this.sorted = new Int32Array(capacity);
    this.cellOf = new Int32Array(capacity);
  }

  ensureCapacity(n: number): void {
    if (n <= this.sorted.length) return;
    this.sorted = new Int32Array(n);
    this.cellOf = new Int32Array(n);
  }

  col(x: number): number {
    return Math.min(this.cols - 1, Math.max(0, Math.floor((x - this.bounds.minX) / this.cellSize)));
  }

  row(z: number): number {
    return Math.min(this.rows - 1, Math.max(0, Math.floor((z - this.bounds.minZ) / this.cellSize)));
  }

  /** Buckets items 0..n-1 by position; items whose `include` entry is 0 are left out. */
  rebuild(n: number, xs: ArrayLike<number>, zs: ArrayLike<number>, include?: ArrayLike<number>): void {
    this.ensureCapacity(n);
    const start = this.cellStart;
    start.fill(0);
    const cols = this.cols;
    for (let i = 0; i < n; i++) {
      if (include && !include[i]) {
        this.cellOf[i] = -1;
        continue;
      }
      const c = this.row(zs[i]!) * cols + this.col(xs[i]!);
      this.cellOf[i] = c;
      start[c + 1]!++;
    }
    const cells = this.cols * this.rows;
    for (let c = 0; c < cells; c++) start[c + 1]! += start[c]!;
    // Fill using a running cursor per cell; iterate agents in index order (deterministic).
    const cursor = this.cursor;
    cursor.set(start.subarray(0, cells));
    for (let i = 0; i < n; i++) {
      const c = this.cellOf[i]!;
      if (c >= 0) this.sorted[cursor[c]!++] = i;
    }
  }
}
