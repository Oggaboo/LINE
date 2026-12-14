/**
 * Greybox materials: one tint per material id over a shared grid texture. The grid is drawn
 * in world space (1 m minor lines, 4 m major lines) so scale is always readable.
 */
import { CanvasTexture, Color, MeshStandardMaterial, RepeatWrapping, SRGBColorSpace } from 'three/webgpu';
import type { MaterialId } from '../world/map';

/** Metres covered by one repeat of the grid texture. */
export const GRID_TEXTURE_METRES = 4;

const TINTS: Record<MaterialId, string> = {
  ground: '#8e9a8a',
  floor: '#bdb6aa',
  wall: '#dcd7ce',
  trim: '#7d8796',
  stairs: '#d0ab6c',
  prop: '#6f90b5',
  ramp: '#c98b5e',
  rail: '#e3b84c',
  road: '#686c72',
  pavement: '#b8b2a8',
  marking: '#f4f3ee',
  foliage: '#7f9866',
};

function gridTexture(): CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, size, size);
  const step = size / GRID_TEXTURE_METRES;
  g.strokeStyle = 'rgba(0,0,0,0.16)';
  g.lineWidth = 2;
  for (let i = 1; i < GRID_TEXTURE_METRES; i++) {
    g.beginPath();
    g.moveTo(i * step, 0);
    g.lineTo(i * step, size);
    g.moveTo(0, i * step);
    g.lineTo(size, i * step);
    g.stroke();
  }
  g.strokeStyle = 'rgba(0,0,0,0.34)';
  g.lineWidth = 6;
  g.strokeRect(0, 0, size, size);
  const tex = new CanvasTexture(canvas);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

let cache: Map<MaterialId, MeshStandardMaterial> | null = null;

export function greyboxMaterial(id: MaterialId): MeshStandardMaterial {
  if (!cache) {
    cache = new Map();
    const tex = gridTexture();
    for (const [key, tint] of Object.entries(TINTS) as Array<[MaterialId, string]>) {
      cache.set(key, new MeshStandardMaterial({ color: new Color(tint), map: tex, roughness: 0.92, metalness: 0 }));
    }
  }
  return cache.get(id)!;
}
