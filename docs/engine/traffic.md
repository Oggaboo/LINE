# Traffic

Cars, vans, taxis and buses on the streets of a map ([Streets](streets.md)): drivers who follow
the car in front, move off a moment after it does, slow for turns, stop at red, give way at
junctions by accepting gaps, change lane, let people cross, stop for anyone in the road, honk, and
stop at bus stops or double-park to deliver. People on foot see the cars too: they wait at the
kerb for a gap, press the button and wait for the green figure at crossings with lights (and some
give up and go on red), cross at zebras where drivers stop for them, and walk round a car standing
in their way. `src/traffic/`. What it sounds like is [Sound](sound.md).

| Module | Does |
|---|---|
| `lanes.ts` | The lane graph: lanes, connectors across junctions, conflicts and who gives way, sources and sinks, signal plans, crossings with lights |
| `idm.ts` | How drivers follow: the Intelligent Driver Model, each driver with their own parameters |
| `signals.ts` | Signal plans: phases, amber, all-red, offsets, pedestrian stages, when people may walk and what the heads show (`figureAt`); `SignalBank`, stages on demand |
| `traffic.ts` | `TrafficSystem`: vehicles on the graph, junction rules, lane changes, people in the road, horns, stops and deliveries, flows in and out, snapshots |
| `pedestrians.ts` | `CrossingBehaviour`: who presses the button, who goes on red and when, and how one going sets others off |
| `street.ts` | `StreetLights`: the lights and the people at them, stepped together each tick; their state for the renderer |
| `src/render/vehicles.ts` | Instanced vehicles and buses with brake lights, indicators and hazards, and vehicle LOD |
| `src/render/signals.ts` | Signal heads, countdowns and push-button boxes, following the simulation's lights |

## The lane graph

`new LaneGraph(map)` builds it from the map's roads, junctions, crossings and signal plans. A
**link** is either a **lane** (a drive or bus lane of a road, a straight line down its middle) or a
**connector** (a curve across a junction from the end of one lane to the start of another:
straight on, left or right; no U-turns).

- **Which lanes turn:** straight on lane for lane, counted from the right; left turns from the
  leftmost lane into the leftmost; right turns from the rightmost into the rightmost. Lanes only
  connect to lanes of the same use (a bus lane to a bus lane).
- **Turn speed:** a connector's limit is the lower of the two roads' limits and √(2.2 × radius),
  about 2.2 m/s² sideways.
- **Conflicts:** connectors whose paths cross or merge into the same lane have a conflict, with
  where on each they meet and who gives way:
  - without signals, the major road has priority: the junction's `priority` axis, or else the
    axis with the higher limit, then the wider road, then x;
  - between approaches of equal rank (and always under signals, where the lights separate the
    rest), a left turn gives way to traffic straight on or turning right; of two merging into the
    same lane, the one turning gives way to the one going straight;
  - otherwise neither has priority: first come, first served.
- **Stop lines** are short of any crossing at the end of a lane, and crossings along a lane are
  kept clear (nobody stops on them in a queue).
- A lane that starts at no junction is a **source** (vehicles come into the map there); one that
  ends at no junction is a **sink** (they leave). Put both out of sight: round a corner, under a
  building.

`LaneGraph.paths(defs)` builds a graph from bare paths instead (a ring road, a test track), and
`graph.route(from, to)` finds the quickest route between two links.

## Drivers

Each driver follows the vehicle in front by the Intelligent Driver Model (Treiber, Hennecke and
Helbing 2000) with their own parameters, drawn when the vehicle comes in:

| Parameter | Mean | Spread (SD) | Meaning |
|---|---|---|---|
| `v0f` | 1.0 | 0.07 | Desired speed as a share of the limit |
| `T` | 1.0 s | 0.18 | Time headway kept |
| `s0` | 2.0 m | 0.3 | Gap kept standing still |
| `a` | 1.6 m/s² | 0.25 | Acceleration |
| `b` | 1.8 m/s² | 0.3 | Comfortable braking |
| `startDelay` | 0.4 s | 0.15 | Before moving off once the car in front goes, or the light turns green |
| `gap` | 4.6 s | 0.8 | Smallest gap in priority traffic they'll pull into |
| `politeness` | 0.25 | 0.15 | How much others' braking counts against changing lane (MOBIL) |

They start from Treiber and Kesting's values for town traffic (*Traffic Flow Dynamics*, 2013,
table 11.2), with the acceleration, start-up delay and a reaction lag (`TRAFFIC.lag`, 0.35 s)
set so that a queue at a green light and a ring road both come out as measured (below). A slowly
wandering acceleration (`TRAFFIC.noise`, SD 0.2 m/s² over 2 s) keeps drivers from moving like
clockwork, and is what sets off stop-and-go waves on a busy ring.

## Junctions

Before driving into a junction, a driver checks, in order:

1. **The lights.** Red: stop. Amber: stop if it can be done without braking harder than is
   comfortable; otherwise go (the dilemma zone).
2. **Room on the far side** for the whole car and `TRAFFIC.clearRoom` (1.5 m) more, counting
   vehicles already headed there, so nobody blocks a junction or a crossing.
3. **Nobody crossing their path** already in the junction.
4. **Gaps.** Where they give way: the first vehicle coming on each conflicting path must be at
   least their `gap` away in time (85% of it when merging), and at least long enough to get
   clear, plus a second. Where they have priority but someone who should give way has already
   pulled out: let them go. Where neither has priority: whoever gets there first; on a tie, the
   one who came into the map first.

A queue waiting at a line counts as coming only from its head, from standing, after their
start-up delay, and not at a red light; and not at all if the driver asking has waited longer.
So two drivers waiting for each other never wait for ever.

**Turning across oncoming traffic under signals.** A driver waiting at the line on green to turn
across a stream of oncoming traffic is, in effect, in the junction already (in many places they
pull forward into it). They go once the oncoming traffic stops: through the amber and all-red,
and up to `TRAFFIC.boxClear` (5 s) into the next green if its traffic hasn't set off first. While
clearing, they watch only for drivers already committed to going (those who ran the amber, or
have moved off on the new green); once they've set off themselves, everyone waits for them. So a
left turn gets through as the lights change even against a stream that never leaves a gap, as it
does on real streets.

**Side roads and queues.** When the main road is queued back through a junction, its drivers
wait at the line for room, and each time room opens, whoever at the line has waited longer goes,
so a side road isn't starved: drivers take turns, as they do when they let each other in.

**Letting someone in.** A driver with priority who is crawling in slow traffic (between 0.3 m/s and
`TRAFFIC.letInSpeed`, 6 m/s) lets in a driver who has waited at the line on a side road for
`TRAFFIC.letIn` (15 s) or more. Not when standing (two standing drivers would each wait for the
other), and not at speed. Without it, a side road onto a busy main road that never quite stops
could wait for ever.

## Signals

A plan is a list of phases, each giving green to some approaches (`'+x'`, `'-x'`, `'+z'`, `'-z'`:
the direction traffic is heading), each followed by amber (3 s) and all-red (2 s). Where a signal
stands in its cycle depends only on the clock, so the simulation and the renderer agree without
sending anything, and a jump in time needs no settling.

```ts
junction(b, {
  id: 'j-main-market', rect: [...], roads: [],
  plan: {
    phases: [
      { go: ['+x', '-x'], green: 42 },
      { go: ['+z', '-z'], green: 26 },
      { go: [], green: 16, walk: true }, // a pedestrian stage: every crossing at once
    ],
    offset: 12, // s: for a green wave, offset each junction by the travel time from the last
  },
});
```

A signalised junction without a plan gets the default: a 75 s cycle, 62% of the green to the
major axis. A **pedestrian stage** (`walk: true`, usually with no traffic going) stops all traffic
while people cross every arm at once; a plan with one lets people cross only then. Without one,
people cross a road while the traffic alongside them has green.

**When people may start to walk** (`walkAt`): in the walk stage, or the green alongside them, but
not in its last `walkClearance(plan, length)` seconds: enough, with the amber and all-red after
it, to get across a crossing of that length at 1.2 m/s (slower than most walk; MUTCD uses
1.07 m/s), and never less than 3 s.

A crossing of kind `signal` follows the nearest signalised junction within 25 m
(`crossingLights(map)`, shared by the simulation and the renderer), unless it has lights of its
own (`CrossingDef.plan`; `crossingPlan(axis)` gives the usual mid-block one: the road's traffic on
green for at least `minGreen` (20 s), then, once someone has pressed, a stage of `walk` (12 s) for
people).

**What the heads show** (`figureAt`): the green figure while people may start, then the red figure
flashing with a countdown (the seconds to the end of the amber) while the crossing clears, then
the red figure.

**Stages on demand.** A phase with `demand: true` (a pedestrian stage, usually) runs only once
someone has pressed a button at one of its crossings (`SignalBank.call`, `StreetLights.press`). Until
then the plan either **rests** (when the phases either side of it are the same, as on a mid-block
crossing: the traffic stays on green) or **skips** it (the stage goes by in no time, and the next
phase starts at once). The bank does this by moving the plan's `offset`, so `lightAt`, `walkAt`
and `figureAt` still take only the time: drivers, the crowd and the renderer all read the same
plan objects, and the simulation sends the offsets with its snapshots (`StreetLights.write`,
`readLights`) for the renderer in the main thread. A press lights the crossing's "wait" lamp
until the green figure. Plans without a demand phase stay fixed-time, as before.

## Lane changes

By MOBIL (Kesting, Treiber and Helbing 2007): a driver changes lane when the acceleration they'd
gain, less `politeness` times the braking it costs the new follower, is over
`TRAFFIC.mobilThreshold` (0.25 m/s²), and the new follower needn't brake harder than
`TRAFFIC.mobilSafe` (3 m/s²).

- **Mandatory** changes, into the lane the next turn leaves from, grow more urgent over the last
  120 m.
- **Discretionary** changes (to get past someone slow) only where the route can carry on from the
  new lane, not in the last 30 m, and not if the new lane means going the long way round: the
  route re-planned from it may take at most `TRAFFIC.detourSlack` (3 s) longer at free flow.
- A change is drawn as a slide across over `TRAFFIC.laneChange` (3 s), indicating while it does.

## People and vehicles

**Drivers** look for people in their path, up to `TRAFFIC.lookPeople` (12 m) beyond their stopping
distance, and stop `TRAFFIC.peopleMargin` (2.5 m) short of anyone on the carriageway or stepping
into it. People beside or behind the car's front don't stop it (someone walking round it). They
also look ahead in time: anyone whose path, as they walk now, comes within the car's half-width of
its path in the next `TRAFFIC.foresee` (8 s) counts, so a driver slows for someone crossing in a far
lane who will be in theirs. Anyone within that width counts whatever their height: a navmesh
smooths over the kerb, so someone in the gutter can read a few centimetres above the road.

They keep 0.45 m beyond their half width from anyone in their path, but give someone walking out
of it only `TRAFFIC.leavingMargin` (0.4 m, measured to the path itself), so they move off behind
people, not when the whole path is clear. Two cases shorten the look ahead in time to
`TRAFFIC.edgeForwardLook` (1.5 s): a driver who has stood `TRAFFIC.edgeForwardAfter` (5 s) for
people stepping out one after another, who edges forward into the next gap (and people at the
kerb then wait for a car that's moving); and a driver still in a junction with lights after its
green, clearing it rather than stopping in it as people step off for the next stage. Without
these a stream of people at a crossing near a busy junction held cars for minutes.

- **At a zebra** drivers stop for people in it, and give way to people waiting at its kerb if
  they can stop comfortably and their `courtesy` (a draw per driver, 0..1) is under
  `TRAFFIC.zebraYield` (0.75, an estimate: NCHRP 562 found 61 to 91% of US drivers yielding at
  well-marked crossings without lights at 25 mph and 17 to 20% at 35 mph; no figure for UK
  zebras was found).
- **Walker flags.** The `Walkers` callback may pass flags per person: `WALKER_WAITING` (waiting at
  the kerb) and `WALKER_AGAINST` (in the road against the lights). A driver who brakes harder than
  `TRAFFIC.hornBrake` (1.5 m/s²) for someone against the lights may honk (a share
  `TRAFFIC.hornAtPerson`, 0.25).
- **Backstop.** If, whatever the reason, a vehicle would otherwise reach someone, it stops dead.
  `stats().emergencies` counts each time; in every test and the district it's 0, and a test that
  sees one has found a bug in the looking above. No vehicle ever drives into a person.

**People on foot** (crowd backends with these, see [Crowd](crowd.md)) are told every tick where the
vehicles are and whether each crossing with lights says walk:

| Call | |
|---|---|
| `setRoads(rects)` | Carriageways and junctions (x0, z0, x1, z1, surface y each): where people look out for vehicles |
| `setMovers(data, count)` | Vehicles, `MOVER_STRIDE` (9) floats each: position, heading, half length and width, velocity |
| `setCrossings(rects)` | Crossings with lights (x0, z0, x1, z1 each) |
| `setWalk(walk)` | Whether each of those says walk now |
| `setZebras(rects)` | Zebra crossings (x0, z0, x1, z1 each): people there have priority |
| `kerbHold(i)` | The crossing with lights person i is held at by a red figure, or -1 |
| `setCrossOnRed(i, gap)` | Person i has decided to go on red: the red figure becomes, to them, a road without lights, and they wait for a gap of `gap` s (0: back to waiting for the green figure) |
| `crossingOnRed(i)`, `takeRedSteps()` | Who has stepped off against the lights, onto which crossing, with what gap |
| `walkerFlags(i)` | `WALKER_WAITING`, `WALKER_AGAINST`, for drivers |

- **At the kerb:** nobody steps off in front of a vehicle that would reach their line within
  `kerbGap` (4 s), plus the time to walk to its lane's path at `gapWalk` (1.3 m/s); vehicles
  crawling slower than `kerbCrawl` (2 m/s) don't count unless right there.
- **At a zebra, or on the green figure:** people have priority, and wait only for a vehicle that
  couldn't stop for them (braking at `yieldBrake`, 3 m/s², after `yieldReact`, 0.7 s).
- **At a crossing with lights:** people wait while it says wait (unless they decide to go on red:
  below). Someone held at the kerb stays
  there even when the crowd behind presses on them (at most in the gutter, never further out),
  and nobody steps from the pavement onto a crossing that says wait. People waiting are held on
  the pavement, not pushed into the gutter, where cars would pass within a hand's width. Once it says walk, only a
  vehicle right there stops them.
- **Round a car:** someone walking into the side of a vehicle standing (or crawling) in their way
  turns along it and goes round: towards the nearer end unless they're heading in at a slant, and
  once they've chosen a way they keep to it (see [Crowd](crowd.md#vehicles-and-crossings)).
- **Never inside one:** anyone a vehicle's footprint reaches is pushed out of it.

## Crossing against the lights

`CrossingBehaviour` (`pedestrians.ts`), stepped by `StreetLights` before the crowd, decides for
each person held at a red figure. Every draw is the person's own (a hash of who they are and how
many draws they've had), so one person's choice never changes anyone else's luck.

| | Value | Source |
|---|---|---|
| Go as soon as there's a gap (`eager`, divided by `compliance`) | 10% | Guo et al. 2011: about 10% "high-risk" crossers (the share known; reading them as people who go at once is ours) |
| The rest: hazard of going rises with the wait, Weibull shape `shape`, scale `scale` x `compliance` | 2, 60 s (median about 50 s), 1 | The Weibull form fitted to waiting times (Yang et al. 2015); a median of about 50 s from Guo et al. 2011's abstract; shape and scale estimates |
| Someone stepping off within `followRadius` m: the others' hazard x `follow` for `followFor` s | 3 m, x2, 3 s | Faria et al. 2010: x1.5 to x2.5 (known range; the value an estimate) |
| Each other person waiting nearby divides the hazard by 1 + `othersWaiting` | 0.15 | Estimate, after Pelé et al. 2017 |
| The gap they accept: N(`gap`), clamped 2.5 to 8 s, plus the time to walk to each lane's path at `gapWalk` (1.3 m/s) | 4 s, SD 0.8 | Estimate for one lane; NCHRP 562 observed a median of 6.6 s (85th percentile 8.4 s) per approach at US crossings without lights (known), and gaps taken lane by lane |
| Press the button: alone, with others, lamp lit; after `pressDelay` | 0.8, 0.25, 0.05; 1.5 s | Alone: unverified (a figure of over 80% quoted second-hand); the rest estimates |

Once someone has decided, the crowd treats the red figure as a road without lights for them: they
still wait for their gap, and walk across. `compliance` is the scenario's dial for a place: Pelé et
al. 2017 found 76% of people arriving on red crossed in one city and 6% in another.

**Deciding is not stepping off.** Someone who has decided still waits at the kerb for a gap, and
if the green figure comes first they cross on green: the decision is overtaken and never shows as
going on red. So the hazard of deciding (the model above) and the hazard of stepping off on red
(what anyone timing people at the kerb sees) are different curves, and the second is flatter:
the longer someone has waited, the nearer the green, and the likelier it overtakes them.
`stats.visits` keeps every visit at a red figure: when they arrived, the wait at a decision (and
whether it was the eager kind), and how it ended: `red` (stepped off), `green` (released by the
green figure, with or without a decision), `left` (walked off) or `open` (still waiting;
`finish()` ends those at the run's end). That is the risk set survival analysis needs, kept per
visit (a crowd slot reused by someone else starts a new one). `stats.overtaken` holds the wait at
each decision the green overtook.

## Horns, buses and deliveries

**Horns** (`stats().horns`, and `TrafficSystem.horns` for the tick just stepped, with where and
why). A driver whose car in front is standing still with nothing stopping it (a stall on green, a
double-parked van; not a bus at its stop, a red light, a queue or a person in the road) gets
frustrated: a share `hornNever` (0.3) never honk; the rest honk after a lognormal wait, median
`hornWait` (5 s) times a trait of theirs, spread `hornSpread` (0.6), and again after another
(median `hornRepeat`, 10 s). All estimates, tuned so that two honks within 15 s behind a car
stalled on green fall within Doob and Gross 1968's 19 to 47% (below). A honk lights `LIGHT_HORN` in
the vehicle's snapshot for `hornLength` (0.5 s). A simulation turns each into a stimulus (`horn`,
tagged `horn` and `traffic`) that people react to: see the `horn` behaviour pack.

**Slow to notice the green.** A share of drivers (`TrafficFlow.distracted`, or
`TrafficSystem.distracted`; 0 by default) at the head of a red light move off 3 to 12 s late
(`TRAFFIC.distractedDelay`). `stall(i, s)` makes one vehicle late (for tests).

**Buses** (`kind: 'bus'`, 12 m) stop at the map's stops (`MapDef.stops`, `StopDef`: a road, where
along it, and the direction) that are on their route, for a dwell drawn per stop, indicating, not
on hazards. A stop is on the kerbside lane, a bus lane if there is one. Bus lanes join the general
lanes at junctions for buses only; cars never use them.

**Deliveries** (`TrafficFlow.deliveries`: a share of its vans, and their dwell). A van stops in the
kerbside lane somewhere along its route where another lane goes its way, with its hazards on
(`LIGHT_HAZARD`), and the traffic behind changes lane round it (and some honk).

## Flows, records and stats

```ts
const graph = new LaneGraph(map);
const traffic = new TrafficSystem(graph, rng);
traffic.setFlows([
  // 350 an hour coming in at a source, 60% to one sink and 40% to another; 8% vans.
  { source: graph.linkById('lane:in-west:1')!.index, perHour: 350, to: [{ sink: a, weight: 0.6 }, { sink: b, weight: 0.4 }], vans: 0.08 },
], clock.time);
traffic.step(dt, clock.time, walkers);
```

`perHour` may be a function of the time of day. A flow may also give `kind` (every vehicle of it a
bus, say), `stops` and `dwell`, `deliveries`, `distracted` (above), and `timetabled` (arrivals at a
steady headway, give or take 15%, instead of at random: buses). Each vehicle has a **record** (`traffic.records`):
its kind and paint, its driver, where it came in and is going, and when it came in. Vehicles that
can't come in for lack of room wait at the source (the **backlog**). `traffic.stats()` gives the
number in the map, in and out so far, the backlog, the longest anyone has stood still (not counting
buses at stops and vans delivering), how many are standing, the mean speed, the horns by cause,
and the emergency stops.

`traffic.warm(t, seconds)` empties the roads and runs them for `seconds` up to time `t`, so they're
as they'd be by then: the simulation does this on loading and after every jump in time (180 s).

**In a scenario:** give `ScenarioInstance.traffic(graph)` returning the flows, and the simulation
builds the graph, steps the traffic each tick before the crowd (drivers see the people of the tick
before, people the cars of this one), and writes vehicles for the renderer
(`Simulation.writeVehicles()`, `VEHICLE_STRIDE` (10) floats each: position, yaw, length, width,
height, paint, lights, id). On any map with roads it also steps a `StreetLights`
(`Simulation.street`) before the crowd, sends the lights' state with snapshots
(`Simulation.writeLights()`), and resets it on a jump. The player is `WALKER_AGAINST` on a crossing
whose figure is red, and presses the button at a crossing within 3 m (`Simulation.pressButton`, the
`press` message; E with nothing under the crosshair).

## Rendering and LOD

Vehicles are instanced boxes: a body and a cabin in the vehicle's paint (common car colours, white
and grey vans, yellow taxis, red buses with a band of windows), head and tail lamps, brake lights
while braking, indicators blinking about 90 times a minute before a turn and during a lane change,
and hazards (both sides) on a van delivering. Positions are interpolated
between snapshots by vehicle id. Beyond 70 m a vehicle is its body alone; beyond 260 m, or out of
view, it isn't drawn.

Signal heads light themselves from the clock and the plans' offsets sent by the simulation:
vehicle heads show the phase of the approach they face; pedestrian heads the green figure, the red
figure flashing over a countdown, or the red figure (`figureAt`), with a push-button box on the pole
whose "wait" lamp lights once someone has pressed.

In the simulation every vehicle does everything. `TrafficSystem.near`, if set, lets vehicles away
from the viewer skip lane changes and looking for people; nothing sets it yet, since about 50
vehicles cost about a third of a millisecond a tick (below).

## Measured

`tests/traffic.test.ts`, Node, one core:

| | Target | Measured |
|---|---|---|
| Ring road of 314 m, one lane (Tadaki et al. 2013) | free at 25 cars; stop-and-go at 32 and 34; waves going back at 15 to 25 km/h | slowest 4.1 to 4.4 m/s at 25; stopped 7 to 29% of the time at 32, 33 to 48% at 34; waves back at 18 to 19 km/h |
| A queue of ten at a green light | saturation headway 1.8 to 2.2 s (1,700 to 1,900 an hour, HCM); start-up lost time about 2 s | 2.12 s (1,697 an hour); 2.8 s |
| Giving way: 1,000 an hour on the major road, 300 from the side roads, 20 minutes | no collisions; nobody stuck | none; longest stop under 60 s |
| Turning left against oncoming traffic that never leaves a gap | through the first time the lights change | 4.6 s after the end of the green |
| A lane change to get past a slow van | made when the other lane is as quick; not when it goes 30 s round | as targeted |
| Twenty people at a crossing with lights (`tests/streets.test.ts`): 20 s of wait, then walk with a car standing on the crossing | nobody in the road while it says wait; nobody inside the car; all across | none; none; 20 of 20 within 40 s |
| An hour on a grid of nine junctions, 1,000 cars | no deadlock; no two vehicles in the same place | 1,037 in, 1,022 out; none; longest stop 42 s |
| People at a red figure (`tests/crossings.test.ts`): 60 s of traffic then a 10 s walk, 400 vehicles an hour each way, 4 seeds x 15 min | going on red likelier the longer the wait; gaps about 4 s; nobody hit | 26% of 303 waits ended on red; per second waited 1.16%, 0.94%, 1.52% (0-20, 20-40, 40-70 s); median gap 5.7 s (15 with traffic coming); 0 hits, 0 emergency stops. From the same 303 visits, per second at risk until each ended: deciding to go (eager left out) 0.65%, 1.17%, 1.98%; stepping off on red, timed from arriving, 0.63%, 0.85%, 0.88%. 115 decided, 78 stepped off, 27 overtaken by the green |
| The same street, two lanes each way, people going on red (2 seeds) | nobody hit; no emergency stops | 0; 0; 5 brakings over 4 m/s² from over 5 m/s in 36 crossings |
| Slow walkers (0.7 to 1.6 m/s) still on the crossing when the walk ends (2 seeds) | drivers wait; nobody within half a width + 0.3 m of a moving vehicle | 0 hits, 0 emergency stops, 0 such conflicts |
| A zebra against a plain crossing, the same traffic (4 seeds each) | people wait less at the zebra | mean kerb wait 1.8 s against 17.4 s |
| A car stalled at a green light, one follower (`tests/horns.test.ts`, 400 trials) | 19 to 47% honk twice within 15 s (Doob and Gross 1968) | 35% twice; 69% at least once |
| Buses and deliveries (`tests/stops.test.ts`) | buses stand at their stops, cars stay out of bus lanes; traffic gets round a double-parked van | 19 buses, 26 s at the stop each; none; 207 in, 202 out in 20 minutes, 6 s the longest stop |

In a district of 32 road segments and 20 junctions (four signalised, one with a pedestrian
stage), with about 1,060 cars an hour coming in at the peak (about 50 on the roads at once) and
about 350 people on foot among 6,000 records, a tick costs 2.6 ms in Node; the traffic is
0.35 ms of it, most of that drivers looking for people in their path. The rest is the crowd,
including its checks against cars, kerbs and lights.

With people at the lights who press and go on red, buses, deliveries and drivers who look ahead
in time for people crossing, the same district's tick is about 3.3 ms: the traffic 0.58 ms, the
lights and the people at them 0.19 ms. The careful drivers cost a junction near its capacity
real throughput: the same district then backs up at its busiest junction (see Limits).

## Limits

- Stages on demand from buttons only: no vehicle detectors, no extending a green for a queue.
- Drivers run a red only from the dilemma zone at amber; nobody jumps a light on purpose.
- People go on red only at crossings with lights; elsewhere they cross where they like after a
  gap (as before), and nobody runs across in front of a car.
- Parked vehicles are scenery: nothing parks or pulls out of a bay. Deliveries double-park.
- Buses don't pick anyone up: people waiting at a stop are the scenario's business.
- A side road onto a main road that flows fast and never crawls can still wait a long time (at
  1,100 to 1,300 an hour on the main road some test seeds starve it): letting in needs a crawl.
- People crossing on red judge the gap once, at the kerb (lane by lane), and don't look again in
  the road: over two lanes each way a driver who came into view after they set off sometimes has
  to stop hard (5 times in 36 crossings in the test). Nobody is hit (the drivers stop), but it
  isn't how people cross a wide road; a pause at each lane line would be.
- **Stepping off on red hardly rises with the wait,** though deciding does (above): decisions made
  late are the ones the green overtakes. Studies that time people to stepping off report a rate
  that rises; matching theirs needs a published curve measured the same way (censored at the
  green), and the parameters are left as they are until there is one.
- The countdown shows only while the crossing clears; there is no countdown to the green
  figure, and seeing a countdown doesn't change who goes on red (Keegan and O'Mahony 2003 found
  fewer did, 35% to 24%, with countdowns to green).
- **Throughput near capacity.** Drivers who keep their distance from people and look ahead for
  them, people going on red into gaps, buses stopping in a general lane and vans double-parking
  each cost a signalised junction with turning traffic and a pedestrian stage some of what it
  passed. Moving off behind people and edging forward (above) win some back, but where demand
  was near capacity the queues can still spill back to the edge of the map: a district has to be
  given the slack (fewer cars, or more junction). A narrower margin for everyone (0.25 to
  0.35 m) also recovers some, but brings people within the backstop's reach.
- **The backstop still fires a few times an hour in a busy district** (nobody is hit): mostly a
  car coming out of a junction meeting someone crossing just past it, away from a crossing. The
  crowd's gap judges each vehicle along its heading, and one turning out of a junction points
  elsewhere until it's close. Two attempts to have people see it coming (a nearby vehicle
  closing on them, whichever way it points) didn't reduce it and cost throughput.
- Roads are straight and axis-aligned; connectors are the only curves.
