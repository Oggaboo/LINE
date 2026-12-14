# Small moments

Small, visible things that happen to people going about their day, near enough for the player to
see: someone trips at the kerb and catches themselves; drops their shopping, and a passer-by
helps or doesn't; breaks into a run because they're late; stops a stranger to ask the way or
for a photo; holds a door for the person behind.

Each moment is an [event](events.md) type, so the director casts it, reserves its cast, runs its
script and logs it. One that happened in full detail goes in the [feed](agitation.md#labels-and-the-feed)
when it ends ("Ana: drops their shopping (helped)"). The catalogue is data (`MomentDef`, `src/events/small-moments.ts`), so any
map can have them. A **pacer** (`MomentPacer`) decides when they happen: a minute or two apart
near the player, never constant, favouring what the player hasn't seen much of.

## Turning them on

```ts
// In a scenario instance:
smallMoments: true,                                   // the engine's catalogue and settings
smallMoments: { moments: [...], params: { bystander: 1.2 }, pacer: { gap: [90, 180] } },
```

Absent or `false`: no small moments. The catalogue's event types can also be registered on
their own (`momentTypes()`) and started on request (`Simulation.startEvent(id, { near })`).

## The catalogue

| Id | What happens | Who | Where |
|---|---|---|---|
| `trip-kerb` | Stumbles forward (the `stumble` gesture and a stagger), maybe "Whoops!"; people nearby look round; one may ask "You alright?" | Someone walking | Outdoors, by a `kerb` anchor |
| `trip` | The same, anywhere | Someone walking | Anywhere |
| `drop-shopping` | Stops, "Oh no", crouches to pick it all up (`pickUp`); onlookers look; helpers come over and help (it takes half as long), hand things back (`offer`) and are thanked; or they pick it up alone | Someone walking, carrying a bag, a box or flowers first | Anywhere |
| `drop-coffee` | The same, shorter, and help is rarer | Carrying a coffee first | Anywhere |
| `late` | Breaks into a run (twice their pace), maybe "I'm going to miss it!"; people look; made it or missed it | Someone walking with less than 20 s to spare at their own pace, but not hopelessly late | Anywhere |
| `ask-way` | Steps into a stranger's path, "Excuse me, do you know the way to...?"; the stranger stops, answers and points (`point`), and is thanked; or says "Sorry, in a rush" and walks on (`shrug`) | Someone walking, and a stranger coming towards them whose path passes within 1.2 m, not on the phone | Anywhere |
| `ask-photo` | The same, for a photo: they step back to be in it, the stranger takes it (`photo`) and hands the phone back | As above | Outdoors |
| `hold-door` | Goes through a door and stands aside holding it (`holdDoor`), on the side away from where the person behind is going (standing on their line just inside a doorway holds them up), "After you"; the person behind hurries a little (Santamaria and Rosenbaum 2011) and says thanks; or they give up | Someone whose route goes through the doorway (`routeThrough`, from the crowd's route corners; where the steering can't tell, heading for the door and going somewhere beyond its line), with someone (another walker or the player) 1.5 to 8 m behind heading through it too | At a closed door (one that swings shut; an open or locked one needs no holding) |

Everyone in a moment is cast from people walking by (not held, not on a casual stop, not out in
a carriageway, simulated in full detail) between 5 and 25 m from the player, in their line of sight. A moment with `anchors`
happens within 3 m of one; one with `carry` casts people carrying those things first; one with
`outdoors` keeps to (or out of) the open air.

**The player** can help someone who dropped their things: E on them ("help pick it up"). They
are thanked, and think better of the player.

## Helping a stranger

Whether a passer-by helps starts from the situation's rate for **one passer-by on their own**
(`MomentDef.help`): what Levine, Norenzayan and Philbrick (2001) measured in 23 cities for a
dropped pen, someone with a hurt leg dropping magazines, and a blind person at a crossing (median
cities 69%, 66% and 75%, with wide ranges between cities). With more people watching, each is a
little less likely to help: the bystander effect, by its size in Fischer et al.'s meta-analysis
(2011) for that many others about. Their effect sizes (Hedges' g: −0.12, −0.21, −0.45, −0.38 and
−0.49 for 1, 2, 3, 4, and 5 or more others) shift the odds:

  each onlooker's chance: log odds = log odds of `help` + (π/√3) × g(n − 1), for n onlookers who can see it

(π/√3 converts an effect size to a log odds ratio, Chinn 2000). `bystander` holds the effect sizes;
the curve is kept from weakening with more people (4 others take 3's −0.45). With `help` 0.5,
each onlooker's chance is 0.45 with one other and 0.29 with five or more, while the chance that
*anyone* helps rises with the crowd: 0.5 alone, 0.69 with two, 0.84 with five, as observed
in real public events (Philpot et al. 2020). (Older lab work found the chance of anyone helping
falling with group size: Latané and Nida 1981.) Each onlooker's chance is scaled by their
politeness (0.6 to 1.4 times), and only those within `helpRange` (5 m) help, nearest first, at
most `maxHelpers` (2). Onlookers within `watchRange` (8 m) who can see it look round for a second
or two.

The rates for one passer-by are estimates [E], inside the ranges Levine et al. found between
cities; their medians are city summaries, not defaults for everyone.

## Spacing: the pacer

`MomentPacer` starts one moment at a time near the player:

- **A minute or two apart:** after one starts, the next comes `gap` (60 to 150 s) later; never
  two at once. After a jump, the first comes after half a gap.
- **Not the same again soon:** the same moment not within `again` (300 s), and never the same
  kind twice running (unless nothing else can be cast: a short moment, a two-second stumble, adds
  little to its seen score, so that alone would let a trip follow a trip).
- **What you haven't seen:** each kind of moment (`trip`, `drop`, `late`, `ask`, `door`: a trip
  at the kerb and a trip anywhere look the same) has a **seen** score, the seconds one has been
  in the player's sight while it played out (full weight within `close`, 10 m, falling to nothing at
  `far`, 40 m, and only with a clear line of sight), halving every `halfLife` (30 minutes).
  The pacer picks by `weight × exp(−seen / seenScale)` (`seenScale` 20 s), so something seen
  for half a minute is less than a quarter as likely next time.
- **Nothing to cast:** if none of the moments can be cast near the player (nobody walking
  by), it tries again after `retry` (10 s).

`pacer.started` lists what it started and when; `pacer.seen` holds the scores by kind, and
`pacer.chance(id)` what they make of each moment.

## Anchors

Where a moment can happen. A map lists its own (`b.anchor('stop', x, y, z)`; see
[Maps](maps.md)); every map also has a `door` anchor at each door and a `kerb` anchor at both
ends of each crossing. A moment names the kinds it needs (`MomentDef.anchors`).

## Settings

`MOMENT_PARAMS`:

| Setting | Default | Meaning |
|---|---|---|
| `watchRange` | 8 m | Onlookers who can see it look round |
| `helpRange` | 5 m | Helpers come from within this |
| `bystander` | 1 | How much each onlooker's chance to help shrinks with more onlookers [E] |
| `maxHelpers` | 2 | At most this many help at once |
| `anchorRange` | 3 m | A moment with anchors happens within this of one |
| `castRange` | 5 to 25 m | Cast from people this far from the player, in sight |
| `lateSpare` | 20 s | Late: less than this to spare at their own pace |
| `doorBehind` | 1.5 to 8 m | The person behind at a door |
| `askFrom` | 3 to 9 m | The stranger asked is coming from this far |

`PACER_PARAMS`: `gap` [60, 150] s, `again` 300 s, `retry` 10 s, `close` 10 m, `far` 40 m,
`halfLife` 1800 s, `seenScale` 20 s.

A `MomentDef`: `id`, `label`, `kind` (`trip`, `drop`, `late`, `ask`, `door`), `weight`, and
optionally `outdoors`, `anchors`, `carry`, `help`, `ask` (`way` or `photo`), `agree` (the chance
the stranger asked stops), and `seconds` (how long it takes: picking things up alone, the look
round after a trip, the run, the answer or photo, the shortest and longest a door is held).

## Lines and gestures

New line kinds (words in `src/social/speech.ts`; a scenario's `lines` can replace them):
`oops`, `allRight`, `thanks`, `askWay`, `showWay`, `askPhoto`, `photoOk`, `late`, `afterYou`.
New gestures: `pickUp`, `stumble`, `holdDoor`, `photo` (see [Characters](characters.md#gestures)).

## Tests

`tests/small-moments.test.ts`:

- helping by the numbers: one passer-by alone helps at the situation's rate; with more watching,
  each helps less, and the chance that anyone does doesn't rise;
- each moment plays out on a street with people walking both ways, people running late and
  people going into a shop in pairs: the thing itself happens, near the player, by a kerb for
  the kerb trip, with someone carrying a bag for dropped shopping, and the door is held (and is
  in the feed);
- spacing over 25 minutes: at least 8 moments of at least 4 kinds, a minute or more apart,
  never two at once, the same one not within five minutes, never the same kind twice running,
  what the player had already seen plenty of not picked, and what they saw now counted.

## Limits

- Moments are cast near the player and played out with bodies only; away from the player
  nothing is settled abstractly.
- A trip never ends in a fall; nothing is actually dropped on the ground (the crouch is the
  sign); there is no bus or train to miss, only being late where they're going.
- The rates are estimates until measured figures replace them.
