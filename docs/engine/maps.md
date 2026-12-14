# Maps

A map is code: a function that returns a `MapDef`. There is no editor yet; the map builder
makes greybox construction quick and keeps navigation-critical dimensions (stairs, doors,
headroom) correct by construction.

## The map format

```ts
interface MapDef {
  id: string;
  name: string;
  description: string;
  spawn: { position: Vec3; yaw: number };          // player start
  prims: Prim[];                                     // geometry
  points: MapPoint[];                                // named test points
  places: PlaceDef[];                                // named areas with slots
  anchors?: AnchorDef[];                             // where small moments can happen (see below)
  buildings?: BuildingDef[];                         // what solid buildings are for (see Buildings and entrances)
  scenario?: string;                                 // population (see Population)
  navCellSize?: number;                              // navmesh voxel size, default 0.15 m
  overview?: { position: Vec3; yaw: number; pitch: number }; // fixed benchmark camera
  tour?: { at?: number; route: Vec3[] };            // route for the tour benchmark (see Performance)
}
```

Units are metres; y is up. Yaw follows one convention everywhere: a body with yaw θ faces
(−sin θ, −cos θ) in x/z, so yaw 0 faces −z, −π/2 faces +x, π faces +z.

### Primitives and flags

Two convex primitives: `box` (axis-aligned) and `ramp` (a wedge rising towards one of `+x`,
`-x`, `+z`, `-z`, optionally a sloped slab of a given `thickness` with headroom underneath).

Every primitive carries three independent flags:

| Flag | Meaning |
|---|---|
| `visible` | Drawn by the renderer |
| `collide` | Blocks the player (becomes a Rapier collider) |
| `nav` | Feeds navmesh generation |

The flags are separate because what you see, what you bump into and what NPCs walk on are not
always the same thing. Stairs are drawn as steps, but physics and navigation see one smooth
ramp. Chairs are visible but neither collide nor block navigation, so the aisle behind them
stays walkable and seated NPCs can occupy them. Wall-mounted boards are visible and
non-navigable. A ground plane can be visible far beyond the area the navmesh needs to cover.

Materials: `ground`, `floor`, `wall`, `trim`, `stairs`, `prop`, `ramp`, `rail`.

## The map builder

```ts
const b = new MapBuilder();
b.box(min, max, material, flags?)         // flags default to visible, collide, nav
b.ramp(min, max, rise, material, flags?)  // flags may include { thickness }
b.stairs(spec)                            // a straight flight; returns { topEdge, topY }
b.ground(navHalfExtent)                   // 200 m baseplate, navmesh within the given half-extent
b.point(name, x, y, z)                    // a named test point
b.place(spec)                             // a named area with slots; returns the PlaceDef
b.slab(rect, holes, top, thickness?, material?) // a floor slab with rectangular holes
b.building(def)                           // declares a building (use, size, entrances)
b.build(meta)                             // the MapDef
```

Rectangles (`Rect`) are `[x0, z0, x1, z1]`.

### Stairs

`stairs({ x, y, z, dir, risers, width?, rise?, run?, material? })` builds a straight flight.
Defaults: 0.175 m rise, 0.28 m run, 2 m wide. It draws each step as a non-colliding,
non-navigable box, and adds one invisible sloped slab (0.35 m thick, measured vertically)
through the step nosings for physics and navigation. The slab starts one tread before the first
riser so there is no lip at the bottom, and its underside slopes too, so flights can stack in a
stairwell with full headroom. A flight with N risers has N−1 treads; the Nth riser lands on
whatever you put at `topEdge` (a landing or the floor above).

### Stair cores

`stairCore(b, { id?, x, z, dir, floors, floorHeight?, laneWidth?, landingDepth? })` builds a
switchback stair between `floors` storeys: on each storey a flight climbs half a floor to a
landing, and a second flight climbs back to the storey above. It adds the dividing wall between
the lanes and guard rails around the opening on upper floors, and returns the `hole` to leave in
each upper slab:

```ts
const core = stairCore(b, { x: 32, z: -10.5, dir: '+x', floors: 3 });
for (let f = 1; f < 3; f++) b.slab([-40, -11, 40, 11], [core.hole], f * 3.5);
```

Leave a **floor landing at least 3 m deep** in front of the flights on every storey (between the
flights' foot at `x` and the nearest wall). Up, down and through traffic all cross there; a 2 m
landing gridlocks once a few hundred people arrive at once. Don't put an outside door straight
onto a floor landing either: it turns the landing into a crossroads.

Two lanes of `laneWidth` (default 2 m) carry two-way traffic: with the crowd core's passing-side
rule, people going up take the inside of each turn and people going down the outside, so the
lanes don't cross. Stairs are usually a building's bottleneck: plan about one 2 m core per 300
people who change floors at the same time (see [Population](population.md#measured-behaviour)).

`stairCore` also declares the core in `MapDef.stairs` (`b.stairway(def)` does this by hand). With
two or more cores, people choose between them by walking time and queue, so the load spreads out
(see [Navigation](navigation.md#choosing-between-staircases)). Give a stair lobby double doors
(2.4 m) onto the corridor, **opening onto the floor landing in front of the flights**, not beside
the stairwell's guard rail. On an intermediate storey both flights meet the floor at the landing,
so four streams cross there (off the flight from below, onto it going down, onto the flight up,
off it from above). A door beside the rail sends everyone into a pocket alongside the rail and
round its end into that crossing; in a 930-person test that one change cut time spent stuck
around the stairs by about 70%.

### Floor slabs

`slab(rect, holes, top, thickness = 0.2)` covers a rectangle except for any number of
rectangular holes (stairwells, atriums, light wells). It is split into boxes column by column,
so holes can be anywhere.

### Walls with doors

`wallWithDoors(b, axis, from, to, at, y0, height, doors?, material?, thickness?, doorHeight?)`
builds a wall along `x` (at z = `at`) or `z` (at x = `at`), with openings given as
`[centre, width]` pairs and lintels above them. The door height defaults to 2.1 m and walls
to 0.2 m thick.

Give an opening an id, `[centre, width, id, state?, swing?]`, and it becomes a door that people
open, close and lock (add `'slide'` as a sixth element for a sliding door, a lift's); see [World objects](world-objects.md#doors). Every opening, door or not, is
recorded in `MapDef.openings` (`b.opening(def)` declares one directly): it's where one space ends
and the next begins (see [Spaces](navigation.md#spaces)). `b.door(def)` and
`b.lightSwitch(def)` declare doors and light switches directly.

Door widths matter for flow. The navmesh shrinks every opening by 0.3 m on each side (the
0.25 m body radius rounded up to whole 0.15 m voxels), so a 1.2 m door is 0.6 m wide for NPC
centres (single file), a 1.6 m door takes two-way traffic, and 2.4 m and wider let groups pass.

### Seating

`seating(b, { x, z, y, cols, rows, colPitch, rowPitch, facing, desks? })` places rows of seats
with a desk in front of each (0.6 m × 0.64 m, 0.74 m high), and returns their seat slots.
Columns run along x, rows along z; people face `+x` or `-x`. Desks block walking and chairs
don't, so each column has an aisle behind its chairs.

Leave at least 1.3 m between a wall and the first column of seats, and use a column pitch of
2.1 m or more: aisles narrower than about 0.9 m for NPC centres (after navmesh erosion) become
single-file dead ends that people block for each other.

## Places and slots

A place is a named area with an optional set of slots:

```ts
b.place({
  id: 'office-2',            // referenced by schedules
  name: 'Office 2',
  kind: 'room',              // free-form category ("room", "corridor", "outdoor"...)
  rect: [x0, z0, x1, z1],    // floor plan
  y: 3.5,                    // floor height
  height: 3.3,               // clear height (default 3.3 m)
  entry: { x, y, z },        // a walkable point inside (default: the rect centre)
  slots: [...seats, desk],   // seats and standing spots
  passage: false,            // true for places people pass through: corridors, lobbies, halls
});
```

Mark corridors, lobbies, halls and yards `passage: true`. Other places are rooms: people keep out
of them unless their route goes there, and step back out if a crowd pushes them in (see
[Spaces](navigation.md#spaces)).

```ts
interface SlotDef {
  position: Vec3;            // floor point the NPC stands on, or the point under a seat
  yaw: number;               // direction to face while using it
  kind: 'seat' | 'stand';
  tag?: string;              // e.g. 'front', 'counter': schedules can ask for a slot by tag
}
```

Slots are smart objects: one NPC at a time uses a slot, the engine handles reservation and
hand-over, and the NPC sits (seats) or stands facing the slot's yaw. A slot's position doesn't
need to be on the navmesh: NPCs walk to within 1.2 m and the enter transition takes them the
rest of the way.

Each place's entry point is also added as a map point (`place:<id>`), so the connectivity test
covers every place.

## Buildings and entrances

Most buildings in a big map are solid boxes: their insides are never built. They still have
people in them. Declare each one, with its use and size, and give it ways in:

```ts
const door = entrance(b, {
  id: 'no-12-door',          // the hidden place; the door is 'no-12-door-door'
  name: '12 High Street',
  axis: 'x', at: 0,          // in the facade along x at z = 0...
  inward: 1,                 // ...going in towards +z
  centre: -9, y: 0,          // door centre along the facade, floor height
  kind: 'stairs',            // 'stairs' (a hinged door) or 'lift' (sliding doors)
  top: 18,                   // the building's height, to fill above the room
  setting: 'home',
});
b.slab(rect, [door.hole], 18, 18, 'wall');   // the building's mass, leaving the room out
b.building({ id: 'no-12', name: '12 High Street', use: 'flats', ground: 'shops', rect, floors: 5, entrances: [door.place.id], lift: false });
```

`entrance(b, spec)` builds a way into a building whose inside isn't built: a door in the facade
(shut until someone goes through it), a small room behind it (the foot of the stairs, 2.6 m deep
by default; or a lift car, 1.8 m, behind sliding doors), a ceiling over it up to `top`, and a
**hidden place** at the back of the room. It returns the room's footprint (`hole`), to leave out
of the building's mass, and the place. Width and depth can be set (`width`, `depth`).

A hidden place (`PlaceDef.hidden: { door }`) is the inside of a building: people in it have no
body; they appear at the back of the room when they leave and vanish there when they arrive,
never in view (see [Population](population.md#out-of-sight)). Schedules use it like any place.
`door` is the door between it and the world, seen through while it's open. A hidden place without
a door is a spot out in the open but out of sight, such as a way off the map round a corner (see
[Streets](streets.md#streets-that-go-off-the-map)): it counts as seen whenever the spot is in view,
so nobody appears or vanishes there while you watch.

`b.building(def)` declares a building for scenarios to fill (see
[Population](population.md#buildings-who-lives-and-works-there)):

| `BuildingDef` field | Meaning |
|---|---|
| `id`, `name` | As for places |
| `use` | What its floors are: `'flats'`, `'offices'`, `'shops'`, or anything a scenario understands |
| `ground` | The ground floor's use, if different (shops under flats) |
| `rect` | Footprint (it may reach beyond the map, for the near side of a building across a boundary road) |
| `floors` | Storeys, ground floor included |
| `entrances` | Its hidden places: front doors, lifts |
| `lift` | People leave by lift (a car-load at a time) |

Rooms built inside a building (an office's ground floor, say) are ordinary places; give the
building lifts at the back of them (`entrance` with `kind: 'lift'`) to reach the floors above.

## Chunks and portals

`b.chunk({ id, name, rect, y0, y1 })` declares a chunk (a storey, an outdoor area) and
`b.portal(a, b, position, kind)` joins two chunks at a door, stair or opening. Chunks decide
which NPC records get physical bodies; see [Chunks and population LOD](lod.md).

## Anchors

Where a [small moment](small-moments.md) can happen: a kerb, a bus stop, a café door. The kind is
the map's own word; moments name the kinds they need.

```ts
b.anchor('stop', 12, 0, -6.5);   // kind, x, y, z
```

Every map also has a `door` anchor at each of its doors and a `kerb` anchor at both ends of each
crossing, without listing them.

## Test points and reachability

Map points are used by the connectivity test (every point must be able to reach every other)
and as fallback destinations. The engine panel shows "all test points connected" or the number
of unreachable pairs. The test suite runs the same check on every registered map.

## Registering a map

Add the function to `MAPS` in `src/world/maps/index.ts`. It then appears in the panel's map list
and is reachable at `#<id>`.
