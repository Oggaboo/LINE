# Time

The world clock, how fast it runs, jumping to a time of day, things that happen at set times,
the sun, and aircraft overhead. Source: `src/population/clock.ts`, `src/time/` (timeline, sun,
flights), `src/render/sky.ts`, the `speed` and `jump` messages (`src/sim/runner.ts`).

## The clock and its speed

The world clock is time of day in seconds since midnight (`hm(8, 40)` is 08:40). It advances
by the fixed tick (1/30 s), so the simulation is the same at any speed: faster runs more ticks
for each frame drawn, not bigger ticks.

| Speed | What happens |
|---|---|
| 0 (paused) | The simulation stops; the page keeps drawing, and the camera still moves |
| 0.25 to 64 | Times real time. Above ×4 or so the simulation may not keep up on a phone with thousands of people; the page then shows the speed it is managing ("×16 (managing ×9)") |

On the page: the pause button or **K**, the speed buttons (½, 1, 4, 16, 64), and **[** and **]**
for one step slower or faster. The `speed` message takes the factor (0 pauses).

## Jumping

`Simulation.jump(time)` (the `jump` message, the day strip, a moment) sets the clock and puts
everyone where their day would have them **as if it had run**:

- In the middle of a block (at work, in the square): at that place, in their seat or at their
  spot, settled.
- Between two blocks, not yet gone (still within their departure delay): where they were, in
  their seat if they had one, about to leave.
- On the way: partway along the route from the last place to the next, where the walk would
  have got them by now (from the time they left and their walking speed), still walking. The
  route is straight lines between corners, which on a stair can run above the steps, so the
  point is put on the nearest walkable floor (within 2 m), or at the route's next corner.
- Already there: arrived, settled. Someone due at a seat or spot that's still taken waits
  beside it, on the floor in clear view of it, and takes it when it frees.

So a jump to 08:40 in a morning scenario shows the streets full of people walking to work, not an
empty street with everyone already at their desks. A jump while paused takes one step, so the
page shows the new time straight away.

What a jump doesn't do is replay the time it skips: timed events in between don't fire,
reactions don't happen, nobody is late because of a crowd that never formed. Jumping backwards
is allowed and settles in the same way.

## Timed events

Things that happen at a time of day, once or every so often: a bus every 8 minutes, the shops
opening at 9:00, a plane every couple of minutes from 8:20. A scenario lists them in `timed`:

```ts
import type { TimedDef } from '../src/time/timeline';

const timed: TimedDef[] = [
  { id: 'shops', at: hm(9, 0), label: 'Shops open', run: () => openShutters() },
  { id: 'bus-12', at: hm(7, 32), every: 480, until: hm(10, 0), label: 'Bus 12', run: (t, n) => arrive(n) },
];
```

| Field | Meaning |
|---|---|
| `id` | Name (unique) |
| `at` | First (or only) time, s since midnight |
| `every`, `until` | Repeats every so many seconds, up to `until` (default: the end of the day) |
| `label` | Shown on the page's day strip |
| `marker` | Shown on the day strip (default true) |
| `run(t, n)` | What happens: `t` its time, `n` which occurrence (0 first) |

The simulation fires them as the clock passes them, in time order (two at the same time: by
id), whatever the speed: one tick at ×1 or a hundred ticks in a frame at ×64 fire the same
events in the same order. A jump skips over them (see above). `sim.timed` is the timeline:
`occurrences(from, to)` lists what happens between two times, `markers(from, to)` what the
page shows.

## The day strip

The page shows the scenario's day as a strip under the clock: hour ticks, the scenario's
moments (yellow), timed events (blue), and a needle at the current time. Click anywhere on it to
jump there. The strip covers the scenario's start to its last moment or period, at least an
hour, at most six (`ScenarioInfo.day`, sent with `ready`).

## The sun

A map that says where it is on Earth gets a sun that moves with the clock, lighting it from the
right direction and colouring the sky:

```ts
b.build({
  ...,
  sun: { latitude: 51.5, dayOfYear: 280, noon: hm(12, 49), north: Math.PI },
});
```

| Field | Meaning |
|---|---|
| `latitude` | Degrees, north positive |
| `dayOfYear` | 1 to 365 (sets how high the sun gets) |
| `noon` | Clock time of solar noon (default 12:00; later in summer time, and east or west of a time zone's centre) |
| `north` | Map yaw of north (default 0: north is −z and east +x; `Math.PI` makes north +z) |

`sunPosition(time, sun)` gives elevation and azimuth (degrees) and a unit vector towards the
sun; the declination comes from Spencer's series, a small fraction of a degree out.
`skyFor(elevation)` gives the sky colour, the sun's colour and strength and the ambient light:
night below −8°, warm and low at dawn, white by about 25°. The renderer relights every 30 s of
world time. A map without `sun` keeps the fixed daylight it always had.

## Aircraft

A plane on a straight path across the sky, where it is at any moment worked out from the
clock alone, so the simulation and the renderer agree without sending positions and a jump puts
it in the right place. The usual way to put one over a map is an approach: where and when it
passes overhead, how high, which way it's going:

```ts
import { approach, arrivals } from '../src/time/flights';

flights: [
  approach({ id: 'early', over: { x: 0, z: 0 }, at: hm(7, 50), height: 300, heading: Math.PI / 2 }),
  ...arrivals({ prefix: 'arr', first: hm(8, 20), every: 140, until: hm(9, 5), jitter: 20, rng,
    over: { x: 6, z: 4 }, height: 300, heading: Math.PI / 2 - 0.3 }),
],
```

`approach` makes the straight glide path through that point (3° by default, about 52 m of
height a kilometre, as on a real final approach), 5 km before and 4 km after, at 75 m/s over the
ground (`APPROACH_SPEED`, 145 knots). `arrivals` makes a steady stream on one path, each give or
take `jitter` seconds. `flightPosition(f, t, out)` is where a flight is at time `t`;
`flightAttitude(f)` its heading and climb angle.

**Drawing.** The sky layer (`src/render/sky.ts`) draws greybox airliners, about 38 m long:
fuselage, swept wings, engines, fin and tailplane, gear down, landing and navigation lights and
a flashing strobe, nose slightly up on the descent. A plane a kilometre away is far beyond the
camera's range and the fog, so each one is drawn closer along the same line of sight and
shrunk to cover the same part of the view, at 320 m, still behind the buildings, which hide it
as they should; its materials ignore the fog.

**People.** About ten seconds before a plane is overhead the simulation sets off an `aircraft`
stimulus with `sky: true` (tags `aircraft` and `sky`; it lasts 25 s): everyone **outdoors**
notices it, however far off, and nobody indoors does. Outdoors is the setting's `outdoors` norm
(street, leisure and gathering are; desks, homes, counters, stations and lifts aren't), see
[Settings](settings.md). It isn't tagged `loud`, so it doesn't make people start. The
`aircraft` behaviour pack has most people ignore it, as people used to planes do, and the
curious and the excited look up; some point it out, a few stop and film it, and nobody reacts
to every plane (a 15-minute cooldown). See [Behaviours](behaviours.md). The gestures `lookUp`,
`pointUp` and `filmUp` are built in.

## Costs

Timed events: a sorted list, nothing per tick until one is due. Flights: one straight-line
position per plane per frame, and about 40 boxes each, sharing one model. The sun: a few
trigonometric functions every 30 s of world time. A sky stimulus checks the setting at each
person with a body once (a loop over the map's places for each).
