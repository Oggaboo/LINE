# Navigation

CROWDLINE uses Recast and Detour (via `recast-navigation`, compiled to WebAssembly) to build a
tiled navmesh from the map's navigation geometry, and Detour queries to plan routes. Steering
never calls into WebAssembly per NPC per tick: the navmesh is also extracted once into flat
JavaScript arrays that the crowd core reads directly.

## The agent

The navmesh is built for one body size:

| Setting | Value | Why |
|---|---|---|
| Radius | 0.25 m | Shoulder half-width of an adult |
| Height | 1.8 m | Clearance needed under stairs, lintels and slabs |
| Max climb | 0.4 m | Must clear one 0.175 m stair riser with margin for voxel rounding |
| Max slope | 45° | Stair ramps are about 32°; steeper surfaces are not walkable |

## Generation settings

| Setting | Default | Notes |
|---|---|---|
| Voxel size (`cs`) | 0.15 m | Per map via `MapDef.navCellSize`; 0.2 m suits large outdoor maps |
| Voxel height (`ch`) | 0.1 m | |
| Tile size | 64 voxels | 9.6 m tiles at the default voxel size |
| Walkable radius | ceil(0.25 / cs) voxels | 0.30 m at 0.15 m voxels |
| Walkable height | 18 voxels | 1.8 m |
| Walkable climb | 4 voxels | 0.4 m |
| Max edge length | 80 voxels | |
| Max simplification error | 1.3 voxels | Boundaries may deviate up to about 0.2 m from the true outline |
| Min / merge region area | 8 / 20 voxels | Removes specks |
| Max vertices per polygon | 6 | |
| Detail sample distance / max error | 6 / 1 | |
| Route search nodes | 16,384 | Long routes across 100,000 m² maps complete |

Build time grows with the number of voxels (area ÷ voxel size²) and with the amount of input
geometry:

| Navigation area | Input triangles | Voxel size | Build time |
|---|---:|---:|---:|
| Furnished 3-storey building and grounds, about 15,000 m² walkable | 15,744 | 0.15 m | 0.5 s |
| City district, 480 m × 480 m, about 103,000 m² walkable | – | 0.2 m | 3.4 s |

Measured in Node; a desktop browser measures about the same.

## Stairs and storeys

- Stairs are navigated as ramps: the map builder gives every flight an invisible sloped slab
  through the step nosings (see [Maps](maps.md#stairs)). Detour sees a continuous surface; the
  renderer shows steps.
- Stacked flights need headroom: a flight above another flight must leave 1.8 m clear
  underneath. Sloped slabs (rather than solid wedges) make this automatic.
- Upper floors are slabs with holes for stair openings. Guard rails around the openings are
  regular navigation geometry, so nobody walks off the edge.
- Route corners carry the height of the surface, and the crowd core finds the floor under each
  NPC every tick from the detail triangles, so NPCs climb and descend smoothly.

## Navmesh data for steering

`extractNavData(navMesh, query, seeds)` produces, once per map:

| Field | Contents |
|---|---|
| `walls` | Navmesh boundary edges (polygon edges with no neighbour), 8 floats each: endpoints and the unit inward normal in x/z |
| `wallGrid` | 2 m spatial grid over the walls |
| `tris` | The detailed floor surface (9 floats per triangle) |
| `triGrid`, `triCum` | Spatial grid for floor lookups; cumulative area for area-weighted sampling |
| `area` | Walkable area in m² |

Only polygons reachable from the map's points are kept, so roofs, the tops of furniture and
other islands never receive NPCs.

Helpers:

- `findFloor(nav, x, z, yHint, maxDy, out)`: the floor triangle under a point, within `maxDy`
  of `yHint` (so the right storey is found), with its height in `out[0]`.
- `snapToFloor(nav, x, y, z, out, maxDy = 2, radius = 2)`: the walkable floor nearest a point,
  straight above or below it first, then in rings outwards up to `radius`; writes x, y, z to
  `out` and returns the triangle, or -1. For putting someone down where an estimate put them.
- `triHeight(nav, t, x, z)`: height of triangle `t` at a point.
- `sampleNavPoint(nav, r1, r2, r3)`: a uniformly distributed walkable point.
- `sampleNavPointNear(nav, x, z, radius, rand)`: a walkable point within `radius`.

## Routes

Routes are planned by Detour (`computePath`, up to 1,024 polygons, search extents 1 × 1.5 × 1 m)
and returned as string-pulled corners. The crowd core stores up to 24 corners per NPC and plans
the rest of a longer route when it gets there. Route requests go through a queue with a
deterministic per-tick budget (see [Crowd](crowd.md#route-planning)).

Every route query passes `NavWorld.filter`, which leaves out locked doors (see
[World objects](world-objects.md#how-locking-works)). A route request can carry the crowd agent
it is for (`PathSource`'s fifth argument), so the route can depend on who is asking: that is how
stair choice works.

## Choosing between staircases

Shortest-path routing sends everyone to the nearest staircase. In a busy building one core then
takes a queue down the corridor while another stands empty. People don't behave like that: they
trade walking distance against the queue they expect or can see, so the load spreads over the
alternatives. Some stick with the stairs they were heading for, and some switch. (In Haghani and
Sarvi's exit-choice experiments, people weigh distance against crowding, and few change their
minds twice. In observations of crowds at exits and of station stairs, congestion spreads the load
over the alternatives.)

The engine does this for any map with more than one stair core. `stairCore()` declares each core
(`MapDef.stairs`, a `StairDef` with an `id`, its plan `rect`, the heights it joins and an
optional `flow`). At build time each core becomes its own navmesh area, with a route filter that
makes every *other* core 25 times as costly. A route between storeys goes through the core
chosen for it.

For a trip between storeys, each core that serves both storeys gets a cost in seconds:

| Term | |
|---|---|
| walk | (distance to the core + distance from it to the destination) / 1.3 m/s |
| wait | people ahead of you for that core (heading for it, and nearer to it than you) / its flow (1 person/s unless the map says), minus the time it takes you to get there; never below zero |
| inertia | the core you're already heading for costs `switchCost` (12 s) less |

The choice is a logit draw: P(core) ∝ exp(−cost / 8 s). A core 8 s quicker is 2.7 times as
likely to be chosen. A new trip makes a fresh choice. Re-planning the same trip (stuck, or a long
route) keeps it. People still on their starting storey and within 25 m of their core reconsider
every 5 s or so. If the draw comes out differently, they switch and get a new route to the same
destination, at most once per trip.

**A blocked staircase.** A core's flow is also watched. Once it has had a queue for 6 s (3 or
more people heading for it within 10 m of it), the people stepping onto its stairs each second
are counted (smoothed: 15% a second). When that falls below `stallFlow` (0.35 people a second)
*and* people can see why (someone standing in its way with a queue behind them, from the
[reaction system](reactions.md): `setObstructed`), the core's wait is worked out with the flow
seen (at least 0.05) instead of the map's. A staircase someone is blocking then looks as slow
as it is, and people in sight of it switch. An ordinary jam keeps the map's figure: people judge
a queue they can see moving by its length, and letting every slow jam send people the long way
round made crowds worse in the corridors (more people stuck and cornered) for less time on the
stairs. Someone held up who decides to go another way reconsiders at once with their blocked
core counted against (`reconsiderNow`). `switchesFrom[k]` counts switches away from core k.

Tunables are in `ROUTE_PARAMS` (`src/sim/route-choice.ts`): `walkSpeed`, `stairFlow`,
`logitScale`, `switchCost`, `seeRadius`, `reconsiderEvery`, `queueNear`, `queueRadius`,
`queueSettle`, `flowFollow`, `flowFloor`, `stallFlow`.

Measured in a 930-person scheduled change-over over three storeys with three 2 m switchback cores
(mean of four seeds):

| | Shortest path | Route choice |
|---|---|---|
| People using the west / middle / east core | 112 / 237 / 56 | 170 / 179 / 106 |
| Person-seconds of stair-goers standing still in corridors | 3,257 | 2,244 |

## Spaces

The navmesh says where people can walk. People also know what a piece of floor *is*: the corridor
they're walking down, the room they're going to, somebody else's office, a doorway, a staircase.
The space map gives the engine the same knowledge (`src/nav/spaces.ts`). It's built at load from
what a map already declares, with no extra authoring:

| Space | Comes from | Who goes in | Stand there? |
|---|---|---|---|
| A place | `MapDef.places`, plus floor connected to it within 1.5 m (never through a wall or a doorway) | A room: only people whose route uses it. A passage (`passage: true`: corridors, lobbies, halls, yards): anyone | Yes |
| An opening | Every opening in a wall (`MapDef.openings`, recorded by `wallWithDoors`, doors included) | A doorway into a room: only people whose route uses it. An opening between two passages (a *throughway*: a stair lobby's door onto a corridor, say; `SpaceMap.throughway`): anyone | No |
| A stair core | `MapDef.stairs`: its flights and half-landings | Only people whose route takes it | No |
| Open floor | Everything else | Anyone | Yes |

`spaceAt(spaces, x, y, z)` looks a point up in O(1): the floor is rasterised into 0.25 m cells, one
raster per metre of height, so storeys and stairs above each other don't mix. Maps that declare
no places, openings or stair cores get no space map, and nobody pays for it.

What people do with it:

- **Keeping to their route's spaces.** Each route records the spaces it passes through (sampled
  every 0.25 m). In steering, the boundary of a room, doorway or staircase the route doesn't use
  is an edge of the floor (see [Crowd](crowd.md#the-edge-of-the-floor)): keeping to their side,
  stepping aside for people coming the other way, overtaking and crowd pressure can't take
  anyone into a room they aren't going to. It's a hard limit while they're moving; someone held
  up for 2 s (`spaceStuck`) may use the mouth of a doorway to get out of a pocket (a door
  recess, a corner).
- **Self-check.** Anyone standing in a room, doorway or staircase their route doesn't use for
  about a second plans their route again from where they stand, which leads out of it.
- **Where people wait.** People waiting to go into a place, or at a locked door, stand in the space
  just outside its door (the corridor outside a room, not a stair lobby or the room across
  the way), at least 0.6 m clear of every doorway and 2 m clear of every throughway (everyone
  going that way passes there), facing the door they're waiting for. Anyone
  pushed into a doorway or onto stairs while waiting picks another spot. See
  [Let them out first](population.md#let-them-out-first).

Measured with an anomaly census over a 930-person scheduled change-over (every person with a body
checked every second; four runs):

| | Before the space map | With it |
|---|---:|---:|
| In a room that's neither where they came from nor where they're going (person-s / people) | 8,789 / 331 | 714 / 25 |
| Waiting in a doorway, on stairs or in a stair lobby | 1,192 / 123 | 310 / 66 |
| Still for 5 s or more on stairs | 597 / 125 | 527 / 101 |
| On their way, still for 10 s or more | 814 / 172 | 1,504 / 256 |
| On their way, stuck in a corner | 625 / 190 | 1,013 / 217 |

The cost is in the last two rows: corridors carry everyone who used to spill into other rooms and
stair lobbies, and the people waiting to go in, so more people stand held up in them for a while.
Turning off single mechanisms (keeping to a side, overtaking, stepping aside for people coming
the other way) moved people out of doorways only by jamming the stairs; keeping to the route's
spaces is the one change that did it without. Corridor flow and the fundamental diagram are
unchanged (see [Crowd](crowd.md)).

## Reachability checks

`connectivityFailures(query, map)` checks that every map point can reach every other, using a
hub point (2(n−1) queries rather than n(n−1)). The engine panel shows the result for the loaded
map, and the test suite runs it on every registered map.
