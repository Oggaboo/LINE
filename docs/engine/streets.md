# Streets

Roads with lanes, raised pavements, junctions, crossings, parking bays, signals and street
furniture, in the map format like everything else. `src/world/streets.ts`.

A street is built from **paved blocks** (a slab whose top is the pavement, its edge the kerb) and
the **carriageways** between them, lower by the kerb's height. Each piece gives:

- **geometry:** kerbs (real steps for the player and NPCs), painted markings, poles, trees;
- **navigation areas:** carriageways are `road` (walkable, but costly to route over), crossings
  are `crossing` (as cheap as a pavement), so people keep to the pavements and cross at crossings,
  unless the nearest one is far out of their way, when they cross where they are, as people do;
- **data** for traffic ([Traffic](traffic.md)): lanes with directions and uses, junctions,
  crossings, bays, signals.

## Building a street

```ts
import { MapBuilder } from '../src/world/builder';
import { crossing, junction, pavedBlock, road, signal, furniture, STREET } from '../src/world/streets';

const b = new MapBuilder();
b.box([-100, -1.15, -30], [100, -0.15, 30], 'road');           // the ground: carriageway level
const plot = pavedBlock(b, [-90, -25, 90, -5], 4, 0);          // a block: pavement 4 m wide, top at 0
pavedBlock(b, [-90, 4.7, 90, 25], 4, 0);
const high = road(b, {
  id: 'high-street', name: 'High Street', axis: 'x', rect: [-90, -5, 90, 4.7], y: -0.15, limit: 13.4,
  lanes: [                                                     // across the road, low z to high z
    { width: 2.2, dir: -1, use: 'park' },
    { width: 3.75, dir: -1, use: 'drive' },
    { width: 3.75, dir: 1, use: 'drive' },
  ],
}, { bayGaps: [[-3, 3]] });                                    // no parking on the crossing
crossing(b, high, { id: 'zebra', at: 0, kind: 'zebra' });
furniture(b, { axis: 'x', kerbAt: -5, side: -1, from: -90, to: 90, every: 24, trees: true, y: 0 });
// buildings go on `plot`
```

`road()` checks the lanes add up to the carriageway's width, paints the lines (a double centre
line between directions, dashes between lanes going the same way, a solid edge to parking, bus
and cycle lanes), and lays out parking bays along parking lanes, a bay every 6 m, clear of
`bayGaps`. `MapBuilder.peekBays()` returns them, to park something in.

## The pieces

| Piece | Function | Data (`MapDef`) |
|---|---|---|
| Paved block | `pavedBlock(b, rect, pavement, top?, kerb?)`: returns the plot inside the pavement | |
| Road | `road(b, def, { bayGaps })`: axis-aligned carriageway, lanes, markings, bays | `roads`, `bays`, `navAreas` |
| Junction | `junction(b, def)`: the box where roads meet; `plan` for signals (phases, offset, pedestrian stages: see [Traffic](traffic.md#signals)), `priority` for the axis with priority without them | `junctions`, `navAreas` |
| Crossing | `crossing(b, road, { id, at, kind, width?, signal? })`: `zebra` (stripes), `signal` (two edge lines), `plain` (a dropped kerb, unpainted) | `crossings`, `navAreas` |
| Signal | `signal(b, def)`: a pole and a head facing `yaw`, for vehicles or pedestrians, at a junction or crossing; the renderer lights it from the clock | `signals` |
| Furniture | `furniture(b, spec)`: lamp posts every so many metres along a kerb, trees between if asked, gaps left at crossings | |

Lanes: `{ width, dir: 1 | -1, use: 'drive' | 'bus' | 'park' | 'cycle' }`, listed across the road
from the low cross-axis coordinate to the high one; `dir` is the direction of travel along the
road's axis. For right-hand traffic, traffic going towards +x keeps to high z and traffic going
towards +z keeps to low x; mirror them for left-hand traffic.

`STREET` holds the standard dimensions: kerb 0.15 m, lane 3.25 m, parking 2.2 m, bus lane 3.5 m,
cycle lane 1.6 m, bays 6 m, crossings 3 m wide, zebra stripes 0.6 m.

Three materials go with streets: `road`, `pavement` and `marking`; and `foliage` for trees.

## Streets that go off the map

Vehicles come into a map at lanes that start at no junction and leave at lanes that end at none,
so put those ends out of sight: take the road on past the edge of what's seen, round a corner,
and under a building, with the lane ends under the deck. Its pavements can end there too, each at
a **hidden place without a door** (`PlaceDef.hidden: {}`): people on foot come into the map and
leave it there, appearing and vanishing only while the spot is out of view, so a street seems to
carry on round the corner.

## Routes

Every route query costs `road` areas `NAV_AREA_COST.road` (6) times their length and `crossing`
areas 1 (`src/nav/navmesh.ts`; both crowd backends use them). So someone 10 m from a zebra walks
to it, and someone 70 m from it crosses where they are (the detour would cost more than the
road). Areas are marked on the navmesh like door openings; their rectangles keep them off the
pavements.

## Measured

| | |
|---|---|
| A crossing 10 m away | the route is over the road only on the crossing |
| A crossing 70 m away | the route crosses straight over (the detour would be 140 m) |
| A 200 m district of 24 road segments, 52 crossings, about 140 bays, 458 people with plans | 0.05% of time on foot is on a carriageway away from a crossing |

## Limits

- Roads are straight and axis-aligned; no curves or diagonals yet.
- People don't jaywalk on impatience yet, nor cross against the lights: the only reason to cross
  away from a crossing is distance.
