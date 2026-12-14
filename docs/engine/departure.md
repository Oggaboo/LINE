# Departure times

When to leave, learnt from the mornings before. `src/population/departure.ts`.

A [plan](plans.md) works backwards from an appointment: to be at work at 9:00 after a 10-minute
walk, leave at 8:50. That's right when the way takes as long every time. When it doesn't (a
queue at a junction at the peak, a wait at a crossing, the train you can make), leaving at 8:50
gets you there late, and people learn to leave earlier. How much earlier depends on what
everyone else does: if everyone leaves earlier, the queue just moves earlier.

## The model

Someone due somewhere at a set time weighs what each time they could leave would cost them:

| | Each minute costs |
|---|---|
| on the way | α (1) |
| arriving early | β (0.61) |
| arriving late | γ (2.4) |

These ratios are from Small 1982 (*Am Econ Rev* 72:467), estimated on commuters' choices.
Being early costs about half as much as time on the way; being late costs more than twice as
much. `tripCost(depart, travel, due)` gives the cost of one trip, in minutes on the way.

Small also estimated a fixed cost for being late at all, on top of γ a minute; it makes people
leave a margin and cuts the share late. `lateAtAll` (in minutes on the way) adds it to any late
arrival. It is 0 by default, and the bottleneck results below are without it, until its value
and units are checked against the paper.

Nobody knows in advance how long the way will take. Each person remembers the few departure
times they've tried (`remember`, 4) and what each cost them: the mean of its mornings while
there are fewer than 1 / `learn` of them, then the recent ones more (`learn` 1, the default: only
the last morning). Most days they leave
at one of those, cheaper ones more often (a logit, scale `noise` minutes). Some days
(`explore`, 30%) they try a new time within `spread` (20 min) of their cheapest. This is how
MATSim's agents learn: a few remembered plans with scores, and a share trying something new.

```ts
import { Departures, tripCost } from './population/departure';

const leave = new Departures(people.length);
// Each morning, before anyone sets off:
for (const [i, p] of people.entries()) p.leaveAt = leave.choose(i, p.due - p.usualTrip, rng);
// When each one arrives:
leave.report(i, arrivedAt - p.leaveAt, p.due);
```

`choose(i, first, rng)` returns `first` until the person has a morning behind them. To make a
plan leave then, put it on the step they set off from as `leaveAt` ([Plans](plans.md)).
`remembered(i)` lists their remembered times with costs, cheapest first (for an inspector).

## Days nobody plays

Settling takes tens of mornings (below), so a world plays them cheaply before the one that's
watched. When one person's trip doesn't depend on anyone else's (nobody queues behind anyone),
`settleDays` does it: each morning everyone chooses, travels and remembers.

```ts
import { Departures, settleDays } from './population/departure';

const leave = new Departures(people.length, { learn: 0.1 });
settleDays(leave, 150, {
  first: (i) => people[i].due - people[i].usualTrip,
  due: (i) => people[i].due,
  // How long the way takes leaving at `t`, drawn afresh each morning (any wait to board included).
  trip: (i, t, rng) => tripTime(people[i], t, rng),
}, rng);
// On the morning that's watched, each at their cheapest remembered time:
for (const [i, p] of people.entries()) p.plan.steps[0].leaveAt = leave.best(i);
```

`best(i)` takes only times tried more than once, if there are any: when the trip varies by
minutes, one lucky morning makes a time look cheap. With that and `learn` 1 (only the last
morning counting), the cheapest remembered time is usually just the luckiest; a mean over
mornings (`learn` 0.1) fixes it. A shared bottleneck needs its own morning instead
(`pointQueue`, as the bottleneck test does): there, everyone's trip depends on when everyone
else leaves.

Tested on 500 people with a 9 to 11 minute walk and up to 2 minutes more at a crossing, due at
9:00, against the best each could do leaving at one time every day (scanned): after 150 cheap
mornings, on the day that counts, within 6% of that best and late as often (about 20%, β / (β
+ γ)); with a 5 minute cost for being late at all, within 8%, and late under 6% of the time
(the best: under 1%).

## The bottleneck: the known answer

At a single bottleneck that lets `s` people through a second, with `N` people all due at the
same time, the settled morning is known in closed form (Vickrey 1969, *Am Econ Rev* 59:251;
Arnott, de Palma and Lindsey 1990, *J Urban Econ* 27:111). It's settled when nobody can do
better by leaving at another time:

- people who arrive early leave at `s α / (α − β)` a second, faster than the bottleneck lets
  them through, so a queue builds;
- people who arrive late leave at `s α / (α + γ)` a second, slower, so it drains;
- the peak lasts `N / s`; the share late is `β / (β + γ)` (20%);
- everyone's cost is the same: `β γ / (β + γ) × N / s`.

`bottleneckEquilibrium(n, capacity)` returns these. `pointQueue(departs, capacity, freeFlow)`
plays one day at the bottleneck: how long each person's trip took, and the trip anyone leaving
at any time would have had. A day for 3,000 people takes about a millisecond.

## Measured

3,000 people due at 9:00, 30 a minute through the bottleneck, 10 minutes on the way with
nobody about (closed form: 48.6 min each, 20.3% late, leaving at 1.28 and 0.147 a second):

| | |
|---|---|
| Day 0 (everyone leaves as if the road were empty) | a queue 100 min long; nearly everyone late |
| Days 100 to 149, two seeds | 45.7 min each (43 to 47 from day to day), 20% late, leaving at 1.16 and 0.155 a second |
| How far each person's departure moves from one day to the next | about 8.5 min on average |
| Settling | about 60 to 120 days, depending on `explore` and `spread`; still 55 to 90 min each after 40 |

The cost settles a little under the closed form: people's own noise keeps the queue a little
shorter than it would be if everyone chose exactly.

## Why not learn from a shared picture

A faster way to learn: everyone remembers the same picture of yesterday (how long leaving at
each time took, as from the traffic news) and some reconsider each day. At the bottleneck this
doesn't settle. Everyone reads the same day and moves together, and the morning swings with a
period of 15 to 20 days. Adding an indifference band (only move if the gain beats a few minutes,
after Mahmassani and Chang 1986), slower memory, or mixing shared tips with people's own
remembered times doesn't stop it. Learning only from your own mornings does. So the engine
settles people by playing cheap days (with `pointQueue` or a world's own cheap day) before the
morning that's watched, rather than by learning faster.

## Limits

- One appointment a person. The cost has no value for the time of the activity itself (being
  home longer, for instance).
- No shared information yet (traffic news, a neighbour's tip). It would need to be personal,
  not one picture for everyone; see above.
- Nobody changes route, or how they travel, from what a morning cost them. Only when they leave
  changes.
