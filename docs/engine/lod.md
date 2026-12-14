# Chunks and population LOD

Every NPC record always exists and always follows its schedule. Only the ones that matter to
the player get a **body**: a crowd agent that steers, collides, animates and is drawn. The rest
carry on **abstractly**, at a tiny fraction of the cost. Switching between the two is invisible:
a body is never added or removed where the player can see it, and a record keeps its seat,
destination and appearance across the switch.

Population LOD applies to maps with a scenario (records). Ambient populations are always fully
simulated, with the crowd core's distance-based [simulation LOD](crowd.md#simulation-lod).

## Chunks and portals

A chunk is a unit of relevance: a storey, an outdoor area, later a city block. Chunks are boxes,
tested in the order they are declared, so a building's storeys can sit inside a larger outdoor
chunk declared after them. Portals join chunks: doors, stairs, openings.

```ts
for (let f = 0; f < 3; f++) {
  b.chunk({ id: `floor-${f}`, name: `Floor ${f}`, rect: [-40.5, -11.5, 40.5, 11.5], y0: f * 3.5 - 0.6, y1: (f + 1) * 3.5 - 0.6 });
}
b.chunk({ id: 'outside', name: 'Outside', rect: [-100, -100, 100, 100], y0: -1, y1: 3 });
b.portal('floor-0', 'outside', { x: 5, y: 0, z: -11 }, 'door');
b.portal('floor-0', 'floor-1', { x: 32, y: 1.75, z: -8.5 }, 'stairs');
b.portal('floor-1', 'floor-2', { x: 32, y: 5.25, z: -8.5 }, 'stairs');
```

Make each storey's chunk start a little below its floor (here 0.6 m) so people on a stair belong
to the storey they are nearest. `ChunkGraph` gives the chunk of a point (`chunkAt`) and the
number of portal hops between two chunks (`distance`). A map without chunks is one chunk.

## Who gets a body

| Rule | Default | Parameter |
|---|---|---|
| Records in the player's chunk, or within this many portal hops of it | 1 hop | `chunkHops` |
| Records within this distance, whatever their chunk | 25 m | `keepRadius` |
| Records travelling *towards* either of the above | | |

The third rule matters: abstract travel doesn't model congestion, so a body dropped into the
middle of a route can land inside a jam. People heading into the player's area get their body at
the start of their trip, where there's room, and walk the whole way.

### Removing a body

A body is removed only when **all** of these hold (the rule from the design: someone standing
two metres behind you never vanishes while you read a noticeboard):

1. It has been out of view for at least 4 s (`unseenSeconds`), counting from when it was last seen
   or, for a new body, from when it was added.
2. It is out of the relevant area by a margin: 1 m beyond a chunk boundary vertically
   (`keepMargin`) and 5 m beyond `keepRadius` (`keepRadiusMargin`). The margins stop people who
   walk along a boundary from flipping between body and no body.
3. It is outside the 8 m bubble around the player (`bubble`).

### Adding a body

A body is added only where the player can't see it. A record that becomes relevant while in view
stays abstract until the player looks away.

### Events (scenes)

Somewhere an event is playing out counts as relevant too, as if someone stood there, so walking
away from it doesn't take it apart behind your back (see [Events](events.md#the-director)):

| Rule | Default | Parameter |
|---|---|---|
| Records within this distance of a scene (horizontally) have a body, or get one | 18 m | `sceneRadius` |
| ...on its floor: within this height of it | 2.5 m | `sceneHeight` |
| Someone the host says to keep (the people in an event) is never removed | | `LodHost.keep` |

The host supplies the scenes (`LodHost.scenes`); the simulation gives the director's and those
of scenario events with a `scene`. While an event asked for with `show` is being cast, the LOD
runs as if there were no viewer (everyone has a body), so it can be cast anywhere.

### What "in view" means

Deliberately generous: inside the camera's frustum plus a 0.2 rad margin (`frustumMargin`), within
90 m (`viewDistance`), and either in the player's chunk or within 12 m of the player
(`nearOtherChunk`), which covers looking through a door or down a stairwell. Anything within
1.5 m counts as in view whatever the camera does.

### Cost control

Records are evaluated in slices: one sixth of them per tick (`slices`), so each is checked five
times a second. At most 60 bodies are added or removed per tick (`maxChangesPerTick`), so a
teleport or a clock jump never causes one long tick. All parameters live in `LOD_PARAMS`
(`src/population/lod.ts`).

### Indoors

People in a hidden place (indoors, out of sight: see
[Population](population.md#out-of-sight)) follow their own rules, checked before the ones
above:

- Someone settled indoors has no body, whatever the distance, chunk or scene, unless the host
  says to keep them (`LodHost.keep`). Their body is removed when they're out of view, or in view
  but somewhere the player can't see into (`LodHost.canVanish`: behind a shut door, or out of
  the line of sight through the open one).
- Someone just leaving a hidden place (the first 4 s of their trip, `LodHost.emerging`) gets a
  body even in view: they're coming out of a door.
- Without a viewer, nobody indoors has a body and everyone else does.

## Abstract records

A record without a body is still scheduled ([Population](population.md)):

- It departs on time (same departure delay as with a body).
- It travels along a real navmesh route planned once at departure. Its arrival time is
  route length ÷ (walking speed × 0.55, `ABSTRACT_SPEED_FACTOR`), the factor standing in for
  crowding at doors and on stairs.
- Its position while travelling is interpolated along that route (`ScheduleSystem.positionOf`).
- On arrival it takes its seat or spot logically: reservations and occupancy work exactly as for
  bodies, so a body arriving later finds the seat taken.
- Its abstract position is what LOD tests against chunks and the view.

`ScheduleSystem.materialize` gives a record its body back in whatever it is doing: pinned and
seated in its seat, standing at its spot, somewhere in its place, or part-way along its trip
and still heading for its destination. `dematerialize` takes the body away and, for a record
mid-trip, plans the rest of the trip abstractly from where the body was.

## Without a viewer

When no camera is known (headless runs, tests, Node benchmarks), every record has a body,
except people indoors (see [Indoors](#indoors)). Runs
with a viewer are deterministic for the same viewer path.

## Snapshots and rendering

Snapshots contain only bodies, packed, each row carrying its record id. The renderer keeps all
per-person state (appearance, walk phase, heading, head turn) by record id and interpolates each
person against their own row in the previous snapshot, so people keep their look and motion
when rows come and go.

## Debugging

The engine panel's **Bodies** line shows how many records have bodies, how many bodies were
added and removed per second recently, and the player's chunk. **Bodies (B)** shows a marker
above every record, drawn through walls: green for a body at full update rate, yellow for a body
at a reduced rate (far away), red for no body.

## Measured

Reference scene with schedules, 930 records on three storeys plus grounds:

| Player | Bodies | Changes |
|---|---:|---|
| No viewer | 930 | |
| In the grounds, during a scheduled change-over | about 210 | each record switches at most once in 13 minutes; 100% still reach their seats |
| Walking from the grounds up to the top storey during the change | varies | about 400 additions and removals, none in view |

All of these are checked by tests (`tests/lod.test.ts`).
