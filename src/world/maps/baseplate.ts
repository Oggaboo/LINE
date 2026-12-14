/**
 * Baseplate: a flat 200 m plate with reference shapes for checking movement, navmesh limits
 * and scale. Everything is at standard building dimensions so results carry over.
 */
import { MapBuilder, wallWithDoors } from '../builder';
import { BUILDING, type MapDef } from '../map';

export function baseplate(): MapDef {
  const b = new MapBuilder();
  b.ground(50);

  // Scale cubes: 0.3 m (a climbable step), 0.5 m, 1 m, 2 m.
  b.box([-14, 0, -4], [-13.4, 0.3, -3.4], 'prop');
  b.box([-12, 0, -4], [-11.5, 0.5, -3.5], 'prop');
  b.box([-10, 0, -4], [-9, 1, -3], 'prop');
  b.box([-7.5, 0, -4.5], [-5.5, 2, -2.5], 'prop');

  // A wall with a standard door, and a point behind it.
  wallWithDoors(b, 'x', -4, 4, -12, 0, BUILDING.wallHeight, [[0, BUILDING.doorWidth]]);
  b.point('behind-wall', 0, 0, -15);

  // Ramps rising 1.5 m at 15°, 30°, 45° and 55°, each onto a 2 m deep platform.
  // 55° is steeper than the navmesh limit (45°): it must stay red/unwalkable.
  const angles = [15, 30, 45, 55];
  angles.forEach((deg, i) => {
    const x0 = 8 + i * 4;
    const runLen = 1.5 / Math.tan((deg * Math.PI) / 180);
    b.ramp([x0, 0, -4 - runLen], [x0 + 2.5, 1.5, -4], '-z', 'ramp');
    b.box([x0, 0, -6 - runLen], [x0 + 2.5, 1.5, -4 - runLen], 'floor');
    if (deg <= 30) b.point(`ramp-${deg}-top`, x0 + 1.25, 1.5, -5 - runLen);
  });

  // A standard flight of stairs (10 risers = 1.75 m) onto a platform.
  const flight = b.stairs({ x: 26, y: 0, z: -6, dir: '-z', risers: 10 });
  b.box([25.5, 0, flight.topEdge - 3], [28.5, flight.topY, flight.topEdge], 'floor');
  b.point('stairs-top', 27, flight.topY, flight.topEdge - 1.5);

  // Tunnels: 2.1 m clearance (NPCs fit) and 1.6 m (too low for a 1.8 m NPC).
  const tunnel = (x0: number, clearance: number) => {
    b.box([x0, 0, 4], [x0 + 0.3, clearance + 0.3, 10], 'wall');
    b.box([x0 + 2.3, 0, 4], [x0 + 2.6, clearance + 0.3, 10], 'wall');
    b.box([x0, clearance, 4], [x0 + 2.6, clearance + 0.3, 10], 'trim');
  };
  tunnel(10, 2.1);
  tunnel(16, 1.6);
  b.point('tunnel-2.1m', 11.3, 0, 7);

  b.point('spawn', 0, 0, 8);
  b.point('field-west', -30, 0, 20);
  b.point('field-east', 40, 0, 25);

  return b.build({
    id: 'baseplate',
    name: 'Baseplate',
    description: 'Flat plate with scale cubes, a doorway, ramps, stairs and tunnels.',
    spawn: { position: { x: 0, y: 0, z: 8 }, yaw: 0 },
  });
}
