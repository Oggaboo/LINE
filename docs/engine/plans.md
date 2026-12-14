# Plans

A person's day as a few steps with preferred times and some give, compiled into that person's
schedule for the day (see [Population](population.md) for schedules). `src/population/plans.ts`.

A fixed schedule says "be in room 12 from 9:00 to 10:00", the same for everyone. A plan says "home
until it's time to go; coffee on the way, most days; at work around 9:00, give or take ten
minutes". Compiling it draws today's times, skips what won't happen today, and works backwards
from appointments: to be at work at 8:56 after a 9-minute walk, with a coffee on the way, leave
home in time for both. People aren't late by design; they're late when something holds them up.

```ts
import { compilePlan, straightTravel, type PlanDef } from '../src/population/plans';

const plan: PlanDef = {
  steps: [
    { activity: { place: 'home', mode: 'wander' }, label: 'at home' },
    { activity: { place: 'cafe', mode: 'stand', slot: 'counter' }, chance: 0.3, stay: [40, 90], label: 'ordering' },
    { activity: { place: 'office', mode: 'seat', slot: 12 }, at: hm(8, 55), flex: 600, label: 'at work' },
  ],
  until: hm(12, 0),
};
const schedule = compilePlan(plan, { start: hm(7, 30), travel: straightTravel(map, record.speed), depart: 25, rng });
record.schedule = schedule;
record.plan = plan; // kept for the inspector and for replanning
```

## Steps

| Field | Meaning |
|---|---|
| `activity` | What to do there (a schedule activity: seat, stand, wander) |
| `at` | An appointment: when to be there (s since midnight) |
| `flex` | Give on `at`, a standard deviation (s); drawn times stay within twice it |
| `stay` | How long to stay, `[min, max]` s (a step without one stays 30 s) |
| `chance` | Chance of doing the step today (default 1) |
| `departs` | The step can only be left at set times: `{ first, every, spread? }` (below) |
| `leaveAt` | Leave at this time (s), as the person has learnt to ([Departure times](departure.md)), instead of working back from the next appointment (below). On the step they set off from towards an appointment (the first, or an appointment with another after it) |

## How it's placed

- Steps between two appointments are placed **backwards** from the later one: the walk and the
  person's usual delay getting going before it, their stay before that, and so on back to the
  earlier appointment, which ends when they must leave.
- If there isn't time for them, they go **forwards** from the earlier appointment instead, and the
  person arrives late.
- A step with `leaveAt` ends then (or at the first set departure after it), however that turns
  out: the steps up to the next appointment follow on, and the person arrives when they arrive,
  early or late. Nothing is moved earlier to make it.
- Steps after the last appointment follow on, each after its stay and the walk.
- The last step lasts until the plan's `until`.

## Leaving at set times

A train or a bus lets its passengers off every `every` seconds from `first`. A step with
`departs` ends on one of those: the last that still gets the person where they're going on time
(the steps in between move earlier by as much), or, running late, the next. Then `spread`
seconds more, drawn between the two (off the train and up from the platform, by where they were
in it). So the people off one train arrive together, in a wave, and the waves are `every`
seconds apart.

```ts
const train = { first: hm(7, 30, 20), every: 150, spread: [5, 50] };
{ steps: [{ activity: at('platform', 'wander'), departs: train }, coffee, work], until }
```

`straightTravel(map, speed)` estimates walking times from the straight line between places'
entries, times 1.3 for streets bending round blocks; good enough to leave on time, while the walk
itself follows the real route.

## Measured

| | |
|---|---|
| A plan with work at 9:00, flex 300 s, coffee half the time, 400 draws | arrivals averaging 9:00 within 40 s, spread 200 to 330 s, never beyond 600 s; coffee on 40 to 60%; home left after 8:20 |
| 458 people with plans in a 200 m district | 380 desks filled; everyone settled by 9:25 |

## Limits

- Plans are compiled once, at the start: nobody replans when something goes wrong yet. When to
  leave can be learnt across days instead: see [Departure times](departure.md).
- No choice between ways of travelling (walk, drive, train) yet.
