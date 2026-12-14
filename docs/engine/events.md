# Events: the director, scripts, confrontations and crowds

Ordinary life (schedules, crowds, reactions to someone in the way) runs by itself. **Events**
are the situations a world is built to show: an argument, someone blocking a stairwell, a fight.
The engine provides the machinery that events share: something that decides when they happen
and who is in them (the **director**), a way to write what happens step by step (**scripts**,
using the **natives**), a model of a **confrontation** between someone with authority and
someone they've told to do something, a model of the **audience** that notices it, a model of
a **scuffle** between two people, the **spectator** crowd a scuffle draws, and **rumours** that
carry what happened on, changing as they go.

An event script only says who walks where and who says what. How the people in it choose their
moves is the models'; how everyone else reacts is the audience's or the spectators', and the
[reaction system](reactions.md)'s.

## The director

`sim.director` (`src/events/director.ts`). A scenario gives it event types:

```ts
// In ScenarioInstance:
eventTypes: [argumentInRoom, argumentInCorridor],
director: { auto: true, maxRunning: 2 },
moments: [{ label: 'Argument (09:55)', time: hm(9, 55), event: 'argument-room' }],
```

```ts
const argumentInRoom: EventType<{ authority: number; subject: number }> = {
  id: 'argument-room',
  label: 'Argument',
  rate: 0.6,                      // starts per hour of world time, on its own, while allowed
  window: (t) => t > hm(10, 0) && t < hm(12, 0), // when it may happen on its own
  maxPerDay: 4,
  minGap: 1200,                   // s between two of them
  maxSeconds: 3600,               // then stopped, everyone released
  feed: false,                    // true: a line in the feed when it ends, if it played out
  cast(w, ctx) { /* pick people (not ctx.reserved), or null if it can't happen now */ },
  members: (c) => [c.authority, c.subject],
  *script(w, run, c) { /* play it out with bodies (below); return the outcome */ },
  resolve(w, run, c) { /* away from the viewer: just the outcome and its consequences */ },
};
```

What it does:

- **Starting.** On request (`sim.startEvent(id, request?, { show?, certainty? })`, a moment's `event`), or on its own:
  every `checkEvery` (5 s) it rolls each type whose window is open and whose pacing allows it,
  as a Poisson process at `rate` per hour, up to `maxRunning` at once. A request that can't be
  cast at that instant (just after a jump, people are still sitting down) is retried for 90 s.
- **Casting.** The type's `cast` picks the people, preferring those near `w.viewer` (the
  player) so events happen where they're seen. People already in an event are reserved: nobody
  is in two at once.
- **Live or abstract.** If everyone cast has a body (they're near the player; see
  [population LOD](lod.md)), the event plays out with its script. If not, and the type has
  `resolve`, it is settled abstractly: the outcome and what people remember, without anyone
  moving. Otherwise it doesn't happen.
- **Running.** Scripts are stepped every tick. An event stops when its script returns, after
  `maxSeconds`, or if someone in it loses their body (`interrupted`; with the rule below this
  shouldn't happen); `sim.jump` stops them all. At the end everyone it held goes back to their
  schedule.
- **Kept together.** Once it is playing out with bodies, it keeps them till it's over, wherever
  the viewer goes: its cast, and anyone the script involves (`run.involve(r)`: a helper, someone
  fetched), never lose their bodies, and everyone within 18 m of its **scene** on its floor has
  a body, as if someone stood there (see [population LOD](lod.md#events-scenes)). The scene is
  the middle of the cast, or wherever the script puts it (`run.setScene(x, y, z)`: where a crowd
  gathers, say). `sim.director.scenes()` lists them.
- **Shown.** Asked for with `show` (the `jump` message does this for a moment's `event`), the
  viewer is taken to watch it: until it's cast, everyone has a body, as with no viewer, so it is
  cast as it would be anywhere; once it's under way, the simulation picks a clear spot in the
  front row, 2.8 m from its scene if there's room (any further and a crowd gathers in front: all
  you see is backs), up to 9 m, on its floor, in the same room or with a clear line along the
  passage (past no shut door), not on top of anyone; if the crowd has taken every spot that near,
  further back (to 15 m), then squeezed in among them. It sends it with the next snapshot
  (`show`); the main thread moves the player there, facing it. Scenario events with a `scene` are shown at once.
- **The log.** `sim.director.log`: per event, its type, start and end, live or abstract, cast,
  stages (time and label), notes and outcome. The engine panel's **Event** line shows the
  latest one as it goes.
- **Determinism.** The director has its own random stream and every event gets one of its own
  (`run.rng`), so the same seed starts the same events with the same casts and outcomes; tested
  by replaying an event and comparing logs and state hashes.

## Certainty: what can stop an event

Every event has a **certainty**, from its type (`certainty`, default `preventable`) or the
request (`sim.startEvent(id, request, { certainty })`, a moment's `certainty`):

| Certainty | Before it happens | Casting | Use it for |
|---|---|---|---|
| `fixed` | nothing prevents it | kept trying for `persist` (10 min), the cast given bodies if they have none; may start at set times every day (`times`) | something scripted that always happens: a blockage the world then has to deal with |
| `preventable` | the world may prevent it (someone with authority notices), and it may fizzle out | tried once (a request: 90 s) | things as they'd really go |
| `forced` | the world tries, and fails: each attempt is a **near miss**, logged, and the script must get there | as `fixed` | something that would realistically be stopped, but a game needs to happen |

How a script takes part:

```ts
*script(w, run, c) {
  // Something would stop it before it happens: may it?
  if (seen && run.prevent('someone with authority noticed')) return 'prevented';
  // (false: fixed, or forced and it hasn't happened yet. Logged as "near miss: ..."; carry on,
  //  and make it plausible: they looked over and were called away.)
  if (run.mustHappen) { /* no fizzling out: nobody backs down before the first blow */ }
  run.happened();   // the thing itself (the first blow, the doorway blocked): logged
  // From here on it runs its course: it can be stopped as usual (prevent() is true).
}
```

The world asks too: when the reaction system would move someone in an event on (someone with
authority clearing a blockage, someone asked to step aside), it checks
`sim.director.allows(r, reason, t)`; while the event can't be prevented, that person doesn't
budge, and it's a near miss. The log entry has `data.certainty`, `data.happenedAt` (seconds after
the start) and `data.nearMisses`; `sim.director.stats` counts the director's own rolls and how
many could be cast.

Simple scenario events (`ScenarioInstance.events`, see [Reactions](reactions.md#events)) only
set something up; they always happen, like `fixed` ones.

## The player

The player can take part. E (`use`) or G (`alt`) on someone does whatever their event offers;
with nothing going on, E says hello (they say hello back) and G shoves them (a `shove`
stimulus: they may shove back, see [Behaviours](behaviours.md)). The prompt says what each key
does ("E to step in · G to join in"):

```ts
const fightType: EventType<C> = {
  // ...
  player: [
    { id: 'stepIn', on: 'member', label: 'step in', key: 'use' },
    { id: 'joinIn', on: 'member', label: 'join in', key: 'alt' },
    { id: 'tell', on: 'authority', label: "tell them there's a fight", key: 'use' },
    { id: 'bring', on: 'authority', label: 'bring them to it', key: 'alt' },
  ],
  *script(w, run, c) {
    for (const act of run.takePlayerActs()) {
      // act.action: 'stepIn' ..., act.kind: 'member' | 'authority', act.record: who
    }
  },
};
```

`member` options are offered on anyone in the event, `authority` ones on anyone with authority
within 60 m of its scene who isn't in it. In a `forced` event, whatever the player does before
it has happened should be a near miss like any other (`run.prevent`). `sim.actionable()` lists
who near the player can be acted on (so E finds them in a wider cone, through a crowd),
`sim.actLabel(a)` what E and G would do; `sim.playerAct(recordId, key)` does it.

**What people think of the player** (`sim.opinionOf(r)`, -1..1, `w.changeOpinion(r, d)` in
scripts): hello raises it a little, a shove lowers it, joining a fight lowers it a lot with the
one you hit; behaviour rules read it (`opinion`) and the inspector's **Who** line says it.

**Filming**: the player's phone up (`playerFilming`, the `film` message) makes a silent
`player.film` stimulus just ahead of the camera every 2 s (people being filmed may react), and
scripts can ask `w.playerFilming()` (a fight filmed by the player sends the player's video round).

## The day's events

`sim.timeline(n)` lists the latest events, newest first: when, what, the place it happened (from
its scene), how it's going or went, its certainty and near misses, and its stages; the engine
panel shows it as **Events today**, with **Go** to be taken there (`sim.goToEvent(id)`, which
uses the same spot-finding as a shown event). `sim.whoIs(a)` is the inspector's **Who** line:
name, the temperament that stands out, friends and people they've fallen out with, what they
remember and what they've heard (and how).

## Scripts

A script is a generator (`src/events/script.ts`): it does a little, then yields what it waits
for, and is resumed when that has happened:

```ts
*script(w, run, c) {
  run.stage('instruction');
  w.approach(c.authority, c.subject, 1.0);
  // Up to 25 s to get there; false if not: the failure path.
  if (!(yield run.until(() => w.arrived(c.authority), 25))) run.stage('spoke from where they were');
  w.say(c.authority, 'instruct', c.subject);
  w.gesture(c.authority, 'point', 2.5);
  yield run.wait(2);
  return 'complied';
}
```

- `run.wait(seconds)`, `run.until(test, timeout)`: every wait has a deadline, so no script waits
  for ever, and every stage can have a failure path.
- `run.stage(label)` and `run.note(key, value)` write to the log; `run.rng` is the event's stream.
- A `try { ... } finally { ... }` in a script runs when the event is stopped early, for clean-up.
- A wait's `test` runs every tick, so it is also where per-tick work goes (stepping an audience).

## The natives

What a script (and casting) can do, `EventWorld` (`src/events/world.ts`), implemented by the
simulation. People are **record** indices.

| Group | Natives |
|---|---|
| Who and where | `hasBody`, `positionOf`, `placeOf` (the place their schedule has them in), `atSlot`, `isSeated`, `personality`, `authority`, `place`, `placeAt`, `forEachNear`, `walkableNear`, `distance`, `viewer`, `time`, `records` |
| Moving people | `goTo(r, spot, yaw)`, `approach(r, target, distance)`, `release(r)` (back to their schedule), `isHeld`, `arrived`, `face(r, x, z)`, `lookAt`, `standUp`, `sitDown` (a seated person, where they are), `slow`, `hurry(r, factor, seconds)` (run), `stagger(r, dx, dz, distance)` (knocked back by a shove: a push, a flinch, a moment to recover; someone held stays held where they were knocked to) |
| Saying and doing | `say(r, kind, to?, words?)` (a line kind from src/social/speech.ts; a scenario can supply its own words), `gesture(r, kind, seconds)` (see [Characters](characters.md#gestures)) |
| Bodies and the player | `embody(r)` (give r a body now: for something that must happen), `pushPlayer(dx, dz, distance)` (shove the player, who's pushed back about that far), `playerFilming()`, `changeOpinion(r, d)` |
| Stimuli | `emit(stimulus)` (people may react: [Behaviours](behaviours.md)), `lineOfSight(a, b)` (no wall and no shut door in the way) |
| Perception | `hears(from, to, loud)` and `hearsAt(point, to, loud)`: `'clear'`, `'muffled'` or `'no'`; `sees(r, point)` |
| Walking and passing (optional, used by [Strangers and passers-by](encounters.md)) | `velocityOf`, `setPace(r, factor)`, `trip(r, out)` (when they're due where they're going), `walking`, `settingAt`, `familiarity(a, b)`, `detailed`, `gestureOf`, `playerAt`, `playerVelocity`, `standingSpot(x, y, z, radius, out)` (a spot at a wall, out of doorways), `holdCasual(r, spot, yaw)` / `releaseCasual` / `isCasual` (a hold anything else takes over; never in a carriageway or a hidden entrance), `onCarriageway(x, y, z)` |
| Anchors and doors (optional, used by [Small moments](small-moments.md)) | `anchorNear(kinds, x, y, z, radius, out)` (a map anchor, a door or a crossing's kerb), `doorNear(x, y, z, radius, out)` (the nearest closed door, one that swings shut: its middle and the normal across it), `holdDoor(door, seconds)`, `routeThrough(r, ax, az, bx, bz, y)` (whether the rest of their route crosses that segment: a doorway; undefined where the steering can't tell) |
| Relationships and consequences | `relation(a, b)` (−1 enemies .. 1 close friends: 0 strangers, 0.5 friends in a group, unless set), `setRelation`, `contacts(r)` (who they message: their friends, or the scenario's `contacts`), `rumours` (below), `remember(r, fact, other?)`, `memoryOf(r)` |

Moving someone takes them out of their schedule (a [hold](reactions.md#holds)) until they are
released. **Hearing**: clear through the space map as for every other sound (see
[Perception](perception.md)); otherwise, through walls, **muffled** within 12 m × loudness on
the same storey (raised voices next door). **Sight**: inside a room, furniture is low, so
everyone in it sees everyone else; elsewhere a clear line not crossing any wall or shut door.

## Confrontation

`Confrontation` (`src/social/confrontation.ts`): someone with authority has told someone to do
something, in front of whoever is watching. Each round the person with authority makes a move
and the other answers; both are scored from their personalities and the situation and drawn by
softmax (as in the reaction system), and the last choices are kept for an inspector.

**Moves** (the de-escalation guidance staff are given, then the escalation steps):

| Move | When it scores | Effect |
|---|---|---|
| `instruct` | first | |
| `repeat` | patient people, early | |
| `calm` | once heated; polite people | heat down |
| `wayOut` | after a refusal; patient people | complying costs half the face |
| `privateWord` | after a refusal; polite people; more the bigger the audience | private from then on: no audience |
| `audienceAway` | a few watching | attention held down for a while; heat down |
| `warn`, `sanction` | patience worn out (refusals beyond what their patience allows); heat | heat up |
| `sendOut` | after a warning, or heated | the answer is to go, refuse, or walk off |
| `callSenior` | very heated, or many refusals; less for people with real authority | someone more senior settles it |

**Answers**: `comply`, `grudging` (complying with a muttered comment), `stall` ("Why?"),
`answerBack`, `refuse`, `stormOff`, and, when sent out, `go`. Complying scores from how hard the
move presses and the authority of who is asking, against **defiance** (low conformity,
boldness, low politeness, and earlier clashes between the two) and the **need to save face**,
which grows with the audience: `(0.3 + 0.7 · boldness) · n / (n + 6)` for `n` people watching,
none in private, half while they've been told to carry on. Answering back heats it up, doubled
in public.

**Outcomes**: `complied` (in front of everyone, perhaps given a way out), `deescalated` (settled
in a private word), `sentOut`, `stormedOff`, `senior`.

Two thousand confrontations with personalities drawn as for any record:

| Watching | Complied | De-escalated | Sent out | Walked off |
|---:|---:|---:|---:|---:|
| 0 (in private) | 91% | 8% | 1% | 0% |
| 8 | 54% | 32% | 14% | 1% |
| 15 | 43% | 40% | 17% | 1% |
| 27 (a full room) | 35% | 44% | 20% | 1% |

In private, nearly everyone backs down; in front of a crowd, fewer do and more are sent out.
`CONFRONTATION_PARAMS` holds the softmax temperature, the audience half-size (6), and the heat
steps.

## Audience

`Audience` (`src/social/audience.ts`): the people who notice something going on at a point, and
what they do. Every half second it finds who, within 14 m on its storey, sees it or hears it
(clearly or muffled), and how they take it in: seated, standing, walking past, or through a
wall. Each has an attention level that rises (0.6/s) towards what the scene deserves,
`0.2 + heat · (0.7 + 0.6 · curiosity)` (a third through a wall; much less while told to carry
on, except for the curious and unconforming), and falls slowly (0.06/s) once it calms down. What
they do, about every two seconds:

| | |
|---|---|
| Everyone paying attention (≥ 0.3) | looks at it: the head, and seated people's upper bodies |
| ≥ 0.45 | now and then whispers to a neighbour (noise) |
| Seated, ≥ 0.6, heated, curious and unconforming | a phone out (gesture) |
| Seated, very heated, bold and curious | stands up to see (until told to sit down, or it's over) |
| Walking past | slows down to look; the curious, at ≥ 0.65, stop at a social distance (3.5 m) for up to 25 s, or until told to move along |
| Through a wall | a glance at the wall, and back to work |

The script sets `heat` each step and can call `carryOn()` ("Everyone else, carry on"),
`sitDown()`, `moveAlong()` and `erupt()` (an "ooh" from those watching when it turns). It
exposes `attention` (the mean), `watching`, `noise`, `counts`, `stoodUp` and `stopped`, so an
event can feed the audience size back into the confrontation and log how it followed. `end()`
lets it wind down: attention falls, those standing sit, those stopped walk on.

## Scuffle

`Scuffle` (`src/social/scuffle.ts`): two people who've fallen out, beat by beat, as a state
machine after Glasl's later stages: **words** (shouting, squaring up), **shoving**, **fighting**
(grappling, blows), **over**. Each beat one of them (mostly in turn) chooses, by softmax:

| Move | Scores higher with |
|---|---|
| `shout`, `squareUp` | words: always about; squaring up with aggression and an audience |
| `shove` (the first ends the words) | aggression; the crowd's size and noise (it eggs them on); the longer the words go on |
| `grapple`, `punch` | aggression, the crowd |
| `backOff` | low aggression; tiredness after a while of fighting; being held back; less in front of a crowd |
| `pursue` (the other backed off) | aggression, the crowd; not when held back |

**Aggression** is `0.4 · boldness + 0.25 · (1 − patience) + 0.15 · (1 − politeness) + 0.35 ·
hostility`. **The crowd**: `watching / (watching + 8)` and its noise raise every escalation
("most will not swing without spectators") and make backing off cost more. **Held back** (0..1
each, set by the script when a friend or someone with authority has hold of one) makes backing off likelier
and escalating less. It ends when both back off, when one backs off twice without being chased,
or when the script `separate`s them. It records who threw the first shove (`starter`), for the
rumours. In 400 random pairs, more come to blows in front of 40 people than in private, and being
held back makes backing off a third likelier or more (`tests/fights.test.ts`).

## Spectators

`Spectators` (`src/social/spectators.ts`): the crowd a scene draws (a fight), and what each of
them does about it. The script sets `intensity` (0..1) and `authorityHere`, moves the `focus`
with the scene, and steps it every tick.

- **Noticing** (Milgram, Bickman and Berkowitz 1969). Everyone within `range` (15 m) on its
  storey who can see it, or hear it clearly, decides **once** whether to look and whether to
  stop. The chances follow Milgram's figures in the number already watching, saturating
  (`lookFew` 42% with one watching, towards `lookMany` 86%; stopping `stopFew` 4% towards
  `stopMany` 40%, half way at `proofHalf` = 5 more), raised by how arresting it is
  (`salienceLook`, `salienceStop` times `intensity`) and by curiosity. Looking but not stopping
  is rubbernecking: a look, a slower step. Every decision is kept (`notices`) with how many were
  watching.
- **Joining** (Granovetter's thresholds). `attract(w, people)` tells people about it (they heard
  "FIGHT!", a friend messaged them). Each comes once the number watching reaches their own
  threshold, `35 · (1 − curiosity) · (0.4 + 0.6 · conformity) · (1 − 0.5 · boldness)`: a few
  instigators at once, the incurious conformist only for a big one. Coming, they run (`hurry`).
- **The ring.** Each takes a spot at their own viewing distance (`near` 1.6 m for the boldest
  and most curious to `far` 4.2 m), at the angle they came from if it's free, `spacing` (0.62
  m) from the others, on walkable floor, preferring a clear view (people between them and it
  count against a spot, more for those at the front or filming). In a corridor the walls leave
  only the floor along it, so the ring becomes a plug. When the scene moves more than 0.8 m,
  everyone re-places round it. The viewer, within `far` + 2 m of it, counts as one of the front
  row: nobody takes a spot on them, and spots between them and the scene count heavily against
  (a crowd lets the person at the front see; so does a game camera).
- **The ladder**, by softmax with hysteresis every 1.2–2.6 s: `watch` from the rim; `front`
  (push to the front: the bold, the worked up); `film` (phone up: the unconforming and curious);
  `chant` (egging them on: only once enough others are, by each one's own threshold);
  `side` (friends of one of them, behind them); `intervene` (step in: friends most, the bold and
  decent sometimes, more likely the bigger the crowd, as Philpot et al. found; only once it has
  got physical); `fetch` (run for someone with authority: the rule-minded and uneasy, once it
  has got physical, two at most); `leave` (bored, uneasy, been there a while, at the back).
  `takeInterveners()` and `takeFetchers()` hand those to the script.
- **Arousal** rises towards the scene's intensity and the arousal of the people within 3 m
  (contagion), faster than it falls, and drops with someone with authority there.
- **Authority.** `openLane(w, from)` lets someone through: those in the way step round the ring
  away from the lane, filmers mostly last. `disperse(w, by)` sends everyone off over the next
  seconds: the nearest to `by` and the conforming and polite first, the worked up later, those
  filming last (8–20 s more). `end(w)` lets it drift off by itself.
- **Noise** (0..1): from the chanters and the size of the crowd, for the script (louder scenes
  carry further and egg the scuffle on).

Measured over five fights during a scheduled change-over, everyone on the move (all the noticing
decisions pooled):

| Already watching | Decisions | Looked | Stopped |
|---|---:|---:|---:|
| 0–1 | 102 | 48% | 10% |
| 2–4 | 37 | 65% | 30% |
| 5–9 | 60 | 67% | 35% |
| 10–19 | 74 | 80% | 28% |
| 20 or more | 173 | 88% | 36% |
| *Milgram et al., 1 → 15 starers* | | *42% → 86%* | *4% → 40%* |

Rising and levelling off, as in Milgram's street; looking starts higher, because a fight is far
more arresting than people staring at a window. Stopping levels off at about a third from five
watching on (the dip at 10–19 is within the noise of 60 to 170 decisions a bin).

## Rumours

`sim.rumours` (`src/social/rumours.ts`, also `w.rumours`): what's going round. A rumour is about
something that happened, with a disputed detail (`versions`: who started it) and the `truth`.

- **Seeing it**: `saw(r, id)`: reliability 0.9, and 12% get the detail wrong (it was quick).
- **Word of mouth**: every 2 s, each person who knows has a 12% chance of telling someone within
  1.5 m who doesn't (on foot or standing, not seated).
- **Phones**: `phone(r, id)` tells all of r's contacts at once, wherever they are.
- **The video**: `filmed(r, id)`; whoever has it forwards it to their contacts now and then
  (30% every 2 minutes), so it goes much further than word of mouth, and is believed surely
  (0.95), with the true detail.
- **Drift**: each retelling keeps 80% of the teller's reliability (85% by message), and flips
  the detail with chance `0.04 + 0.3 · (1 − reliability)`, so people end up believing different
  versions; the truth usually stays the commoner one.
- `belief(r, id)` and `stats(id)` (how many know, by version, by how they heard).

## Measured

A confrontation script built on these (an argument over a phone in a seated room of 28, five
runs; and the same in a corridor at a break, three runs):

| | |
|---|---|
| Outcomes, seated room | settled in a private word 3, sent out 1, complied 1 |
| Rounds | 1 to 6; sent out after 54 s at the longest |
| Attention of those watching | about 0.3 as the person with authority walks over, 0.45–0.6 at the height of it, under 0.1 within a minute of the end |
| Afterwards | everyone back at their seat (but the person sent out), the person with authority back at their post |
| Corridor | 24 to 76 people walking past noticed; settled within 35 s |
| Same seed twice | the same cast, stages, outcome and state hash |

A fight script built on the scuffle, the spectators and rumours (asked for: the two likeliest to
come to blows in a busy corridor during a scheduled change-over, five runs; arranged in advance
in an open yard during a scheduled break, three):

| | |
|---|---|
| How they went, corridor | stopped by staff after a shove, stopped by staff after a fight (twice), one backed off after a fight, both backed off in the words |
| Crowd at its peak, when it got physical | 85–107 watching, 21–28 filming, 12–28 chanting |
| Stepping in | someone stepped in or ran for help in every one that got physical (2 to 7 people) |
| Staff | coming 16–27 s after it started; the crowd sent away first, then the two separated 6–10 s later |
| Afterwards | a minute on, nobody left standing about; one to the office, one to be looked at, when staff stopped it |
| Word | 620–760 knew within a few minutes of the ones that got physical (messages from the crowd), about 100 of the one that didn't; about a quarter believed the wrong one started it |
| Arranged | 66–71 heard in advance; a crowd waited; twice prevented (someone with authority noticed the gathering), once it went ahead and friends pulled them apart |
| Watched from outside, as in the browser | every event moment is cast, the viewer is taken to it, and it isn't taken apart when the viewer walks off (`watching.test.ts`) |

The ordinary day is unchanged: with no event running, the 930-person scheduled change-over's anomaly
census is identical, run for run, to the build before the director (and before the fights).

## Limits

- Two models of conflict (a confrontation with authority; a scuffle between two). Group fights
  (friends joining in) and weapons aren't modelled.
- Shoves are a push and a flinch, not an active ragdoll: nobody falls over.
- `callSenior` settles the outcome but nobody comes yet: no recasting mid-event, and the person
  sent for isn't chosen.
- If someone in an event loses their body anyway, the event stops (`interrupted`) rather than
  recasting or settling the rest abstractly.
- Being shown an event moves the player there without asking; there's no "watch from here".
- Abstract events record outcomes and memories but have no knock-on effects yet (someone sent
  out abstractly is still in their seat).
- Memories are kept but only one thing reads them so far: earlier clashes between the same two
  people make the next one more defiant.
- Gestures move the arms; there are no hands or faces.
