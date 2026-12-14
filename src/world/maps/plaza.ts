/**
 * Plaza: a 140 m town centre for density tests. A central plaza with a fountain, benches and
 * planters, ringed by 8 m streets and city blocks. One block is a park with a grid of trees,
 * two have narrow passages through them (bottlenecks), one has a raised terrace with stairs.
 *
 *     z
 *     ^   [NW block]  [N block | 3 m passage]  [NE park]
 *     |   [W block ]  [     PLAZA            ]  [E block | 4 m passage]
 *     |   [SW block]  [S block, terrace      ]  [SE block]
 *     +--------------------------------------------------> x
 */
import { MapBuilder } from '../builder';
import type { MapDef } from '../map';

const BLOCK_LO = 26;
const BLOCK_HI = 62;
const PLAZA = 18;
const BUILDING_H = 12;

export function plaza(): MapDef {
  const b = new MapBuilder();
  b.ground(70);

  // --- City blocks around the plaza.
  const spans: Array<[number, number]> = [
    [-BLOCK_HI, -BLOCK_LO],
    [-PLAZA, PLAZA],
    [BLOCK_LO, BLOCK_HI],
  ];
  for (let ix = 0; ix < 3; ix++) {
    for (let iz = 0; iz < 3; iz++) {
      if (ix === 1 && iz === 1) continue; // the plaza
      const [x0, x1] = spans[ix]!;
      const [z0, z1] = spans[iz]!;
      if (ix === 2 && iz === 2) {
        // NE: park with a grid of trees (trunks as obstacles).
        for (let x = x0 + 3; x < x1 - 1; x += 5) {
          for (let z = z0 + 3; z < z1 - 1; z += 5) b.box([x - 0.3, 0, z - 0.3], [x + 0.3, 4, z + 0.3], 'trim');
        }
        b.point('park-west', x0 + 2, 0, (z0 + z1) / 2);
        b.point('park-centre', (x0 + x1) / 2 + 2.5, 0, (z0 + z1) / 2 + 2.5);
        b.point('park-north', (x0 + x1) / 2, 0, z1 - 2);
        continue;
      }
      if (ix === 1 && iz === 2) {
        // N: split by a 3 m passage running north-south.
        b.box([x0, 0, z0], [-1.5, BUILDING_H, z1], 'wall');
        b.box([1.5, 0, z0], [x1, BUILDING_H, z1], 'wall');
        b.point('north-passage', 0, 0, (z0 + z1) / 2);
        continue;
      }
      if (ix === 2 && iz === 1) {
        // E: split by a 4 m passage running east-west.
        b.box([x0, 0, z0], [x1, BUILDING_H, -2], 'wall');
        b.box([x0, 0, 2], [x1, BUILDING_H, z1], 'wall');
        b.point('east-passage', (x0 + x1) / 2, 0, 0);
        continue;
      }
      if (ix === 1 && iz === 0) {
        // S: a building with a raised terrace facing the plaza, reached by two stair flights.
        // Flights climb -z from the street (z1) up to the terrace.
        const terraceY = 1.75;
        const flights = [-12, 8].map((sx) => ({ x0: sx, x1: sx + 4, ...b.stairs({ x: sx, y: 0, z: z1, dir: '-z', risers: 10, width: 4 }) }));
        const top = flights[0]!.topEdge; // where the flights reach terrace height
        b.box([x0, 0, z0], [x1, BUILDING_H, z1 - 8], 'wall');
        b.box([x0, 0, z1 - 8], [x1, terraceY, top], 'floor');
        // Terrace front, beside and between the flights.
        b.box([x0, 0, top], [flights[0]!.x0, terraceY, z1], 'floor');
        b.box([flights[0]!.x1, 0, top], [flights[1]!.x0, terraceY, z1], 'floor');
        b.box([flights[1]!.x1, 0, top], [x1, terraceY, z1], 'floor');
        b.point('terrace-west', -14, terraceY, z1 - 6);
        b.point('terrace-east', 14, terraceY, z1 - 6);
        continue;
      }
      b.box([x0, 0, z0], [x1, BUILDING_H, z1], 'wall');
    }
  }

  // --- Plaza furniture.
  b.box([-3, 0, -3], [3, 0.6, 3], 'trim'); // fountain basin
  b.box([-0.5, 0, -0.5], [0.5, 2.5, 0.5], 'trim'); // fountain column
  for (const [x, z, w, d] of [
    [-8, -6, 2, 0.6], [6, -6, 2, 0.6], [-8, 5.4, 2, 0.6], [6, 5.4, 2, 0.6],
    [-6, -9, 0.6, 2], [5.4, -9, 0.6, 2], [-6, 7, 0.6, 2], [5.4, 7, 0.6, 2],
  ] as const) {
    b.box([x, 0, z], [x + w, 0.45, z + d], 'prop'); // benches
  }
  for (const [x, z] of [[-14, -14], [11, -14], [-14, 11], [11, 11]] as const) {
    b.box([x, 0, z], [x + 3, 0.8, z + 3], 'prop'); // planters
  }
  // A bus shelter on the west street.
  b.box([-24.5, 0, -6], [-24.2, 2.4, 6], 'rail');
  b.box([-25, 2.4, -6.3], [-21.5, 2.6, 6.3], 'trim', { nav: false });

  // --- Destinations.
  for (const [name, x, z] of [
    ['fountain-north', 0, 5], ['fountain-south', 0, -5], ['fountain-east', 5, 0], ['fountain-west', -5, 0],
    ['plaza-ne', 15, 15], ['plaza-nw', -15, 15], ['plaza-se', 15, -10], ['plaza-sw', -15, -10],
    ['corner-ne', 22, 22], ['corner-nw', -22, 22], ['corner-se', 22, -22], ['corner-sw', -22, -22],
    ['bus-stop', -23, 0],
    ['ring-north', 0, 66], ['ring-south', 0, -66], ['ring-east', 66, 0], ['ring-west', -66, 0],
    ['ring-ne', 66, 66], ['ring-nw', -66, 66], ['ring-se', 66, -66], ['ring-sw', -66, -66],
    ['avenue-west', -44, 22], ['avenue-east', 44, -22],
  ] as const) {
    b.point(name, x, 0, z);
  }

  return b.build({
    id: 'plaza',
    name: 'Town plaza (density test)',
    description: 'A 140 m town centre with a plaza, streets, blocks, passages and a park.',
    spawn: { position: { x: 0, y: 0, z: -21 }, yaw: Math.PI },
    overview: { position: { x: -26, y: 16, z: -26 }, yaw: (-3 * Math.PI) / 4, pitch: -0.42 },
  });
}
