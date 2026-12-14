# Performance

## Summary

| Target | Playable (30+ fps) | Ceiling | Limited by |
|---|---:|---:|---|
| iPhone 15, iOS 18, WebGPU | 40,000 NPCs | 50,000 NPCs | simulation thread |

The renderer is not the limit: on the iPhone 15 the frame rate holds 60 fps up to the ceiling.
The simulation thread runs out of its 33 ms tick budget first. Above about 40,000 NPCs on a
phone, the simulation falls behind real time (slow motion) before the frame rate drops.

The ceiling was 65,000 before the crowd learned step space, lane keeping, the edge of the
floor and spaces (see "Where the cost went" below): each person now costs about 55% more to
steer.

**30 fps is not an engine limit.** Nothing in the engine caps the frame rate. iOS holds web
pages to 30 fps in Low Power Mode and when the phone is hot; the benchmark detects this and
says so (see "Device frame cap" below).

## Simulation cost

Crowd tick cost in Node, one core of a 4 vCPU cloud container, with simulation LOD active
(viewer at the map centre). The budget at 30 Hz is 33.3 ms. Expect ±10% between runs on shared
hardware.

Open plaza, 140 m × 140 m:

| NPCs | Avg tick | p95 |
|---:|---:|---:|
| 1,000 | 0.6 ms | 2.0 ms |
| 5,000 | 3.0 ms | 4.3 ms |

City district, 480 m × 480 m, about 103,000 m² walkable:

| NPCs | Avg tick | p95 | Share of the 30 Hz budget |
|---:|---:|---:|---:|
| 10,000 | 4.2 ms | 9.0 ms | 12% |
| 30,000 | 15.0 ms | 18.3 ms | 45% |
| 50,000 | 25.5 ms | 29.0 ms | 76% |

### Where the cost went

The city at 30,000 NPCs, same machine, measured at each change to the crowd core since the
ceiling was 65,000 on the phone (two runs each):

| Change | Avg tick |
|---|---:|
| Before (planning budget fixed) | 10.5 ms |
| Counter-flow: lanes, bracing, sidestepping | 12.2 ms |
| Doors, solid standing people, stair route choice | 11–13 ms |
| Step space (the fundamental diagram) | 14.0–14.5 ms |
| Waiting like people; the player as a person | 13–15 ms |
| Stair landings: no flinching in packed crowds | 14.3–15.1 ms |
| The edge of the floor | 14.8–16.2 ms |
| Spaces | 16.2–16.6 ms |
| Friend groups and perception | 16.8–17.3 ms |
| Neighbour data packed in grid order (exact: the same result to the bit) | 15.0–15.8 ms |

No one change is to blame: each piece of realism costs a little more per person per tick, and
the neighbour loop runs for every person against everyone within 4 m. The same number of people
are steered and visited as before; the extra time is the work done for each. Two cuts were
tried and dropped: skipping the edge of the floor for people more than 100 m from the viewer
saves about 4% and changes what they do; the checks for step space, people coming the other way
and group mates cost less than the run-to-run noise.

What would buy a lot more: steering on several threads (pass 1 only reads positions and
velocities, so it splits across workers; it needs shared memory, which needs a cross-origin
isolated page), or a SIMD build of the neighbour loop.

CROWDLINE crowd core against the Detour crowd on the open plaza (same machine class):

| NPCs | CROWDLINE | Detour | Detour ÷ CROWDLINE |
|---:|---:|---:|---:|
| 500 | 0.28 ms | 2.2 ms | 7.8× |
| 1,000 | 0.63 ms | 5.1 ms | 8.0× |
| 2,000 | 1.5 ms | 12.1 ms | 7.9× |
| 5,000 | 3.5 ms | 41.9 ms | 12.0× |

Scheduled populations cost about the same per NPC as wanderers: 930 scheduled NPCs on a furnished
three-storey building average 0.3 ms per tick.

## On device

iPhone 15 (iOS 18.7, in-app web view, WebGPU), City district, fixed benchmark camera:

| NPCs | fps | 1% low | Sim tick | Sim speed | Waiting for a route |
|---:|---:|---:|---:|---:|---:|
| 10,000 | 60.1 | 48.8 | 6.4 ms | 100% | 1.3% |
| 30,000 | 60.1 | 54.1 | 14.7 ms | 100% | 4.0% |
| 50,000 | 60.1 | 54.8 | 25.0 ms | 100% | 5.1% |
| 65,000 | 59.4 | 29.0 | 71.6 ms | 43% | 6.5% |

While a large batch of NPCs is added, the frame rate dips until all of them have routes (route
planning is budgeted per tick). New NPCs are added 2,000 per tick, and NPCs near the viewer are
routed first.

## Rendering cost

- Three instanced draw calls for all characters (one per LOD), plus shadows.
- The sun's shadow map is the largest fixed cost. With a low sun, long shadows put most nearby
  buildings into it. In a software renderer (400×240, at 08:40) a frame took a median 150 ms
  with `shadows: 'high'`, 83 ms with `'low'` and 33 ms with `'off'`. It is mostly GPU work:
  the main thread's `render()` call takes about 3.6 ms in all three.
- 28 floats per visible NPC per frame (112 bytes); 50,000 NPCs in view is 5.6 MB per frame.
- NPCs out of view cost one frustum test each and no upload or animation work.
- Snapshot buffers are pooled and transferred between threads, never copied, so large crowds
  don't create garbage-collection pauses.

## Scaling guidance

- **Up to 30,000 NPCs:** comfortable on current phones and laptops, with headroom for game
  logic on the simulation thread.
- **30,000 to 50,000:** fine on recent hardware; keep other per-tick work on the simulation
  thread small.
- **Above 50,000:** the simulation thread is the limit on phones. Levers, in order of effect:
  fewer NPCs in the full-detail band (LOD distances), a coarser update for NPCs out of view,
  and splitting the crowd across workers.
- **Route planning** is rarely the bottleneck; the panel's "waiting" figure shows it. Above
  about 10% waiting, NPCs visibly stand still while they wait for a route.

## The ceiling benchmark

The engine panel's **Find the ceiling** button measures a device. It loads the City district,
fixes the camera, and adds NPCs step by step: 1,000, 5,000, 10,000, 20,000, 30,000, 40,000,
50,000, 65,000, 80,000 and 100,000. Each step has two phases:

- **Loading:** from adding the NPCs until all of them have a route (at most 25 s). Records the
  worst one-second frame rate and hitches during the load.
- **Steady:** 2 s to settle, then 6 s of measurement.

A step fails below 24 fps, below 90% simulation speed, or with more than 10% of NPCs waiting
for a route. The run stops at the first failure, then re-measures the last passing step to
detect heat throttling. It requests a screen wake lock and detects (and retries) steps during
which the page was paused.

Results appear in the panel, can be copied, and are saved to the hosting page's database when
one is available.

### Device frame cap

iOS holds web pages to 30 fps in Low Power Mode and when the phone is hot (thermal mitigation),
however little each frame costs. The benchmark spots it: when the lightest step's frames are a
steady 33 ms or more while the work in each frame (JavaScript plus GPU) is under 40% of that,
the report starts with a line saying the device capped the frame rate, and "Smooth" can't be
measured on that run. Turn Low Power Mode off, let the phone cool, and run it again.

### Summary fields

| Field | Meaning |
|---|---|
| Smooth | Most NPCs at 55+ fps with 1% lows of 40+ fps |
| Playable | Most NPCs at 30+ fps with the simulation at full speed |
| Ceiling | First count that failed |
| Limited by | What failed first: frame rate, simulation or route planning |
| Worst loading fps | Worst one-second frame rate while any step was loading |
| Heat check | The last passing step measured again at the end; a much slower simulation the second time means the device throttled |
| Frame cap | The fps the device held the page to (Low Power Mode, heat), or none |

### Metrics

| Metric | Definition |
|---|---|
| fps | Frames over the measurement window ÷ seconds |
| 1% low | Frame rate of the slowest 1% of frames |
| Worst second | Frame rate of the worst one-second stretch |
| Frame p50 / p95 / p99 | Frame time percentiles |
| Hitches | Frames longer than 50 ms (visible stutter) |
| Max frame | Longest single frame; over a second usually means the page was paused |
| JS ms | Main-thread JavaScript per frame (input, physics, NPC upload), excluding GPU waits |
| GPU ms | GPU time per frame, where the browser reports it |
| Sim avg / p95 / max | Simulation tick time, measured on the simulation thread |
| Sim speed | Simulated time ÷ real time; below 100% the simulation runs in slow motion |
| Waiting | Average share of NPCs waiting for a route |
| Drawn / detailed / mid | NPCs drawn, and how many at LOD 0 and LOD 1 |
| Bumps per second | NPC-to-NPC bumps |

## The tour benchmark

The engine panel's **Tour** button measures what a player sees: loading a map, then moving
through it. It works on any map that declares a `tour` (a route at ground level, and optionally
a time to jump to; see [Maps](maps.md)). The page reloads first (`#map+tour` in the address), so
the map loads from cold and shaders are compiled from scratch, as when the page is first opened.
Then, recording every frame:

| Phase | What happens |
|---|---|
| load | From the page starting until the navmesh is ready, the first bodies appear, and the number of bodies holds still for 2 s (at most 15 s after the first) |
| jump | The clock jumps to the tour's time; 10 s |
| walk | The route's first 30 s at 1.4 m/s, at eye height |
| drive | The whole route at 10 m/s, 1.2 m up |
| fly | The whole route at 15 m/s, 40 m up, looking down |

Each phase gets the metrics below, plus draw calls, shader pipelines made and bodies added.
Every frame over 50 ms is listed with when and where it came, and what ran in it:

| Cause | Meaning |
|---|---|
| shaders | New shader pipelines were made (compiled) in the frame |
| bodies | 20 or more bodies were added since the frame before |
| messages | 16 ms or more handling the simulation's messages after the frame |
| render | 16 ms or more in the render call on the main thread |
| script | 16 ms or more in the frame's other JavaScript |
| unaccounted | None of these: the GPU, garbage collection or the browser |

A frame's time runs from its start to the next frame's start, so its causes are the work done
in between. Results are saved to the hosting page's database (`tour-benchmarks`) when one is
available. A software renderer (headless Chromium) makes every frame slow, so there only the
biggest frames, compared with the median, mean anything.

## Benchmarks in Node

```bash
npm run bench -- bench/crowd.bench.ts       # tick cost; KINDS, MAP, COUNTS, PARAMS
npm run bench -- bench/quality.bench.ts     # behaviour: moving, speed, overlaps, off-mesh
npm run bench -- bench/spawn.bench.ts       # adding NPCs: spawn time, tick times while routing
npm run bench -- bench/flow.bench.ts        # corridor flow capacity, one-way and two-way
npm run bench -- bench/stairs.bench.ts      # stair throughput under overload
```

Examples:

```bash
KINDS=crowdline MAP=city COUNTS=30000,50000 npm run bench -- bench/crowd.bench.ts
PARAMS=passBias=1 KINDS=crowdline COUNTS=5000 npm run bench -- bench/crowd.bench.ts
```
