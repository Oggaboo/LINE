/**
 * City district: a 480 m grid of 10 x 10 blocks and 12 m streets around an 84 m central
 * square, with parks and passages. About 110,000 m² of walkable ground: room for 100,000
 * people at a festival-crowd density (0.9/m²), or 50,000 at a busy-city 0.45/m². This is the
 * map for finding the engine's ceiling.
 */
import { MapBuilder } from '../builder';
import type { MapDef } from '../map';

const HALF = 240;
const STREET = 12;
const PITCH = 48; // street centre to street centre
const BLOCK = PITCH - STREET; // 36 m

/** Stable pseudo-random value per block, for building heights. */
const rand = (a: number, b: number) => {
  const h = Math.imul(a * 73856093 ^ b * 19349663, 0x85ebca6b) >>> 0;
  return (h % 1000) / 1000;
};

export function city(): MapDef {
  const b = new MapBuilder();
  b.ground(HALF);

  const centres = [-216, -168, -120, -72, -24, 24, 72, 120, 168, 216];
  for (const [ix, bx] of centres.entries()) {
    for (const [iz, bz] of centres.entries()) {
      const x0 = bx - BLOCK / 2;
      const x1 = bx + BLOCK / 2;
      const z0 = bz - BLOCK / 2;
      const z1 = bz + BLOCK / 2;
      // The four middle blocks form the central square.
      if (Math.abs(bx) === 24 && Math.abs(bz) === 24) continue;
      // Parks: trees on a 6 m grid.
      if ((bx === 72 && bz === 72) || (bx === -168 && bz === 120)) {
        for (let x = x0 + 3; x < x1; x += 6) for (let z = z0 + 3; z < z1; z += 6) b.box([x - 0.3, 0, z - 0.3], [x + 0.3, 5, z + 0.3], 'trim');
        b.point(`park-${ix}-${iz}`, bx + 1.5, 0, bz + 1.5);
        continue;
      }
      const h = 14 + Math.round(rand(ix, iz) * 22);
      // Some blocks have a passage through the middle (bottlenecks).
      if ((ix + iz) % 4 === 1) {
        b.box([x0, 0, z0], [bx - 2, h, z1], 'wall');
        b.box([bx + 2, 0, z0], [x1, h, z1], 'wall');
        b.point(`passage-${ix}-${iz}`, bx, 0, bz);
        continue;
      }
      b.box([x0, 0, z0], [x1, h, z1], 'wall');
    }
  }

  // Central square: fountain, benches, trees.
  b.box([-5, 0, -5], [5, 0.6, 5], 'trim');
  b.box([-0.6, 0, -0.6], [0.6, 3, 0.6], 'trim');
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2;
    const x = Math.cos(a) * 22;
    const z = Math.sin(a) * 22;
    if (k % 2 === 0) b.box([x - 0.35, 0, z - 0.35], [x + 0.35, 5, z + 0.35], 'trim');
    else b.box([x - 1, 0, z - 0.3], [x + 1, 0.45, z + 0.3], 'prop');
  }

  // Destinations: every street intersection, plus the square.
  const lines = [-240 + 6, -192, -144, -96, -48, 0, 48, 96, 144, 192, 240 - 6];
  for (const x of lines) {
    for (const z of lines) if (x !== 0 || z !== 0) b.point(`x${x}z${z}`, x, 0, z); // (0, 0) is the fountain
  }
  for (const [name, x, z] of [
    ['square-n', 0, 30], ['square-s', 0, -30], ['square-e', 30, 0], ['square-w', -30, 0],
    ['fountain-n', 0, 8], ['fountain-s', 0, -8],
  ] as const) b.point(name, x, 0, z);

  return b.build({
    id: 'city',
    name: 'City district (ceiling test)',
    description: 'A 300 m city grid around a central square, for finding the NPC ceiling.',
    spawn: { position: { x: 0, y: 0, z: 36 }, yaw: 0 },
    navCellSize: 0.2,
    overview: { position: { x: 0, y: 24, z: 70 }, yaw: 0, pitch: -0.38 },
  });
}
