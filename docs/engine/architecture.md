# Architecture

## Threads

```
 main thread                                   simulation thread (Web Worker)
 ───────────                                   ───────────────────────────────
 input ─► player (Rapier) ─► camera            SimRunner
                    │                            └─ Simulation (30 Hz fixed tick)
                    │  player position (10 Hz)        ├─ WorldClock
                    └──────────────────────────►      ├─ ScheduleSystem ◄─ NPC records (scenario)
                                                      ├─ crowd backend (CROWDLINE or Detour)
 renderer ◄─ interpolate ◄─ snapshot ◄────────────    └─ navmesh + navmesh data
   │                        (transferred                       │
   │                         Float32Array)                     │
   └─ finished buffer ─────────────────────────► recycle ◄─────┘
```

- **Main thread:** input, the first-person player (Rapier kinematic controller), the camera, the
  renderer (three.js, WebGPU or WebGL 2) and the engine panel.
- **Simulation thread:** everything about NPCs. It runs in a Web Worker. If a worker can't
  start (some embedded contexts block them), the same `SimRunner` runs on the main thread and
  the panel says so.
- **Node:** the `Simulation` class has no browser dependencies, so tests and benchmarks run the
  exact simulation code headless.

## The fixed tick

The simulation advances in fixed 1/30 s steps (`SIM_HZ = 30`). `FixedStepper` accumulates real
elapsed time and runs whole steps; after a stall it runs at most 4 catch-up steps per wake
(4 × the clock speed when fast-forwarding) and drops the rest, so a paused tab doesn't cause a
burst of work.

The renderer draws at the display's rate and interpolates every NPC between the last two
snapshots, so 30 Hz simulation looks smooth at 60 or 120 fps.

Fast-forward (×4, ×16) runs more fixed steps per second; it never lengthens the step. Movement
therefore stays physically identical at every speed.

## Determinism

The same seed and the same inputs give the same run, in a worker, on the main thread or in
Node. The rules that make this hold:

- All randomness comes from `Rng` (Mulberry32). Each system takes its own stream with
  `rng.fork('label')`, so adding a random call in one system doesn't shift another's numbers.
  Per-record decisions use stable hashes of the record id.
- Nothing in the simulation layers reads `Math.random()` or the wall clock.
- Agents are processed in index order; spatial grids are rebuilt with a counting sort.
- The route planning budget is counted in estimated route cost, not milliseconds, so a faster
  CPU doesn't plan more routes per tick and diverge.

`Simulation.stateHash()` hashes the full snapshot; the test suite compares it across runs.

## Layers

`core`, `world`, `nav`, `crowd`, `population`, `objects`, `scenarios`, `social`, `events`, `time` and `sim` must not import three.js,
Rapier, the DOM, or the `render`, `player`, `input`, `devtools` and `app` folders. A test scans
the source and fails on any violation. This is what lets the simulation run in a worker and in
Node unchanged.

## Messages

Main thread to simulation (`ToSim`):

| Message | Fields | Effect |
|---|---|---|
| `init` | `mapId, seed, npcs, crowd` | Load a map, build its navmesh, create the population |
| `population` | `npcs` | Resize an ambient population (ignored when a scenario drives the map) |
| `crowd` | `kind` | Swap the crowd backend (`crowdline` or `detour`), keeping positions |
| `player` | `x, y, z, yaw, pitch, fovY, aspect` | Player feet position and camera, for population LOD, simulation LOD and glances (about 10 Hz) |
| `debug` | `population` | Turn the population overlay data on or off |
| `pause` | `paused` | Stop or resume ticking |
| `speed` | `factor` | Clock speed multiplier (0.25 to 64; 0 pauses) |
| `jump` | `time, event?` | Set the world clock and put every scheduled NPC where its day would have them by then (on the way, if they are; see [Time](time.md)); take one step if paused; start the scenario event named, if any, and take the player to watch it once it's under way (see `show`) |
| `shout` | | The player shouts: everyone in earshot looks |
| `act` | `record, key` | The player did E (`use`) or G (`alt`) on that NPC (record id): something about an event they're in or near, or hello / a shove |
| `film` | `on` | The player's phone is up (filming) or down |
| `behave` | `rules` | Behaviour rules as JSON, `pack:<name>` or `remove:<id>` (see [Behaviours](behaviours.md)); answered with `behaviours` |
| `emit` | `preset, x, y, z` | Set off a stimulus (a `STIMULUS_PRESETS` name) there |
| `goto` | `event` | Take the player to where that event (log id) is or was happening (see `show`) |
| `inspect` | `record` | Report what this NPC (record id) is thinking with each snapshot; `null` stops |
| `recycle` | `buf` | Return a snapshot buffer for reuse |

Simulation to main thread (`FromSim`):

| Message | Contents |
|---|---|
| `alive` | The worker started |
| `ready` | Navmesh debug geometry, build time, walkable area, reachability check, agent count, scenario info (name, moments, periods, the day it spans, markers for the day strip, flights) and the roster (packed appearance and gait traits per record id) |
| `snapshot` | The agent buffer, each row's walk state (`gait`, 16 bits a row: see [Characters](characters.md#gait-everyone-walks-like-themselves)) and `SimStats`: tick, step times, simulated vs real time, route planning, bumps, world clock, clock speed, schedule stats, bodies and records, bodies added and removed, the player's chunk. Also doors and lights, lines said since the last snapshot (`speech`: record id, text, loudness), the inspected NPC's thoughts, who they are and what E would do to them (`inspect`), once, where to move the player to watch an event (`show`: feet position, yaw, pitch), a shove for the player (`push`), and when they change, who nearby the player can act on (`actionable`) and the day's events (`timeline`) |
| `behaviours` | The behaviour rules in use, and what was added (or wrong) after a `behave` |
| `population` | Overlay data (2 Hz while on): x, y, z and tier per record |
| `error` | A message to show |

Large arrays (snapshots, navmesh geometry, the roster) are transferred, not copied.

## Snapshot format

One `Float32Array`, `AGENT_STRIDE = 11` floats per agent with a body, packed (records without a
body are left out; see [population LOD](lod.md)):

| Offset | Field | Notes |
|---|---|---|
| 0–2 | x, y, z | Feet position, metres |
| 3–4 | vx, vz | Velocity, m/s |
| 5 | bump | 0..1, decays; drives the flinch animation |
| 6 | look yaw | World yaw the head turns towards, or NaN |
| 7 | pose | 0 standing .. 1 seated |
| 8 | facing | World yaw to face while stationary (seats, standing spots), or NaN to face the direction of travel |
| 9 | record id | Stable identity; appearance is looked up by it |
| 10 | gesture | Which gesture (an index into `GESTURES`, src/sim/gestures.ts: 0 none, then the built-ins and any added with `defineGesture`); see [Characters](characters.md#gestures) |

Snapshot buffers are pooled: the renderer hands each finished buffer back (`recycle`), so a
100,000-NPC crowd at 30 Hz doesn't produce 120 MB/s of garbage.
