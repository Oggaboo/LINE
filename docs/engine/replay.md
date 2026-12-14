# Replay

The page records what the simulation shows, and can play it back: pause, seek, speed, with the
camera free. `src/replay/replay.ts` (no three.js or DOM: tests and benchmarks run it in Node).

## Recording

Every snapshot the page receives is offered to a `ReplayRecorder`, which keeps one at most `hz`
times a second (10 by default; playback interpolates between them as live play does), packed:

| Field | Packed as | Resolution |
|---|---|---|
| x, z | 16-bit, around the recording's origin | 2.5 cm, within ±819 m |
| y | 16-bit | 1 cm |
| vx, vz | 8-bit | 0.04 m/s, up to ±5 m/s |
| bump, pose | 8-bit | 1/255 |
| look and facing yaw | 8-bit (255: none) | 1.4° |
| gesture | 8-bit | exact |
| record id | 24-bit | exact, up to 16.7 million |

16 bytes a person instead of 44, and 2 more for how they're walking (`gait`: angry, scared,
hands full and so on). With each frame go the lines said since the last one, doors and lights, the vehicles (on maps with traffic, 40 bytes each), the world clock and the event
under way. A memory cap (`maxBytes`, 256 MB) drops
the oldest frames; a work cap (`budget`, 300,000 people-frames a second) keeps big crowds at
fewer frames a second (100,000 people: 3), down to 2. If the simulation goes back in time (a
jump, a new map), the recording starts again. `recorder.enabled = false` stops it (the live
ceiling benchmark does, so recording doesn't count against it).

## Playing back

```ts
const player = new ReplayPlayer(recorder, recorder.end - 30); // the last 30 s
player.speed = 0.5;
// each frame:
const step = player.advance(realSeconds);
if (step) agents.push(step.agents, now); // and draw with step.tickMs between frames
```

`seek(t)`, `playing`, `speed`, `loop`. Frames are unpacked into a small pool of buffers the
renderer hands back (`owns`, `release`). Nothing is re-simulated: the live simulation is
paused while you watch, and carries on from where it was when you go back.

In the page: **Replay (Y)** in the engine panel (it shows how much is kept) opens the replay
bar at the last 30 seconds: −10 s, play/pause, +10 s, a slider, 0.25× to 4×, the clock at that
moment, **Back to live (Y)**. Fly mode is on while you watch, so the camera goes anywhere; speech
bubbles, doors and lights play back too.

## Cost

Packing and unpacking on one core (`bench/replay.bench.ts`):

| People | Pack a frame | Unpack a frame | MB a minute at 10 Hz | Minutes in 256 MB |
|---:|---:|---:|---:|---:|
| 1,000 | 0.16 ms | 0.10 ms | 9.6 | 26.7 |
| 10,000 | 1.4 ms | 0.7 ms | 96 | 2.7 |
| 30,000 | 4.4 ms | 2.7 ms | 288 | 0.9 |
| 100,000 | 16.6 ms | 8.4 ms | 960 (288 at the 3 Hz the budget gives) | 0.3 (0.9) |

## The replay ceiling

The engine panel's **Replay ceiling** (`src/devtools/replay-bench.ts`) finds how many people a
replay shows at 30 frames a second, next to the live world: on the benchmark map, from its fixed
viewpoint, for 1,000 to 100,000 people, it records six seconds live (measuring the frame rate),
plays them back on a loop for six seconds (measuring again), and stops at the first step under
30 in replay. The result (live and replay frame rates, 1% lows, unpack and pack times, frames a
second kept, MB a minute) is saved to the artifact's database like the live benchmark's.

A replay skips simulating, so it should hold 30 frames a second past the live limit, until
drawing gives out: the gap between the two is what the simulation costs on that device. The
live column also gives the simulation's speed (% of real time): the page can draw at 60 while
the simulation falls behind, so "live" only counts a step where both keep up.

### Measured

iPhone 15 (iOS 18.7, in-app web view), City district, fixed benchmark camera:

| People | Live fps | Replay fps (1% low) | Drawn | Unpack | Pack | Frames a second kept | MB a minute |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 58 | 60 (31) | 200 | 0.1 ms | 0.1 ms | 10 | 10 |
| 10,000 | 60 | 60 (48) | 5,636 | 0.3 ms | 0.6 ms | 10 | 98 |
| 30,000 | 60 | 60 (44) | 16,744 | 0.3 ms | 1.0 ms | 10 | 291 |
| 50,000 | 60 | 60 (56) | 27,896 | 0.3 ms | 1.8 ms | 6 | 296 |
| 75,000 | 60 | 60 (51) | 41,821 | 0.6 ms | 3.3 ms | 4 | 289 |
| 100,000 | 21 | 38 (17) | 55,679 | 1.5 ms | 9.8 ms | 2.5 | 320 |

Replay held 30 frames a second at every step, up to 100,000 people, the most the engine holds,
so its own ceiling on this phone is somewhere above that. At 100,000 the replay is drawing-bound
(14.7 ms of script a frame, 55,679 people drawn, stutters down to 17) while live play falls to
21: the simulation costs the difference. This run predates the simulation-speed column; the
live benchmark puts this phone's simulation limit at 50,000 (see [Performance](performance.md)),
so the live frame rates above 50,000 are the page's, not the simulation keeping up.

## Limits

- What's recorded is what had a body: people the population LOD kept abstract aren't in it.
- The player isn't recorded (the camera is free in a replay); neither is the player's own view.
- Not saved across page loads (no file format yet).
- At 30,000 people and more, a minute of recording is about 290 to 320 MB, over the 256 MB cap:
  you keep the last 50 seconds or so (the replay bar opens at the last 30).
- Packing runs on the page thread: 9.8 ms per kept frame at 100,000 people on the iPhone 15,
  two or three times a second (a small hitch while playing live). Moving it to the simulation
  thread would take it off the page.
