# CROWDLINE engine manual

CROWDLINE is a browser 3D engine built around one job: putting large numbers of believable
people into a world. This manual covers how the engine is put together, how to build maps and
populate them, what every tunable does, and what performance to expect.

## Pages

| Page | Covers |
|---|---|
| [Getting started](getting-started.md) | Install, run, URL options, project layout, your first map and scenario |
| [Architecture](architecture.md) | Threads, the fixed tick, determinism, layers, messages and the snapshot format |
| [Maps](maps.md) | The map format, primitives and flags, the map builder, places and slots |
| [Navigation](navigation.md) | Navmesh generation settings, stairs and storeys, navmesh data for steering, choosing between staircases |
| [Crowd](crowd.md) | The CROWDLINE crowd core, its parameters, simulation LOD and the Detour backend |
| [Population](population.md) | NPC records, appearance, the world clock, schedules, slots and scenarios |
| [Time](time.md) | Clock speeds and pausing, jumping into the middle of people's trips, timed events, the day strip, the sun, aircraft overhead and who looks up |
| [Plans](plans.md) | A day as steps with preferred times and give, compiled into each person's schedule: leaving in time for appointments, optional steps, lateness |
| [Departure times](departure.md) | When to leave, learnt from the mornings before: time on the way, early and late; the bottleneck's settled morning; cheap days |
| [Streets](streets.md) | Roads with lanes, raised pavements and kerbs, junctions, crossings, parking bays, signals and street furniture; routes that keep to pavements and crossings; streets that go off the map |
| [Traffic](traffic.md) | The lane graph, drivers (IDM), junction rules and gap acceptance, signals with pedestrian stages and stages on demand, countdowns and buttons, lane changes (MOBIL), people and vehicles, crossing against the lights, zebras, horns, buses and deliveries, flows in and out, vehicle rendering and LOD |
| [Sound](sound.md) | The street's sound in Web Audio, synthesised: engines and tyres, horns, crossing beeps, footsteps, a crowd murmur; starting it on a phone |
| [Strangers and passers-by](encounters.md) | Walking pace (the setting, phones, hurry), phones while walking, glances between strangers, familiar strangers, acquaintances and friends, stopping to talk, looking where others look, people approaching passers-by, where people stand to take a call |
| [Settings](settings.md) | The kind of place someone is in and its norms: how loud, how much looking and greeting, personal space, pace, queueing |
| [Chunks and population LOD](lod.md) | Chunks and portals, who gets a body, abstract records, the switch rules |
| [Perception](perception.md) | What people see (line of sight) and hear (through rooms and doorways, by loudness), and the player's shout |
| [Events](events.md) | The event director (casting, reservations, pacing, live or abstract, the log), coroutine scripts and the natives, the confrontation model, the audience, scuffles, the spectator crowd (noticing, joining, the ring), rumours, muffled hearing |
| [Annoyance and signals](agitation.md) | Annoyance at whoever is bothering them (stares, standing close, following, bumps, shoves, filming, a weapon), a ladder from a look back to a fight, friends backing each other up, apologies; what people carry and wear and what it tells others; labels over people and buildings, and a feed |
| [Small moments](small-moments.md) | Trips, dropped shopping, running late, asking a stranger the way or for a photo, holding a door; helping and the bystander effect; spacing near the player by what they've seen; anchors |
| [Behaviours](behaviours.md) | Simple reactions as rules: stimuli (a bang, a scream, a shove, being filmed), who reacts and how (expressions, steps from fleeing to cowering to custom animations), moods, packs, explaining, editing live |
| [Replay](replay.md) | Recording what the simulation showed (16 bytes a person), playing it back (seek, speed, free camera), costs, the replay ceiling benchmark |
| [Reactions](reactions.md) | When someone is in the way: asking, squeezing past, complaining, going another way; answers; authority clearing a backup; speech; holds and events; the inspector |
| [World objects](world-objects.md) | Doors (open, closed, locked), waiting at locked doors, light switches, objects people use, errands, player interaction |
| [Characters](characters.md) | Character meshes and LODs, GPU animation, poses, appearance packing, gait (each person's own walk and way of standing) |
| [Performance](performance.md) | Measured specs on desktop and mobile, the ceiling benchmark, metric definitions |

## At a glance

| | |
|---|---|
| Simulation rate | 30 Hz fixed tick, interpolated for rendering |
| NPCs per crowd | up to 100,000 (CROWDLINE core); 5,000 (Detour backend) |
| Crowd tick, 5,000 NPCs | 3.0 ms (Node, one core of a 4 vCPU container) |
| Crowd tick, 30,000 NPCs | 15 ms |
| Measured on device | iPhone 15, WebGPU: 40,000 NPCs with the simulation at full speed; ceiling 50,000 (simulation) |
| Character LODs | 1,136 / 192 / 84 triangles, switching at 22 m and 60 m |
| Per-NPC upload | 28 floats per visible NPC per frame; no skeletons or bone matrices; gestures are keyframed data |
| Navmesh | Recast/Detour, tiled, 0.15 m voxels by default, 0.4 m max step, 45° max slope |
| Determinism | Same seed and inputs give the same run, in a worker or in Node |

## Concepts in one paragraph

A **map** is code that produces convex primitives (boxes and ramps), named **places** with
**slots** (seats and standing spots), and test points. The engine builds a **navmesh** from the
primitives flagged for navigation. A **simulation** owns the clock, the population and a
**crowd backend** that steers bodies along navmesh routes; with **population LOD**, only records
near the player have bodies and the rest carry on abstractly. The population comes either from a
**scenario**, which creates **NPC records** with **schedules** ("be seated in room 4 from 09:45
to 10:45"), or from an ambient generator that sends a crowd of any size wandering. Every tick,
the simulation writes a compact **snapshot** that the renderer interpolates and draws as
instanced, GPU-animated **characters**.
