# Reactions

How people respond when someone stands in their way: a group chatting in a doorway, someone
waiting in the middle of a corridor, the player standing on a staircase. Nothing is scripted.
Each person who is held up looks at what's holding them up and chooses what to do, from their
own personality and how annoyed they are; the people in the way answer; and someone with
authority who sees or hears the backup comes over and moves them on.

The code is in `src/social/`: `reactions.ts` (the reaction system) and `speech.ts` (what
people say). The simulation runs it every tick (`sim.reactions`).

## Who reacts

Someone reacts once they have been **held up** (walking at under half their speed with
somewhere to go) for 1.5 s. They look at the person in front of them in their way (the crowd
core keeps this: `frontOfAgent`):

- someone **standing still** with nowhere to go, within 1.5 m: that person is in the way;
- someone **held up too**: a queue; they follow it forward, up to 25 people deep, to whoever
  is standing at its head;
- the **player**, standing still: the player is in the way.

The person in front is whoever is in their lane (the crowd core's step-space lane); failing
that, someone standing still within a metre whose body is across their way, half in a gap
they're trying to get through (wedged between a group and a door jamb, say). And once someone
has been found in the way, they still are while the one held up is still held up and they're
still standing within 1.5 m: the look ahead wobbles as people try to get round, and without
this, someone wedged beside a group saw them only part of the time, never got annoyed, and
waited politely for good.

If the queue ends in people who are moving, it's an ordinary jam and nobody reacts: the crowd
core's own handling (step space, squeezing after a stall) deals with it.

## The ladder

Every 1 to 2.5 s (each person on their own clock), a held-up person scores each option and
picks one.

| Option | Who goes for it | Scored (0..1 inputs) |
|---|---|---|
| **Wait** | patient people; anyone further back (they can't see why) | 0.35 + 0.3·patience − 0.5·annoyance, + 0.25 if not at the front |
| **Ask** ("Excuse me") | at the front only; polite people first; less each time it got nowhere (at most 3 asks, 4 s apart) | 0.3 + 0.35·politeness + 0.1·boldness − 0.15·asks so far |
| **Squeeze past** | at the front, past an obstruction; bold or annoyed people; polite people ask first | 0.05 + 0.4·boldness + 0.35·annoyance, + 0.15 once they've asked, else − 0.25·politeness |
| **Complain** | once annoyance is over 0.3; at most every 7 s | 0.7·annoyance + 0.2·boldness − 0.25·politeness − 0.1 |
| **Go another way** | when there is one (another staircase for this trip); more so further back | 0.05 + 0.45·annoyance + 0.04·depth (to 8) + 0.15·(1 − conformity) |
| **Fetch someone** | once the obstruction has held people up for 20 s, nobody has gone yet, and someone with authority is free within 30 m on the storey; the polite more than the bold | 0.6·annoyance + 0.3·politeness − 0.25·boldness − 0.1 + 0.35·(how long it has gone on, up to a minute) |

The choice is a **softmax** over the scores (temperature 0.1), so two similar people don't do
the same thing, with a **hysteresis** bonus (+0.12) for the option they're already on, so
nobody flickers between waiting and asking.

**Annoyance** (0..1) grows while someone is held up by a person in the way: 0.025 a second for
someone of middling patience, faster for the impatient (× (1.5 − patience)), and fades at 0.02 a
second once they're moving.

What each option does:

- **Ask:** says "Excuse me." (louder the second time, "Excuse me!"); the person asked answers
  after 0.4 to 1.4 s.
- **Squeeze past:** shoulders turned for 3 s (`squeezePast`; see [Crowd](crowd.md#squeezing-past)).
- **Complain:** "Oh, come on." at whoever is in the way; "What's the hold-up?" further back.
  Complaints are heard further than asking, and draw looks.
- **Go another way:** reconsiders the route at once, with the blocked staircase counted against
  (see [Navigation](navigation.md#choosing-between-staircases)); "I'll go round," sometimes.
- **Fetch someone:** "I'll go and get someone." They leave what they're doing and walk up to the
  nearest free person with authority (following them if they move about), tell them ("Someone's
  blocking the way back there. Can you come?"), and go back to their own business; that person
  comes over as below. The errand ends early if someone with authority is already on the way, or
  the obstruction is over (nobody held up behind it for 30 s: a queue that comes and goes
  doesn't count), or after 90 s. It always ends then, even for someone an event has cast
  (`Reactions.isFetching(agent, head?)` says who is still on one).

## Obstructions and ordinary standing

Squeezing past and fetching someone with authority are only for an **obstruction**: people
held at a spot (`sim.hold`, below), absorbed in what they're doing, or the player. Someone an
event has sent somewhere and who isn't there yet (being walked to an office, say) is just
someone walking: nobody asks them to move, and nobody with authority sends them back to their
schedule. People who
are just standing where they stand (waiting to go into a room, at their post) still get asked
and answer, but they shift where they are and the crowd sorts out the rest. Stepping aside into
a corner or a doorway only moves the obstruction somewhere worse, and changing how ordinary
crowds move to get past ordinary waiting people made them measurably worse.

## Answers

Someone asked to move decides by their own temperament and who's asking:

  p(make room) = 0.25 + 0.45·politeness − 0.3·boldness + 0.5·asker's authority
                 + 0.12 per ask after the first − 0.2 if absorbed (held) + 0.1·conformity

clamped to 0.05..0.95. If they don't, they look at the asker and carry on. If they do:

- **held** people step 0.7 m aside, away from the asker's line, onto walkable floor ("Oh,
  sorry." or, from the less polite, "Alright, alright."), and **drift back** into the way 10 to
  25 s later if they're still held: absorbed in their conversation, they don't stay out of the
  way for long;
- anyone else answers and stays put (see above).

## Someone with authority

Records with `authority` above 0 step in. A **backup** is four or more people held up behind
the same obstruction (people standing within 3 m of each other count as one) for 8 s. Someone
with authority who is free (settled at their place, not on an errand) and on the same storey
comes over if they:

- **see** it: a clear line of sight within 15 m to the people in the way, or to anyone in the
  queue behind them; or
- **hear** it: a backup is noisy (talking, complaining, calling to friends ahead), at loudness
  0.3 + 0.04 per person held up + 0.3 × their mean annoyance, up to 0.9 (a shout is 1), heard
  through the space map like any sound ([Perception](perception.md#hearing)); or a complaint in
  the last 10 s.

Or someone in the queue fetches them (above). They walk over (an errand: they come back
afterwards), stop just short of the people in the way on the queue's side, and tell them to move ("You're blocking the way. Move along,
please."). Everyone in the way there does: the person spoken to, people held within 3 m of
them, and their friends held within 8 m (a group is told as a group, even if the crowd has
spread them out), after 0.6 to 2 s, the bold taking up to 2.5 s longer ("OK, OK."). Held people are released back to their schedules. If the player is the one
in the way, they're told ("You're in the way. Move, please.") and that's all anyone can do.
Nobody is sent to the same spot again for 30 s; nobody is sent to move people who aren't an
obstruction (staff at their post, people waiting).

## Holds

An event takes someone out of their schedule to stand somewhere:

```ts
sim.hold(r, { x, y, z }, yaw);   // walk there and stand, solid, facing yaw
sim.isHeld(r);
sim.release(r);                   // back to their schedule at once
```

A held record walks to the spot and stands there pinned (people go round it, or ask it to
move). If it's held up within 1 m of the spot for 3 s, it stops where it is, as friends stop
where they meet. Its schedule carries on underneath: the bell still goes, its seat stays
reserved, and when released it sets off for wherever its current block says, late. Losing its
body (population LOD) releases it.

## Events

A scenario can set up situations by name, started from a moment in the clock controls:

```ts
// In ScenarioInstance:
moments: [{ label: 'Crowded doorway (09:39)', time: hm(9, 39), event: 'crowded-door' }],
events: {
  'crowded-door': () => ({
    start(host) { /* pick who: host.records, host.positionOf(r, out), host.rng */ },
    step(host) { /* host.hold(r, spot, yaw), host.release(r), host.time; false when over */ return true; },
  }),
},
```

`sim.startEvent(id)` starts one now (the `jump` message does it with the moment's `event`, and
takes the viewer to its `scene`, if it has one, with a `label` for the engine panel). An
event only arranges people; everything else is the reaction system's. `sim.jump` ends running
events. For events with a cast, stages, failure paths and an outcome, the director and scripts
are the fuller way: see [Events](events.md).

## Speech

`sim.say(agent, kind, to)` says a line: picks the words for its kind from `sim.lines` (replace
it to give a world its own voice), adds it to `sim.speech` (the last 2,000 lines), sends it to
the renderer as a speech bubble, and makes it a sound. The person it's said to looks round; so
does anyone in earshot of a line at 0.4 or louder.

| Kind | Loudness | e.g. |
|---|---:|---|
| `ask` / `askAgain` | 0.25 / 0.4 | "Excuse me." / "Excuse me!" |
| `complain` / `queueComplain` | 0.45 | "Oh, come on." / "What's the hold-up?" |
| `giveWay` / `grudging` | 0.2 / 0.25 | "Oh, sorry." / "Alright, alright." |
| `order` / `orderPlayer` | 0.8 | "You're blocking the way. Move along, please." |
| `comply` | 0.25 | "OK, OK." |
| `goRound` | 0.15 | "Forget it, I'll go round." |
| `pushThrough` | 0.3 | "Excuse me!" (pushing through a jam: see [Crowd](crowd.md#pushing-through)) |
| `greet` | 0.25 | "Alright?" (E on someone with nothing else to do about them) |
| `remark` / `yell` | 0.4 / 0.85 | a behaviour's own words, said or shouted ([Behaviours](behaviours.md)) |

Bubbles show over the speaker for 2.2 s plus 45 ms a character, within 22 m of the camera and
roughly on its storey; loud lines in bold, quiet ones in italics.

**Courtesies** (`COURTESY`: `ask`, `askAgain`, `giveWay`, `grudging`, `pushThrough`, `comply`)
are said all the time in a crowd and voiced now and then: one within `SPEECH_PARAMS.courtesyRadius`
(6 m) of another voiced in the last `courtesyGap` (4 s), or by someone who voiced one in the last
`courtesySelf` (8 s), is still said (it's in `sim.speech`, marked `quiet`, and whoever it's said
to reacts) but makes no bubble. A knot of people squeezing past says "excuse me" once, not ten
times: a play-through of a busy day had 140 lines a minute, over half of them "excuse me".

## Personality and authority

```ts
interface NpcRecord {
  personality?: Partial<Personality>;   // patience, boldness, politeness, curiosity, conformity (0..1)
  authority?: number;                   // 0..1: how readily others do what they say
}
```

Traits left out are drawn from the record id (the mean of two uniform draws, so most people are
middling), the same every run: `personalityOf(record)`.

## The inspector

For any NPC, what they last made of being held up:

```ts
sim.inspect(agent)   // { t, heldBy, depth, held, annoyance, options: [{ option, score, p }], chosen }
sim.describe(agent)  // "2 back in a queue behind someone standing, 6 s · annoyed 15% · wait 71% · otherWay 18% · complain 11% → wait"
```

The engine panel's **Thinking** line shows `describe` for the NPC under the crosshair (within
10 m). Someone complaining at whoever is in front of them is also annoyed with them
([Annoyance](agitation.md)). `sim.reactions.stats` counts asks, squeezes, complaints, other ways taken, room made,
asks ignored, orders, people sent and people who complied; `sim.reactions.backupList()` lists
the current backups.

## Measured

`tests/reactions.test.ts`, a two-storey building where 64 people swap floors through one
stairwell door, with someone on duty in the ground-floor corridor:

- Three people standing chatting in the doorway (two in it, one just behind, so only someone
  squeezing past gets through): the queue asks them to move (and they mostly don't: they're
  absorbed), the person on duty comes over and tells them to, they go, and everyone, them
  included, is seated within five minutes.
- The same with the person on duty in a room at the far end, out of sight and earshot: someone
  in the queue goes and fetches them, and they come and move the three on.
- Three standing in the corridor in front of the door, nobody on duty: they stay, and the other
  61 get past them. It takes a while: the gaps between them and the door jambs are a few
  centimetres narrower than a person, so only someone squeezing past gets through. Over eight
  runs, 97% are seated after five minutes and 99.6% after ten (78% and 96% before the fixes for
  [lost corners](crowd.md#lost-corners), the look ahead above and
  [pushing through](crowd.md#pushing-through)). The odd one is still squeezing through at fifteen;
  the test checks nobody is stuck for good (held up a minute on end).
- The player standing in the doorway for two minutes: people say "Excuse me" to the player,
  squeeze past with shoulders turned, and the person on duty tells the player to move; once the
  player walks off, everyone is seated within five minutes.
- Every choice's probabilities add to 1; the same seed says the same things at the same times.

In a crowd of 900 changing rooms, with nobody in the way on purpose, people ask about a hundred
times; how the crowd moves is unchanged (the anomaly census of eight runs stays within its
run-to-run spread).

## Parameters

`REACTION_PARAMS` in `src/social/reactions.ts`.

| Parameter | Default | Meaning |
|---|---:|---|
| `thinkMin`, `thinkMax` | 1, 2.5 | Seconds between a held-up person's choices |
| `heldAfter` | 1.5 | Held up this long before reacting |
| `blockRange` | 1.5 | Someone standing still this close ahead is in the way (m) |
| `maxDepth` | 25 | How far back a queue is followed |
| `temperature`, `stick` | 0.1, 0.12 | Softmax temperature; bonus for the current option |
| `annoyRate`, `annoyFall` | 0.025, 0.02 | Annoyance per second held up (middling patience); fall per second moving |
| `askEvery`, `complainEvery` | 4, 7 | Least seconds between one person's asks; complaints |
| `squeezeSeconds` | 3 | How long a squeeze lasts |
| `makeRoom`, `driftBack` | 0.7, [10, 25] | How far held people step aside (m); when they drift back (s) |
| `backupPeople`, `backupSeconds` | 4, 8 | What counts as a backup |
| `seeRange` | 15 | Someone with authority sees a backup this far (m) |
| `noiseBase`, `noisePerPerson`, `noiseAnnoyed`, `noiseMax` | 0.3, 0.04, 0.3, 0.9 | How loud a backup is |
| `backupCooldown` | 30 | No second trip to the same spot for this long (s) |
| `fetchAfter`, `fetchAnnoyance`, `fetchRange` | 20, 0, 30 | Fetching help: once an obstruction has lasted this long (s), from this annoyed, someone with authority within this distance (m) |

## Limits

- Only the blocked way so far (fetching help included). The other rungs of a fuller ladder
  (stopping to watch, joining in, filming) need stimuli beyond "someone in my way": the same
  scoring and inspector take them.
- Squeezing past turns the body but the legs still walk forwards.
- Someone held who gets asked steps aside and drifts back; they don't yet argue back.
- Spots beside people are found by trying eight directions round them for floor that's walkable:
  someone pinned on a spot off the walkable floor would never move again.
