# Getting started

## Requirements

- Node.js 22 or later, npm 10.
- A browser with WebAssembly and WebGPU or WebGL 2: current Chrome, Edge, Firefox or Safari,
  desktop or mobile.

## Install and run

```bash
npm install
npm run dev                      # development server: http://localhost:5173/#plaza
npm test                         # all tests (Node)
npm run typecheck
npm run build                    # production build in dist/
npm run build:artifact           # single-page bundle for hosting as an embedded artifact
npm run smoke                    # headless browser check of a production build
npm run bench                    # simulation benchmarks in Node (see Performance)
```

The map is chosen by the URL hash (`#plaza`, `#city`, `#corridor`...). Query parameters are for
development:

| Parameter | Effect |
|---|---|
| `?npcs=20000` | Ambient population size on maps without a scenario (0 to 100,000) |
| `?crowd=detour` | Use the Detour crowd backend instead of the CROWDLINE crowd core |
| `?seed=7` | World seed (default 20261127) |
| `?sim=main` | Run the simulation on the main thread instead of a worker |
| `?renderer=webgl` | Skip WebGPU and use WebGL 2 |

## Controls

| Input | Action |
|---|---|
| Click the view | Capture the mouse to look around (drag to look where pointer lock isn't available) |
| WASD / arrows | Move; Shift sprints; Space jumps |
| F | Fly (Space up, C down) |
| N | Show the navmesh |
| R | Respawn |
| H | Hide or show the engine panel |
| Touch | Left half: move stick; drag elsewhere to look; on-screen buttons for jump, fly and navmesh |

The engine panel shows frame time, simulation tick cost, simulation speed, NPC counts, bumps,
route planning, navmesh build stats and reachability. On maps with a scenario it adds the world
clock with ×1, ×4 and ×16 speed, a "jump to" list of moments, and schedule progress.

## Project layout

| Folder | Contents | Runs in |
|---|---|---|
| `src/core` | Seeded RNG, fixed-step accumulator, spatial grids, maths | anywhere |
| `src/world` | Map format, map builder, geometry, maps | anywhere |
| `src/nav` | Navmesh build and queries, navmesh data for steering | anywhere |
| `src/crowd` | CROWDLINE crowd core and the Detour backend, behind one interface | anywhere |
| `src/population` | NPC records, appearance, world clock, schedules and slots, scenario types | anywhere |
| `src/scenarios` | Scenarios (populations with schedules) and their registry | anywhere |
| `src/sim` | The simulation, its runner and worker entry, the message protocol | worker, main thread, Node |
| `src/render` | three.js view, character meshes and GPU animation | main thread |
| `src/player`, `src/input` | First-person controller (Rapier), keyboard, mouse and touch | main thread |
| `src/devtools`, `src/app` | Engine panel, benchmark, recorder, wiring | main thread |

"Anywhere" means the code has no rendering, physics, input or DOM dependencies, so it runs in a
worker and in Node. A test enforces this.

## Your first map

Maps are functions that return a `MapDef`. This one is a hall with a door, 24 seats with desks,
and a square outside:

```ts
// src/world/maps/hall.ts
import { MapBuilder, seating, wallWithDoors } from '../builder';
import type { MapDef } from '../map';

export function hall(): MapDef {
  const b = new MapBuilder();
  b.ground(40); // 200 m baseplate; the navmesh covers 40 m around the origin

  // A 20 m x 12 m hall with a 2 m doorway in the south wall.
  wallWithDoors(b, 'x', -10, 10, -6, 0, 3.3, [[0, 2]]);
  wallWithDoors(b, 'x', -10, 10, 6, 0, 3.3);
  wallWithDoors(b, 'z', -6, 6, -10, 0, 3.3);
  wallWithDoors(b, 'z', -6, 6, 10, 0, 3.3);

  // Four rows of six seats facing +x, each with a desk in front.
  const seats = seating(b, { x: -6, z: -3, y: 0, cols: 6, rows: 4, colPitch: 2.1, rowPitch: 1.5, facing: '+x' });

  b.place({
    id: 'hall', name: 'Hall', kind: 'room',
    rect: [-9.7, -5.7, 9.7, 5.7], y: 0,
    entry: { x: 0, y: 0, z: -4.5 },
    slots: seats,
  });
  b.place({ id: 'square', name: 'Square', kind: 'outdoor', rect: [-25, -35, 25, -12], y: 0 });

  return b.build({
    id: 'hall',
    name: 'Hall',
    description: 'A seated hall and a square outside.',
    spawn: { position: { x: 0, y: 0, z: -20 }, yaw: Math.PI },
  });
}
```

Register it in `src/world/maps/index.ts` (`MAPS`), then open `http://localhost:5173/#hall`. The
navmesh test suite automatically checks that every place's entry point is reachable.

## Your first scenario

A scenario creates the NPC records for a map. Each record has a stable id, an appearance, a
walking speed and a schedule:

```ts
// src/scenarios/hall-day.ts
import { appearanceFor } from '../population/appearance';
import { hm } from '../population/clock';
import type { NpcRecord } from '../population/records';
import type { Scenario } from '../population/scenario';

export const hallDay: Scenario = {
  id: 'hall-day',
  create(_map, rng) {
    const records: NpcRecord[] = [];
    for (let id = 0; id < 24; id++) {
      records.push({
        id,
        name: `Visitor ${id + 1}`,
        role: 'visitor',
        appearance: appearanceFor(id),
        speed: rng.range(1.1, 1.6),
        departure: [0, 30], // leave 0-30 s after a block ends
        home: 'square',
        schedule: {
          blocks: [
            { label: 'Arrive', start: hm(9, 0), end: hm(9, 30), activity: { place: 'square', mode: 'wander' } },
            { label: 'Talk', start: hm(9, 30), end: hm(10, 30), activity: { place: 'hall', mode: 'seat', slot: id } },
            { label: 'Leave', start: hm(10, 30), end: hm(23, 59), activity: { place: 'square', mode: 'wander' } },
          ],
        },
      });
    }
    return {
      name: 'Hall day',
      records,
      start: hm(9, 25),
      periods: [{ label: 'Talk', start: hm(9, 30), end: hm(10, 30) }],
      moments: [{ label: 'Doors open (09:29)', time: hm(9, 29) }],
    };
  },
};
```

Register it in `src/scenarios/index.ts` (`SCENARIOS`) and add `scenario: 'hall-day'` to the
map's `build()` call. The map now loads at 09:25 with 24 people on the square; at 09:30 they
walk into the hall, wait by the door if people are still coming out, and sit down in their seats.

Next: [Architecture](architecture.md), or jump to [Maps](maps.md) and [Population](population.md).
