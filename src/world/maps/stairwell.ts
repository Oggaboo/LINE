/**
 * Stairwell: a 3-floor block joined by a switchback stairwell at standard building dimensions, on a baseplate.
 * Each floor has a corridor (with the stairwell) and a classroom. This is the map that
 * proves multi-floor navigation.
 *
 * Plan view, one floor (x to the right, z down):
 *
 *   x=-10                       x=3.6        x=8.1
 *   +---------------------------+------------+   z=-6
 *   |                           | flight A ->|   z=-6..-4  (climbs +x to the landing)
 *   | corridor                  |<- flight B |   z=-4..-2  (climbs -x to the next floor)
 *   |                           |  (landing at x=6.1..8.1)
 *   +------door------------door-+------------+   z=1.5
 *   | classroom                              |
 *   +----------------------------------------+   z=6
 */
import { MapBuilder, wallWithDoors } from '../builder';
import { BUILDING, type MapDef } from '../map';

export const STAIRWELL = {
  floors: 3,
  xMin: -10,
  xMax: 8.1,
  zMin: -6,
  zMax: 6,
  partitionZ: 1.5,
  /** x where both flights meet the floor slab. */
  flightX: 3.6,
} as const;

export function stairwell(): MapDef {
  const b = new MapBuilder();
  b.ground(30);

  const { floors, xMin, xMax, zMin, zMax, partitionZ, flightX } = STAIRWELL;
  const H = BUILDING.floorHeight;
  const T = BUILDING.slab;
  const wallH = H - T;
  const risersPerFlight = Math.round(H / 2 / BUILDING.stairRise); // 10 risers = 1.75 m
  const landingDepth = 2;

  for (let f = 0; f < floors; f++) {
    const y = f * H;

    // Floor slab with a hole over the stairwell (ground floor stands on the baseplate).
    if (f > 0) {
      b.box([xMin, y - T, zMin], [flightX, y, zMax], 'floor');
      b.box([flightX, y - T, -2], [xMax, y, zMax], 'floor');
    }

    // Outer walls. Ground floor has an entrance on the west side.
    // Upper-floor outer walls start at the slab underside so there's no gap at the slab edge.
    const t = BUILDING.wallThickness / 2;
    const wy = f > 0 ? y - T : y;
    const wh = f > 0 ? wallH + T : wallH;
    wallWithDoors(b, 'x', xMin - 2 * t, xMax + 2 * t, zMin - t, wy, wh);
    wallWithDoors(b, 'x', xMin - 2 * t, xMax + 2 * t, zMax + t, wy, wh);
    wallWithDoors(b, 'z', zMin, zMax, xMin - t, wy, wh, f === 0 ? [[-2, BUILDING.doorWidth * 2]] : []);
    wallWithDoors(b, 'z', zMin, zMax, xMax + t, wy, wh);

    // Classroom partition with two doors.
    wallWithDoors(b, 'x', xMin, xMax, partitionZ, y, wallH, [[-6, BUILDING.doorWidth], [2, BUILDING.doorWidth]]);

    if (f < floors - 1) {
      // Flight A: floor -> landing, climbing +x in z = -6..-4.
      const a = b.stairs({ x: flightX, y, z: zMin, dir: '+x', risers: risersPerFlight });
      // Landing across both flights.
      b.box([a.topEdge, a.topY - T, zMin], [a.topEdge + landingDepth, a.topY, -2], 'floor');
      // Flight B: landing -> next floor, climbing -x in z = -4..-2.
      b.stairs({ x: a.topEdge, y: a.topY, z: -4, dir: '-x', risers: risersPerFlight });
      // Wall between the flights, under the landing.
      b.box([flightX, y, -4.05], [a.topEdge, y + wallH, -3.95], 'wall');
      b.point(`landing-${f}`, a.topEdge + 1, a.topY, -3);
    }

    // Guard rails around the stairwell hole on upper floors.
    if (f > 0) {
      b.box([flightX, y, -2.05], [xMax, y + 1.0, -1.95], 'rail');
      if (f === floors - 1) b.box([flightX - 0.05, y, zMin], [flightX + 0.05, y + 1.0, -4], 'rail');
    }

    b.point(`corridor-${f}`, -5, y, -3);
    b.point(`classroom-${f}`, 0, y, 4);
  }

  // Roof.
  b.box([xMin - 0.2, floors * H - T, zMin - 0.2], [xMax + 0.2, floors * H, zMax + 0.2], 'trim', { nav: false });

  b.point('outside', -16, 0, -2);

  return b.build({
    id: 'stairwell',
    name: 'Stairwell, 3 floors',
    description: 'Three floors joined by a switchback stairwell at standard building dimensions.',
    spawn: { position: { x: -18, y: 0, z: -2 }, yaw: -Math.PI / 2 },
  });
}
