# Crowd

The crowd backend moves bodies: it takes destinations, plans routes, and steers every NPC
every tick so people walk naturally, avoid each other, keep off walls and never overlap.
Behaviour code (schedules, ambient wandering, scenarios) talks to it through one interface,
so backends can be swapped and compared live.

CROWDLINE ships two backends:

| Backend | Max NPCs | Use |
|---|---:|---|
| **CROWDLINE crowd core** (`crowdline`, default) | 100,000 | Everything |
| **Detour crowd** (`detour`) | 5,000 | Reference and comparison |

At 5,000 NPCs the crowd core's tick costs about a twelfth of the Detour crowd's (see
[Performance](performance.md)).

## The crowd core

The crowd core keeps every NPC in flat typed arrays (structure of arrays) and does all per-tick
work in plain JavaScript over those arrays. Detour is used only to plan routes, once per
destination.

Each tick:

1. **Route planning.** Queued route requests are served nearest-first (NPCs near the viewer
   before distant ones) within a deterministic budget.
2. **Simulation LOD.** Every 15 ticks, each NPC's update rate is set from its distance to the
   viewer.
3. **Spatial grid.** NPCs are bucketed into 2 m cells with a counting sort.
4. **Steering pass** (reads positions and velocities, writes accelerations):
   - *Path following.* The NPC heads for its current route corner at its preferred speed,
     slowing down for the final corner.
   - *Anticipation.* For each of the nearest neighbours, the time to collision τ is computed
     from relative position and velocity. The avoidance force follows the power law of
     Karamouzas, Skinner and Guy (2014), fitted to measured pedestrian data: strength
     k·e^(−τ/t₀)·(2/τ + 1/t₀)/τ². NPCs react to *when* they will collide, not just how close
     others are, which produces smooth passing, lanes and realistic personal space.
   - *Passing side.* In head-on encounters, NPCs also step to a preferred side (right by
     default). Both people in a head-on pair choose complementary sides instead of mirroring
     each other, so counter-flows separate into lanes in corridors, doorways and on stairs.
   - *Contact.* Touching NPCs (closer than two radii) are pushed apart half each and stop
     closing in. Contact checks everyone in the 3 × 3 cells around, with no neighbour cap, so
     dense crowds don't interpenetrate.
   - *Walls.* Navmesh boundary edges within 0.35 m push the NPC away (personal space from
     walls).
5. **Integration pass:** velocity and position are updated; a hard wall limit stops anyone
   ending a tick outside the walkable area; the floor height is found under each NPC. The limit
   pushes back across walls just crossed (less than 0.5 m behind). Where more than one is
   crossed, the shallowest goes first and any lying behind one already used is skipped: at the
   corner of an obstacle that is the other face, and beside an obstacle thinner than 0.5 m (a
   lamp post) its far side, either of which would otherwise shove the NPC sideways every tick
   and pin it there.

### Route corners

Route corners from Detour lie exactly on the navmesh edge, which is already one body radius
from walls. Three rules keep NPCs from hugging or snagging on the obstacles they turn around:

- **Corner offset.** Each turning corner is moved 0.3 m away from the inside of its turn
  (limited to a third of the shorter adjacent leg, so stair landings keep their shape). NPCs
  round door jambs and furniture with clearance.
- **Corners must be passed.** A corner counts as reached once the NPC is within 0.9 m of it
  *and* no more than 0.25 m short of it along the leg leading to it. Taking a corner early, from
  the wrong side of a jamb, would aim the NPC at the next corner through the wall.
- **Stuck handling.** Every 1.5 s the NPC checks its progress towards the furthest corner of its
  route it has aimed at (measured afresh for each new one; stepping back to an earlier corner
  and on again isn't progress, or someone going back and forth between two corners would never
  count as stuck). After three checks with no progress it re-plans. If the re-plan doesn't help either, it
  *squeezes* for 3 s: the soft wall push drops to 15%, so it can slip along a wall or jamb past
  a blockage. While squeezing it may also slip round the end of a navmesh edge (within 0.15 m
  of a vertex), where the limits of two edges meeting at a convex corner can otherwise pin it;
  the floor check still keeps it on the navmesh. (The stuck check can't help someone whose
  corner is round a wall from where they've been pushed: see [Lost corners](#lost-corners).)
- **Unreachable destinations.** When the route stops short of the destination (behind a locked
  door, say), `destinationUnreachable(i)` is true and the NPC stops within `blockedRadius`
  (2.5 m) of the end of the route, or where it stalls within twice that, instead of re-planning
  a route that can't get any closer. See [World objects](world-objects.md#when-there-is-no-other-way).

### Corner gates: taking a turn several abreast

A route corner is a point, and in a crowd a point is a bottleneck: everyone heading round the
same turn aims for the same square metre, and a busy turn jams outward from it however much
floor there is around it. Measured in a 930-person scheduled change-over, the floor landings of
switchback stair cores (four streams cross there: up, down, and people coming off both flights)
locked up for a minute or more with 20 to 50 people standing still, almost all aiming for the
same corner at the end of the stairwell's rail, and the jam spilling into the pocket of floor
beside the stairwell. Seen from outside: a stairwell blocked by nobody in particular, just too
many people trying to get round one point.

People don't do that: they take a turn where they are across the way, wider on the outside and
tight on the inside. So a turning corner is a **gate** (the corridor idea in crowd simulation:
Karamouzas, Geraerts and Overmars's indicative routes; Geraerts's explicit corridor map):

- **The gate** runs from the corner (already `cornerOffset` clear of what it turns around)
  outward, away from the turn, across free floor: up to `gateMax` (1 m), and stopping
  `gateMargin` (0.2 m) short of the first wall, at a space the route doesn't use, or at anyone
  standing still across it (pinned, or with nowhere to go): a gate is only the floor a person
  can walk through. Nearly straight corners, the last corner and hairpins (a switchback's
  half-landing, which has its own rules) get none.
- **Aiming.** An NPC aims at the point on the gate level with where it is across the incoming
  leg: someone on the outside of a turn takes it wider, someone on the inside takes it tight,
  and people keep the lateral positions the crowd has given them instead of converging.
- **Passing.** Crossing the gate anywhere along it counts as passing the corner (as does the
  old rule, within `cornerRadius` and not short of it); up to 0.5 m past its outer end, but on
  the inside of the turn only half `cornerOffset` past the corner. (With more, someone still
  beside what they're turning round, such as a lamp post, counted as past it and aimed at the
  next corner through it, then stepped back, and round again for good.)
- **The tight line.** If anything solid is between the NPC and its point on the gate (a desk, a
  corner of the room), or anyone is standing on that line, it gets no gate this time and aims at
  the corner itself, as people do.
- **Upkeep.** The gate is worked out when a corner becomes current, and again every second while
  the NPC is within 5 m of it (people standing across it come and go), for NPCs updated at full
  rate.

**Why 1 m.** Wider gates spread a turn further, but where streams meet at a turn their lanes
cross. Two-way corridor flow (`bench/flow.bench.ts`) falls as the gate widens; one-way flow and
the fundamental diagram don't change at all:

| `gateMax` | Off | 1 m | 1.5 m | 2 m | 2.5 m |
|---|---:|---:|---:|---:|---:|
| Two-way specific flow, people/(m s) | 0.92 | **0.95** | 0.89 | 0.87 | 0.86 |

In the 930-person scheduled change-over below, 1 m and 2.5 m clear the stairs about equally well;
1 m leaves fewer people standing against door jambs in corridors.

Measured on the 930-person scheduled change-over. Stair lobbies: three runs, everyone on their way
somewhere standing still for 3 s or more in a stair lobby or on its flights. Census: eight
runs, people affected (an anomaly census: who is doing something odd, and for how long).

| | Corners as points | Gates (default) |
|---|---:|---:|
| Person-seconds standing still, three stair cores | 4,812 / 5,172 / 5,956 | 1,259 / 2,931 / 1,207 |
| Longest stretch with 8 or more still, the two side cores | 17–83 s | 0–14 s |
| ...the middle core (the busiest junction) | 99–127 s | 25–80 s |
| Still on stairs for 5 s or more | 288 | 125 |
| Stuck travelling (still 10 s or more, not on stairs) | 561 | 457 |
| Cornered (still 5 s with walls close on two sides) | 514 | 554 |
| Waiting in the way (doorway, stairs, stair lobby) | 102 | 128 |
| In the wrong room | 43 | 55 |

The stairs are where it was needed and where it works: the side cores no longer jam, and what
is left at the middle core is the corridor capacity of the busiest junction in the building.
The census also shows the cost. People who keep their lane through a turn reach door jambs more
often, and in a corridor jam some of them stand against one (cornered), or wait a little closer
to a door. Overall, person-seconds of odd behaviour are about the same (8,194 before, 8,151 now),
but moved off the stairs. Two variants were tried and dropped: cutting a gate back to where the
next corner can be seen from (worse on every count: stuck travelling 2,851 to 3,920
person-seconds), and stopping gates 0.6 m short of walls (worse too).

Tick cost: within run-to-run noise in the city (50k people, interleaved runs: 0 to 5% more).

### Lost corners

Pushed back round a door jamb or the end of a desk after passing a corner, an NPC can find the
corner it is aiming for on the other side of a wall. Steering then presses it into the wall, and
because it never gets any closer to the corner, the stuck check (above) keeps replanning a route
from the same spot. So, for NPCs held up (1.5 s at under half speed), checked every second,
however far off the corner is (along the first 5 m of the line to it: the wall in the way is
beside them). Someone pressing into a wall they want to go through (inside its comfort zone,
heading into it rather than along it) is checked as soon as they've been held up `wallLost`
(0.4 s), once until they come off it: swung wide past a doorway's far jamb on a sharp turn, they
used to press against it for 1.5 s, which is long enough for a door held for them to swing shut.

- **Out of sight** means the straight line to the corner leaves the floor through a navmesh edge
  it really crosses, to more than 5 cm beyond. A line that runs along a wall (a route leg beside
  a desk) only grazes it, and the line stops 0.3 m short of the corner, which sits on the very
  end of a jamb. Someone pressed right up against an edge (a door jamb) can't see through it if
  the line runs more than 5 cm behind it while still alongside it; one that only clips its end
  (heading straight on through the doorway), or starts at its very end (round it, not through
  it), can. Before, the edge they stood on didn't count, and someone wedged against a stair
  door's jamb, alone, aimed through it at the corridor beyond for good; counting every edge they
  stood on froze others in a room's doorway, their seat straight ahead.
- **Step back** to the previous corner if that is in sight and they aren't already standing on
  it. A corner stepped back to is aimed at directly (no gate), and passed only from within
  0.25 m of it or once the next corner is in sight: not across its gate or by the usual corner
  radius, which is how the way was lost.
- **Plan again** from where they stand if the previous corner can't be seen either, if they're
  on it already, or if the same corner is lost a second time (stepping back would only lose it
  again).

In a test where three people stand chatting in a corridor in front of a stairwell door with
nobody to move them on (`tests/reactions.test.ts`, eight runs), 95% of the 61 people swapping
rooms reach their seats in five minutes and 99% in ten, against 78% and 96% before (97% and
99.6% with [pushing through](#pushing-through) as well). Before,
people were wedged for good between the group and the door jamb, or alone against a desk end in
a seated room, aiming at their seat through it.

### Counter-flow: lanes, bracing and sidestepping

Two streams of people meeting in a corridor, a doorway or on a stair are where crowd models
usually break: they stall into a deadlock, or the bigger group shoves the smaller one backwards.
Real people form lanes and squeeze past. Three mechanisms make the crowd core do the same:

- **Lane keeping** (`laneOffset`, `laneGain`). Every NPC follows a line offset 0.6 m to its
  passing side of each route leg, all the time rather than only when someone is right in front
  of it. Opposing streams therefore use separate lanes before they meet. Not applied on the
  final 2 m of a route, where the exact spot matters, and never closer than a body width to the
  edge of the floor (see [The edge of the floor](#the-edge-of-the-floor)).
- **Bracing** (`brace`). Contact with people coming the other way may not carry an NPC
  backwards faster than 0.1 m/s against where it wants to go. It holds its ground and gives way
  sideways instead. Contact with people going the same way is not braced, so a crowd pushing in
  one direction still compresses and decompresses normally.
- **Sidestepping** (`contactSidestep`). Two people who touch while moving in opposite
  directions each slide to their passing side, at half their closing speed.

Measured with `bench/flow.bench.ts` (a 2 m wide, 16 m corridor between two rooms, 300 people)
against published values:

| | Specific flow, people per metre per second | Got through |
|---|---:|---:|
| One-way | 1.25 | 300 of 300 |
| Two-way, without the three mechanisms | 0.5 | 229 of 300 (gridlock) |
| **Two-way, with them (default)** | **0.95** | **300 of 300** |
| Published: corridor capacity | 1.2–1.4 (bottlenecks up to 1.9) | |
| Published: two-way loss | 10–20% below one-way | |

One-way flow is in the published range; two-way flow loses about 24%, a little more than
published (and more with wider corner gates, see above). (Before step space, below, one-way flow was 2.4: people packed in and kept walking at
full speed, which no real crowd does.)

On stairs the effect is larger, because a switchback stair forces opposing streams through the
same flights, landings and feet. `bench/stairs.bench.ts` loads the reference stairwell map (one
2 m switchback stair serving two upper storeys) with an ambient crowd that wants far more stair
trips than any 2 m stair can carry, and counts completed floor changes per minute:

| People on the map | Before | With counter-flow handling | Stuck on the stairs (before → now) |
|---:|---:|---:|---:|
| 1,000 | 6 / min | 58 / min | 25 → 2.5 |
| 2,000 | 11.5 / min | 83.5 / min | 25 → 2.2 |
| 3,000 | 18.5 / min | 153.5 / min | 31 → 5.5 |
| 5,000 | 25.5 / min | 388 / min | 7 → 6 |

Before, the stair seized as demand grew; now its throughput grows with demand. A queue still
forms (it should: the demand is several times the stair's capacity), but it discharges.

### The edge of the floor

Where two surfaces at different levels meet with no wall between them (the top or the foot of a
flight of stairs, a ramp), the navmesh sees one walkable area. People don't. Walking across a
landing to the flight going up, nobody steps onto the top of the flight going down beside it,
whichever side they keep to and however the crowd presses.

Each NPC on a level stretch of its route looks at the floor beside it, out to `edgeReach`
(1.5 m) either side, where it stands and a stride ahead, every 0.3 s. Where the floor stops
being level with the route and keeps rising or falling (a flight, not a ripple in the navmesh),
that line is an edge, and the NPC treats it like a wall:

- lane keeping stays a body width short of it;
- steering eases them off it within `edgeZone` (0.15 m), less than a wall's comfort zone,
  because a stair edge needs no shoulder room;
- nobody ends a tick closer than `edgeKeep` (0.2 m, centre to edge) to it, whatever pushes
  them, as with the hard wall limit. Someone already past it can only move back.

Only a surface the route doesn't use is an edge: the flights the route comes off and takes next
are the way on. Turning on a half-landing between flights, nothing is an edge.

The boundary of a room, doorway or staircase the route doesn't use is an edge in the same way
(see [Spaces](navigation.md#spaces)), with one difference: someone held up for `spaceStuck` (2 s)
may cross it, to get out of a pocket such as a door recess, and steps back out once they can;
it stops pushing them too (otherwise, beside the narrow mouth of an entrance, it can push them
away from the very opening they're making for, for ever).
Stair edges stay hard: nobody gets pushed down a flight.

Why it matters: on a storey where both flights of a switchback meet the floor side by side,
people heading for the far flight walk across the mouth of the near one. Keeping to their side,
stepping to the passing side for people coming the other way, and crowd pressure all pushed
them over its top step, so they walked a little way down the wrong flight before turning back,
and the stream going up merged with the stream coming up.

Measured:

- `tests/floor-edge.test.ts`: 24 people go up past the mouth of the flight going down while 24
  come up it. Without the edge, 4 or 5 step onto the flight going down first; with it, none,
  and all 24 get upstairs.
- A 930-person scheduled change-over over three storeys with three switchback cores, eight runs:
  without the edge, 150 people on their way up stepped onto a flight going down first; with it,
  5. Time spent standing still on the landings is unchanged (7,827 and 7,844 person-seconds),
  and nobody stands still there for more than 5 s.
- `bench/stairs.bench.ts` (90 s runs): 31 floor changes a minute with 1,000 people on the map
  without the edge, 45 with it; 50 and 58 with 2,000. People no longer drift into the mouth of
  the flight the other stream is using.

### Bumps, distraction and glances

- A contact with a closing speed above 0.3 m/s is a **bump**. Both people slow to 40% for
  0.8 s and, unless they're in a packed crowd, flinch (the animation leans back and throws the
  arms up) and turn their heads to each other for 1.6 s (see
  [Contact in a packed crowd](#contact-in-a-packed-crowd)).
- About 10% of NPCs walk **distracted**, with 30% of normal anticipation. They cause most bumps,
  as in real crowds.
- NPCs within 5 m of the viewer who are roughly facing them and can see them (a clear line of
  sight: nobody glances through a wall) **glance** at them (one in three doesn't, so it isn't
  uncanny). See [Perception](perception.md).

### Walking together

Friends walk together (`setGroup(i, g)`; the population layer does it from `NpcRecord.group`).
Each NPC watches the group mates walking within its sense range (4 m):

- **Pace.** Someone more than `groupGap` (0.3 m) ahead of the group's middle slows down, someone
  behind catches up, by `groupPace` per metre, up to `groupCatchUp` (1.2) times their own pace.
  A group walks at about the pace of its slower members, as real groups do.
- **Formation.** With room (fewer than 4 people within 1.2 m) they walk abreast, drawn back
  alongside a mate more than `groupSpread` (1.2 m) to one side. In a crowd only the pace rule
  acts, and they follow one another in file. This is the pattern Moussaïd et al. (2010) filmed:
  abreast when there's room, a V or a line as it fills up.

Measured (`tests/groups.test.ts`): a 1.0 m/s and a 1.6 m/s walker set off together across open
ground. As strangers the fast one arrives 11 s earlier; as friends they walk abreast about 0.8 m
apart and half a metre out of step at 1.2 m/s, and arrive 0.6 s apart.

### Slots: pinning, poses and facing

Seats and standing spots are handled by the population layer, which pins bodies through the
crowd interface:

- `pin(i, position, yaw, sit)`: the NPC stops steering, eases onto the exact spot (about
  0.25 s), turns to `yaw` and, if `sit`, sits down over 0.7 s. Seated NPCs are ignored by
  other NPCs' steering, so rows of seats don't push walkers around. NPCs pinned standing are
  fixed obstacles: others steer round them and can't push them off their spot.
- `unpin(i)`: stands up first (0.7 s) if seated, then moves on.
- `setPose(i, pose)`, `teleport(i, p)`: instant changes, for loading and clock jumps.

The snapshot carries each NPC's pose (0 standing to 1 seated) and facing; the renderer animates
both.

## Vehicles and crossings

With traffic (see [Traffic](traffic.md#people-and-vehicles)), the simulation tells the crowd every
tick where the carriageways are (`setRoads`), where the vehicles are (`setMovers`), and whether
each crossing with lights says walk (`setCrossings` once, `setWalk` each tick). The CROWDLINE core
then:

- keeps people out of vehicles' footprints (anyone one reaches is pushed out of it);
- holds someone about to step off the kerb (further out into the road, not along its edge) while
  a vehicle would reach them within `kerbGap` seconds (slower than `kerbCrawl`, only if it's
  right there);
- holds people at a crossing with lights while it says wait, including anyone heading onto it at
  a slant from beside it. Someone held at the kerb stays there however the crowd behind presses:
  pushed, they may end up in the gutter (up to one 0.5 m cell past the kerb's line) and move along
  it or back up, but no further out. Once it says walk, only a vehicle right there stops them;
- turns someone walking into the side of a standing or crawling vehicle along it, so they go
  round it: the way they're heading if it's more than 30° off straight at the side, else the way
  they're already moving along it, else towards the nearer end; and once chosen they keep to it
  until they're clear (otherwise a crowd pressed against a long side splits both ways and jams).

The Detour backend has none of these: its agents ignore vehicles.

## Simulation LOD

NPCs far from the viewer are updated less often. Contact handling stays complete at every
level, so nobody passes through anybody.

| Distance from the viewer | Steering | Integration | Anticipation |
|---|---|---|---|
| under 40 m | every tick | every tick | 16 nearest neighbours, 4 m |
| 40 to 100 m | every 2nd tick | every tick | 10 nearest |
| over 100 m | every 4th tick | every 4th tick, 4× step | 6 nearest, adjacent cells only |

Beyond 100 m an NPC is a few pixels tall; differences in its path are invisible.

## Route planning

Route requests are queued and served each tick within a budget measured in *estimated cost*
rather than milliseconds: each route costs 1 + (straight-line distance ÷ 50 m) units, and the
budget is 100 units per tick, growing with the backlog up to 240. About 100 units is 2.5 ms on
a desktop core. A wall-clock budget would make the number of routes planned per tick depend on
CPU speed, and seeded runs would diverge.

Requests from NPCs within 40 m of the viewer go in a separate queue that is always served
first, so nobody in view stands waiting for a route.

### Step space: dense crowds that keep moving

People need room to step: someone walking at speed v keeps about 0.36 + 1.06 v metres, centre
to centre, behind the person in front (Seyfried et al.'s single-file experiments). That's what
makes crowds slow down smoothly as they get denser, and keep shuffling forward in a jam instead
of freezing. Without it, the crowd core's people only avoided *collisions*: in a uniform crowd
all walking the same way there's nothing to collide with, so they walked nose to tail at nearly
full speed until they touched, then stopped dead.

- **Step space** (`headwayMin`, `headwayPerSpeed`, `headwayLane`). Each NPC finds the nearest
  person ahead in its path (within 0.25 m of the line of its desired direction) who wants to go
  the same way, or is standing still, and walks no faster than (gap − 0.36) / 0.9 m/s. The
  constants are calibrated so open crowds follow Weidmann's fundamental diagram, since in two
  dimensions people stagger instead of queueing nose to tail.
- **Creep** (`creep`). In a jam, people keep pressing forward at least 0.2 m/s: they edge into
  gaps. Polite people who only ever move into a full step's space never fill a gap, and a jam
  stays a jam.
- **Close following in counter-flow** (`oncomingRange`, `oncomingClose`). With people coming the
  other way within 3 m ahead, NPCs close right up behind whoever is in front. Keeping step space
  there leaves gaps that oncoming people slip into, which breaks the lanes up.
- **Gap seeking** (`overtake`, `overtakeCrowd`). Held up by someone slower, people drift sideways
  to pass, unless people are coming the other way or the crowd is dense (4 or more people within
  1.2 m), where nobody weaves.

`bench/fundamental.bench.ts` packs a 4 m wide corridor at a given density, everyone walking the
same way, and measures speed mid-column against Weidmann's curve:

| Density (people/m²) | Speed | Weidmann |
|---:|---:|---:|
| 0.5 | 1.22 m/s | 1.29 |
| 1 | 1.04 | 1.06 |
| 1.4 | 0.74 | 0.87 |
| 2 | 0.67 | 0.58 |
| 2.5 | 0.75 | 0.46 |
| 3 | 0.58 | 0.33 |
| 3.5 | 0.46 | 0.24 |
| 4 | 0.22 | 0.15 |

Loose and very dense crowds match. Between 2.5 and 3.5 people/m², one-way crowds are 0.2 to
0.3 m/s faster than Weidmann's curve: with no weaving in dense crowds, people line up in
staggered files that the step-space check (which only looks straight ahead) doesn't slow
enough. Counting people diagonally ahead fixed this curve but slowed loose crowds and made
corridors jam, so it isn't on.

### Contact in a packed crowd

A bump (contact at more than 0.3 m/s) costs a step: the person slows to 40% for 0.8 s, in a crowd
or not. That is a large part of why dense crowds are slow. Without it in packed crowds, the 2 m
corridor above carried 1.8 people/(m s) one-way and 2.0 two-way, more than one-way, which no real
crowd does.

Out of a packed crowd a bump is also visible: a flinch and a look round. In a packed crowd (4 or
more people within 1.2 m the tick before), being pressed against is expected, so nobody flinches:
flinching at every contact there looked like people flailing their arms.

### Finding a way through (off by default, but on round the player standing still)

`wayFov` turns on a second way of moving through a crowd, after Moussaïd, Helbing and Theraulaz
(2011): someone who is stuck (below half their pace for `wayAfter`, 1 s) looks across their field
of view, works out for each direction how far they could walk before running into someone (who
carries on as they are) or a wall or the edge of the floor, and heads in the direction that
leaves them nearest a point `wayHorizon` (4 m) along their route, provided they can still see
their way on from there. Free ahead, that's straight on; behind someone slow, round them; in a
jam, whichever gap leads on. In a packed crowd they only choose within `wayFovCrowd` of straight
ahead. They look again every `wayEvery` (0.1 s) and take `wayTurn` (0.3 s) to turn.

It's off because it didn't earn its place. Measured in the 930-person scheduled change-over (four
runs; eight for the landings):

| | Off | On (`wayFov: 1.3`) |
|---|---:|---:|
| Seated 3 / 4 / 5 min after the change | 690 / 880 / 924 | 706 / 868 / 923 |
| Everyone seated (mean) | 5.3 min | 5.3 min |
| Standing still on stair landings, person-seconds | 7,844 | 8,254 |
| Standing still in the middle of corridors, person-seconds | 3,289 | 3,224 |

Earlier versions, switched on whenever anyone was in the way rather than only when stuck, made
the landings 20 to 40% worse. On a landing, the gaps that lead on lead into the streams crossing
it: taking every gap packs the mouth of the flight tighter and the jam lasts longer, the "faster
is slower" effect of crowds at bottlenecks. It needs to tell a gap that leads on from one that
only blocks someone else before it's worth having on.

`wayFovStill` (1.3) turns it on for one person at a time when what holds them up is the player
standing still. The player can stand anywhere, and the route is worked out on the navmesh, which
doesn't know where: beside a pillar, the route's corner can be inside the player's body, and a
walker steering straight at it from behind them never gets out. Someone hurrying to a platform
stood 0.75 m from a player beside a pillar for 35 s, pushing, until this was on; with it they walk
round. It isn't on behind NPCs standing about: they only stand where standing is allowed, the
[reaction system](reactions.md) gets people past them, and on behind them too it left one person
in 926 stuck for good in a blocked stairwell. Without a player nothing changes, so the
measurements above stand.

### Squeezing past

`squeezePast(i, seconds, side)` turns an NPC's shoulders for a while, to slip past someone
standing in its way (the [reaction system](reactions.md) uses it): to everyone it touches, its
body is `narrowRadius` (0.17 m) instead of 0.25 m, and the soft wall push drops to
`squeezeWall`. Its body is drawn turned 63° from its direction of travel, towards `side`. A
0.45 m gap beside someone standing in a doorway lets a squeezing person through and nobody
else. `isSqueezing(i)` says whether it's on.

### Pushing through

In a crush that has stopped moving, people don't wait politely for a gap that never comes: they
turn a shoulder, say "excuse me" and push in, and whoever is right behind them follows in their
wake. Without that, the crowd core's people waited for ever. Measured in a 930-person scheduled
change-over, the worst knots were people who had just come off a staircase trying to get out of the
stair lobby into a corridor full of people walking past: every one of them waited for a gap in a
stream that never had one, the lobby filled up behind them, and the stairs stopped feeding it.

- **Who pushes.** Someone held up (under half their pace) for `pushAfter` (4 s, scaled by how
  assertive they are: 2 s for the boldest, 6 s for the most patient; see `setAssertive`), in a
  packed spot (`pushCrowd`, 3 or more people within arm's reach), with nobody going their way
  within `pushFront` (1 m) ahead: the head of a jam, or someone facing a stream crossing or
  coming the other way. Only the head pushes, not the whole queue, which is what kept the
  "take any gap" idea of *Finding a way through* (above) from working: everyone pressing at once
  packs a bottleneck tighter.
- **In their wake.** Whoever is right behind someone pushing through (within 1.2 m), going the
  same way, and moving, pushes too after half a second held up: a line of people follows one
  who is getting through, as people do.
- **Wedged.** Held up for three times their `pushAfter` (12 s at middling assertiveness), they
  push even with only a couple of people round them (wedged between two people standing in a
  doorway, say).
- **What pushing is.** For `pushSeconds` (3 s, again if still held up): shoulders turned (the
  narrow body of *Squeezing past*, below), and giving way at `pushYield` (35%) of normal to
  people *on the move* who are crossing or coming the other way, so they press into a stream
  and the stream makes room. Not to people standing still: those are squeezed past, not
  walked into.
- **Assertiveness** (`setAssertive(i, a)`, 0..1, default 0.5): the simulation sets it from each
  person's personality, `0.5 · boldness + 0.3 · (1 − patience) + 0.2 · (1 − politeness)`, so the
  bold and impatient push first. About one in four who start pushing say so ("Excuse me!",
  "Coming through.", "Move up a bit!"), each at most every 20 s and no more than one every 2 s
  in all; `takePushStarts()` lists who started.

Measured on the 930-person scheduled change-over (people affected over eight runs; frozen = on their
way, packed in, and not moving for 5 s or more, four runs):

| | Without | Pushing through |
|---|---:|---:|
| Frozen, person-seconds | 6,583 | 3,287 |
| ...of them face to face with someone going the other way | 190 | 93 |
| Stuck travelling (still 10 s or more, not on stairs) | 457 | 310 |
| Cornered | 554 | 353 |
| Still on stairs | 125 | 69 |
| Waiting in the way | 128 | 70 |
| In the wrong room | 55 | 44 |
| All odd behaviour, person-seconds | 8,151 | 5,584 |

Every kind of odd behaviour is down, by a third overall. The large knots shrink less (the
biggest from 18 people to 13): the stair lobby at the busiest junction is a capacity problem
too. Corridor flow, counter-flow and the fundamental diagram are unchanged (one-way 1.26, two-way
0.96 people/(m s)); tick cost is unchanged within run-to-run noise. In the reaction system's
test of three people standing in front of a stairwell door, 97% of the 61 people get past them
within five minutes (95% before).

Two first versions were wrong in instructive ways: pushing only when packed left someone
wedged between two people standing in a doorway for ten minutes (hence *Wedged*), and giving
way less to *everyone* made pushers walk into people standing still instead of slipping
between them.

Two more things the reaction system reads: `frontOfAgent(i)` is the person nearest ahead in an
NPC's way when it last steered (an agent index, -1 for nobody within 4 m, -2 for the player),
with `frontDistance(i)`: someone in its step-space lane first, failing that someone standing
still within a metre whose body is across its way; and `heldTime(i)` is how long an NPC with somewhere to go has been
walking at under half its speed. `standStill(i)` makes a pinned NPC count as standing still to
everyone behind it, from either side (people held in the way use it), rather than as heading
where it last walked.

### The player

The player is a person to the crowd: NPCs anticipate them (with the player's velocity), steer
round them, keep step space behind them, and can't push them. Contact is the NPC's to resolve
in full. Someone who walks into the player looks round at them. Stand in a doorway or on a
stair and people squeeze past you or wait.

## Parameters

All tunables live in `CROWD_PARAMS` (`src/crowd/crowdline.ts`). Distances in metres, times in
seconds.

| Parameter | Default | Meaning |
|---|---:|---|
| `radius` | 0.25 | Body radius |
| `relaxTime` | 0.45 | Time to reach the desired velocity |
| `ttcK`, `ttcT0` | 1.5, 3 | Power-law avoidance strength and interaction horizon |
| `ttcMax` | 5 | Predicted collisions further ahead than this are ignored |
| `senseRadius` | 4 | Anticipation range |
| `maxNeighbours` | 16 | Neighbours considered for anticipation (near NPCs) |
| `passSide` | 1 | Passing side in head-on encounters: 1 right, −1 left, 0 none |
| `passBias` | 2 | Sideways step for the passing side, as a share of the avoidance force |
| `laneOffset`, `laneGain` | 0.6, 1.2 | Lane keeping: distance to the passing side of each route leg, and how strongly to hold it |
| `edgeKeep`, `edgeZone`, `edgeReach` | 0.2, 0.15, 1.5 | The edge of the floor: closest a centre gets to it, the zone where steering eases them off it, and how far either side of the route they look (0 turns it off) |
| `spaceEdges`, `spaceHard`, `spaceStuck` | 1, 1, 2 | Spaces the route doesn't use are edges (0: only the self-check walks people out); hard limits (0: soft); except for someone held up this long (s) |
| `brace` | 0.1 | Most an NPC can be carried backwards by people coming the other way, m/s (0 off) |
| `contactSidestep` | 0.5 | Sideways slide on head-on contact, as a share of closing speed |
| `maxAccel` | 8 | Steering acceleration cap, m/s² |
| `overspeed` | 1.6 | Speed may exceed the preferred speed by this factor when pushed |
| `wallZone`, `wallK` | 0.35, 6 | Wall comfort distance and push strength |
| `cornerRadius` | 0.9 | Corner reached within this distance... |
| `cornerShort` | 0.25 | ...and at most this far short of it along its leg |
| `cornerOffset` | 0.3 | Turning corners moved this far from the obstacle |
| `wallLost` | 0.4 | Pressing into a wall they want to go through, held up this long (s): look for the way (see Lost corners) |
| `gateMax`, `gateMargin` | 1, 0.2 | Corner gates: furthest out from the corner, and how far short of a wall (see Corner gates); `gateMax` 0 turns them off |
| `arriveRadius`, `slowdownRadius` | 0.4, 1.2 | Arrival tolerance; slow down within this of the destination |
| `headwayMin`, `headwayPerSpeed`, `headwayLane` | 0.36, 0.9, 0.25 | Step space behind the person ahead in your path |
| `creep` | 0.2 | Least forward speed in a jam |
| `oncomingRange`, `oncomingClose` | 3, 1 | Counter-flow this close ahead: follow closely |
| `overtake`, `overtakeCrowd` | 3, 4 | Sideways drift to pass someone slower; off with this many people within 1.2 m |
| `groupGap`, `groupPace`, `groupCatchUp`, `groupSpread` | 0.3, 1, 1.2, 1.2 | Walking together: out of step with the group before keeping pace, how hard, fastest catch-up, side spread before drawing alongside |
| `wayFov`, `wayFovCrowd` | 0, 0.4 | Finding a way through: half-angle chosen from (rad; 0 off), and in a packed crowd |
| `wayFovStill` | 1.3 | The same, on even with `wayFov` 0, for someone held up behind the player standing still (0 off) |
| `wayHorizon`, `wayAfter` | 4, 1 | How far ahead they look; how long held below half pace before looking |
| `wayEvery`, `wayTurn` | 0.1, 0.3 | How often they look again; how long they take to turn |
| `playerRadius` | 0.3 | The player's body, as NPCs avoid it |
| `blockedRadius` | 2.5 | Stop this close to the end of a route that can't reach its destination |
| `floorStep` | 0.7 | Largest height change per tick before the floor is searched again |
| `pathUnits`, `pathUnitsMax` | 100, 240 | Route planning budget per tick (cost units) |
| `maxPathsPerTick` | 256 | Hard cap on routes per tick |
| `bumpSpeed` | 0.3 | Closing speed (m/s) that counts as a bump |
| `bumpHesitate`, `bumpLook` | 0.8, 1.6 | Hesitation and head-turn duration after a bump |
| `distractedShare`, `distractedAttention` | 0.1, 0.3 | Share of distracted walkers and their anticipation |
| `glanceRadius` | 5 | Range at which NPCs glance at the viewer |
| `stuckCheckSeconds` | 1.5 | Progress check interval |
| `squeezeSeconds`, `squeezeWall` | 3, 0.15 | Squeeze duration and wall push while squeezing |
| `narrowRadius` | 0.17 | Body radius while squeezing past on purpose (shoulders turned) |
| `pushAfter`, `pushSeconds` | 4, 3 | Pushing through a jam: held up this long first (at assertiveness 0.5; × 1.5 − assertiveness), and each push lasts this long; `pushAfter` 0 turns it off |
| `pushYield`, `pushCrowd`, `pushFront` | 0.35, 3, 1 | Pushing: giving way to people on the move at this share of normal; packed means this many within 1.2 m; the head of a jam has nobody going its way this close ahead |
| `kerbGap`, `kerbCrawl` | 4, 2 | Vehicles: nobody steps off the kerb in front of one that would reach them within this many seconds; slower than this (m/s), one counts only if right there (see Vehicles and crossings) |
| `cellSize` | 2 | Neighbour grid cell size |

The benchmark accepts overrides for quick experiments:

```bash
PARAMS=passBias=1,cornerOffset=0.2 KINDS=crowdline MAP=city COUNTS=30000 npm run bench -- bench/crowd.bench.ts
```

## The backend interface

```ts
interface CrowdBackend {
  readonly kind: 'crowdline' | 'detour';
  readonly count: number;
  readonly maxCount: number;
  add(p: Vec3, speed: number): void;
  removeLast(k: number): void;
  reserve?(n: number): void;
  setGoal(i: number, goal: Vec3): void;
  stop(i: number): void;               // drop the destination and come to rest
  isIdle(i: number): boolean;          // arrived, or the route failed
  position(i: number, out: Float64Array): void;
  pin(i: number, p: Vec3, yaw: number, sit: boolean): void;
  unpin(i: number): void;
  isPinned(i: number): boolean;
  teleport(i: number, p: Vec3): void;
  setPose(i: number, pose: number): void;
  step(dt: number, tick: number, viewer: Vec3 | null): CrowdStats; // paths, queued, steered, bumps
  write(out: Float32Array): void;      // snapshot rows (see Architecture)
  dispose(): void;
}
```

Switching backends at runtime (`crowd` message) rebuilds the crowd at the same positions;
destinations are re-issued (scheduled NPCs are re-settled from their schedules).

## Quality checks

The test suite and `bench/quality.bench.ts` check crowd behaviour, not just speed:

| Check (5,000 NPCs, 30 s, open plaza) | Result |
|---|---:|
| NPCs off the navmesh | 0 |
| Pairs overlapping by more than 10 cm | 17 (0.3% of NPCs) |
| NPCs walking at any moment | 82% |
| Mean walking speed | 0.97 m/s |
| NPCs that travelled more than 5 m | 99% |
| Routes planned per second | 228 |

Free walking speed in sparse conditions averages 1.34 m/s, matching pedestrian studies; it
falls with density as it does in real crowds.
