/**
 * Corridor: a 3 m corridor with six rooms on each side, lockers and desks,
 * standing on a baseplate. Open at both ends.
 */
import { MapBuilder, wallWithDoors } from '../builder';
import { BUILDING, type MapDef } from '../map';

export const CORRIDOR = {
  length: 48,
  roomWidth: 8,
  roomDepth: 7,
  rooms: 6,
} as const;

export function corridor(): MapDef {
  const b = new MapBuilder();
  b.ground(36);

  const { length, roomWidth, roomDepth, rooms } = CORRIDOR;
  const x0 = -length / 2;
  const x1 = length / 2;
  const half = BUILDING.corridorWidth / 2;
  const h = BUILDING.wallHeight;
  const doorAt = (i: number) => x0 + i * roomWidth + 1.5;

  for (const side of [-1, 1] as const) {
    const wallZ = side * half;
    const backZ = side * (half + roomDepth);
    // Corridor wall with one door per classroom, near the front of each room.
    const doors: Array<[number, number]> = [];
    for (let i = 0; i < rooms; i++) doors.push([doorAt(i), BUILDING.doorWidth]);
    wallWithDoors(b, 'x', x0, x1, wallZ, 0, h, doors);
    // Back wall and end walls.
    wallWithDoors(b, 'x', x0, x1, backZ, 0, h);
    wallWithDoors(b, 'z', Math.min(wallZ, backZ), Math.max(wallZ, backZ), x0, 0, h);
    wallWithDoors(b, 'z', Math.min(wallZ, backZ), Math.max(wallZ, backZ), x1, 0, h);

    for (let i = 0; i < rooms; i++) {
      const rx = x0 + i * roomWidth;
      if (i > 0) wallWithDoors(b, 'z', Math.min(wallZ, backZ), Math.max(wallZ, backZ), rx, 0, h);

      // Lockers on the corridor side, between this room's door and the next.
      const lz0 = wallZ - side * 0.1;
      const lz1 = wallZ - side * 0.55;
      b.box([doorAt(i) + 1.0, 0, lz0], [rx + roomWidth - 0.4, 1.8, lz1], 'prop');

      // Desks: 3 rows of 3 with 0.8 m aisles, and a teacher's desk at the back.
      const zNear = wallZ + side * 1.4;
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) {
          const dx = rx + 1.4 + col * 2.0;
          const dz = zNear + side * (row * 1.4);
          b.box([dx, 0, dz], [dx + 1.2, 0.75, dz + side * 0.6], 'prop');
        }
      }
      const tz = backZ - side * 0.9;
      b.box([rx + 3, 0, tz], [rx + 5, 0.75, tz - side * 0.8], 'prop');

      b.point(`room-${side < 0 ? 'S' : 'N'}${i + 1}`, rx + roomWidth - 1, 0, backZ - side * 0.8);
    }
  }

  b.point('corridor-west', x0 + 1, 0, 0);
  b.point('corridor-mid', 0, 0, 0);
  b.point('corridor-east', x1 - 1, 0, 0);
  b.point('outside-west', x0 - 6, 0, 0);

  return b.build({
    id: 'corridor',
    name: 'Corridor with rooms',
    description: 'A 48 m corridor with 12 rooms, lockers and desks.',
    spawn: { position: { x: x0 - 4, y: 0, z: 0 }, yaw: -Math.PI / 2 },
  });
}
