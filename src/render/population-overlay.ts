/**
 * Population LOD overlay: a marker above every NPC record, coloured by what the simulation is
 * doing with it. Green: a body at full update rate. Yellow: a body at a reduced update rate
 * (far away). Red: no body (the record carries on abstractly). Drawn through walls, so you can
 * see who exists on other floors.
 */
import { Color, InstancedMesh, MeshBasicMaterial, Object3D, OctahedronGeometry } from 'three/webgpu';

const COLOURS = [new Color('#3ddc84'), new Color('#f5c542'), new Color('#ff4d4d')];

export class PopulationOverlay {
  readonly mesh: InstancedMesh;
  private readonly dummy = new Object3D();

  constructor(private readonly capacity = 20000) {
    const material = new MeshBasicMaterial({ depthTest: false, transparent: true, opacity: 0.9 });
    this.mesh = new InstancedMesh(new OctahedronGeometry(0.18), material, capacity);
    // Create the per-instance colour buffer before the first render: a material compiled
    // without it never picks it up later.
    for (let i = 0; i < capacity; i++) this.mesh.setColorAt(i, COLOURS[2]!);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;
    this.mesh.visible = false;
  }

  /** x, y, z, tier per record. */
  set(data: Float32Array): void {
    const n = Math.min(this.capacity, data.length / 4);
    const d = this.dummy;
    for (let i = 0; i < n; i++) {
      d.position.set(data[i * 4]!, data[i * 4 + 1]! + 2.2, data[i * 4 + 2]!);
      d.updateMatrix();
      this.mesh.setMatrixAt(i, d.matrix);
      this.mesh.setColorAt(i, COLOURS[Math.max(0, Math.min(2, data[i * 4 + 3]! | 0))]!);
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  clear(): void {
    this.mesh.count = 0;
  }
}
