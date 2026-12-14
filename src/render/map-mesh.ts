/**
 * Builds renderable meshes for a map: one merged mesh per material.
 */
import { BufferGeometry, Float32BufferAttribute, Group, Mesh } from 'three/webgpu';
import { primFaces } from '../world/geometry';
import type { MapDef, MaterialId } from '../world/map';
import { GRID_TEXTURE_METRES, greyboxMaterial } from './materials';

interface Buffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

export function buildMapMeshes(map: MapDef): Group {
  const byMaterial = new Map<MaterialId, Buffers>();
  for (const prim of map.prims) {
    if (!prim.visible) continue;
    let buf = byMaterial.get(prim.material);
    if (!buf) {
      buf = { positions: [], normals: [], uvs: [], indices: [] };
      byMaterial.set(prim.material, buf);
    }
    for (const face of primFaces(prim)) {
      const n = face.normal;
      const ax = Math.abs(n.x);
      const ay = Math.abs(n.y);
      const az = Math.abs(n.z);
      const base = buf.positions.length / 3;
      for (const v of face.verts) {
        buf.positions.push(v.x, v.y, v.z);
        buf.normals.push(n.x, n.y, n.z);
        // World-space UVs on the plane the face mostly lies in.
        const [u, w] = ay >= ax && ay >= az ? [v.x, v.z] : ax >= az ? [v.z, v.y] : [v.x, v.y];
        buf.uvs.push(u / GRID_TEXTURE_METRES, w / GRID_TEXTURE_METRES);
      }
      for (let i = 1; i < face.verts.length - 1; i++) buf.indices.push(base, base + i, base + i + 1);
    }
  }

  const group = new Group();
  group.name = `map:${map.id}`;
  for (const [material, buf] of byMaterial) {
    const geo = new BufferGeometry();
    geo.setAttribute('position', new Float32BufferAttribute(buf.positions, 3));
    geo.setAttribute('normal', new Float32BufferAttribute(buf.normals, 3));
    geo.setAttribute('uv', new Float32BufferAttribute(buf.uvs, 2));
    geo.setIndex(buf.indices);
    geo.computeBoundingSphere();
    const mesh = new Mesh(geo, greyboxMaterial(material));
    mesh.name = material;
    mesh.castShadow = material !== 'ground';
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  return group;
}

export function disposeGroup(group: Group): void {
  group.traverse((obj) => {
    if (obj instanceof Mesh) obj.geometry.dispose();
  });
}
