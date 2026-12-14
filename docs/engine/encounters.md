# Strangers and passers-by

What people do as they walk past one another: how fast they walk and whether they're on their
phone, the brief look strangers give each other before looking away, nods and hellos between
people who know each other, stopping to talk, looking where others are looking, and people who
approach passers-by with a clipboard. Two systems, both on for every scenario population:

| System | File | What it does |
|---|---|---|
| Pace | `src/social/pace.ts` | Walking speed from the person, the setting, their phone and their hurry; phone bouts; calls taken standing at the edge |
| Encounters | `src/social/encounters.ts` | Glances, people who know each other, stopping to talk, looking where others look, people approaching passers-by |

A scenario turns either off, or changes its numbers, in its instance:

```ts
return { records, ..., pace: { textShare: 0.1 }, encounters: false };
```

Only people simulated in full detail (near the viewer, see [LOD](lod.md)) take part in
encounters: this is what the eye sees, and it keeps the cost to the people in view. Pace runs for
everyone with a body.

## Pace

```
speed = own speed × the setting's pace × phone × hurry
```

- **Own speed**: the record's `speed`, the person's free walking speed.
- **The setting**: its `pace` norm (see [Settings](settings.md)): a street people stroll is
  slower than one they commute on.
- **Phone**: below.
- **Hurry**: someone who would be late at their own pace walks faster, up to 1.3 times it, and
  never faster than 2 m/s (where people break into a run). Whether they'd be late is worked out
  as a [plan](plans.md) works out when to leave (the straight line to where they're going × 1.3,
  plus 8 m for every metre up or down), so someone who left on time isn't hurrying: people hurry
  when something held them up. They don't bother until they'd be about half a minute late;
  temperament moves that by up to 30 s either way (the record's `patience`: the least patient
  hurry when they'd be late at all). In a queue or held up, walking faster won't help, so they
  don't (yet).
- **Due when?** Someone who left ahead of the next block of their schedule (a plan leaves them the
  time to walk) is due at its start. Someone who leaves when it begins (a schedule without a
  plan: everyone changing rooms at a set time) is due when they'd have got there at their own
  pace from where they set off. Either way, nobody who left on time is late (`EventWorld.trip`).

Someone walking 10% faster than usual or more is **hurrying**: they don't stop to talk, and
greet a friend with "Can't stop!".

Each person's pace is worked out once a second (a thirtieth of everyone each tick), and only for
people on their way somewhere on their schedule; everyone else walks at their own speed.

## Phones

At any moment about 7.3% of people walking are texting and 6.2% are on a call (Thompson et al.
2013, *Injury Prevention* 19:232: 1,102 people at 20 Seattle crossings). Bouts start at a rate
that keeps those shares: a share s in bouts of mean length L starts one at s / (L (1 − shares))
a second. Texting lasts 10 to 40 s, a call 30 to 120 s (guesses: no figures found).

| | Walking speed | Notices |
|---|---|---|
| Texting | × 0.89 in their twenties and thirties, 0.83 at 40, 0.74 at 50, 0.70 from 60 (Alapatt et al. 2020, Table 2, interpolated by age) | half as much |
| On a call | × 0.94 (a guess: "less than texting") | half as much |

"Notices half as much" (`attention`, 0.5) halves the glances, the looking where others look and
the chance of stopping for someone with a clipboard. In Hyman et al.'s 2009 study, a quarter of
people on a call noticed a unicycling clown, against over half of everyone else.

A person's age is the record's `age`, or drawn from its id (18 to 75), the same every run.
Gestures: `text` (both hands in front, head down) and `callPhone` (phone to the ear).

**Taking a call standing still.** 30% of calls are taken standing, where the setting's `stand`
norm is `edge`, by people with at least 20 s to spare beyond their walk (the others talk as they
walk), and for as long as they can spare: then they walk on, still talking if the call isn't
over. They stand at the nearest stretch of wall or shop front within 6 m
(`Simulation.standingSpot`):

- an edge of the walkable floor at least 1.2 m long, 0.5 m in from its ends, 0.4 m out from it;
- at least 1.6 m from any doorway or opening;
- not inside a building's hidden entrance (a place with `hidden`, out to its door): its door
  shuts behind whoever goes in, and only people going there are meant to;
- in sight (no edge in between), with nobody standing within 0.8 m;
- facing out from the wall.

(A guess, from a fixed-camera clip of a leisure street: 11 of 12 people standing still were at a
wall, a door or a shop front.)

## Glances

Strangers give each other a brief look before looking away: "I see you, and I'm not interested"
(Goffman's *civil inattention*, 1963). People look at someone coming towards them from a few
metres off, then lower their eyes as they pass, about 8 ft (2.4 m) apart.

Every 0.4 s, each person walking (not standing, sitting, held or talking) picks the nearest
person coming towards them:

- ahead, within 57° of where they're walking;
- between 2.4 and 10 m away, on the same storey, in sight;
- getting closer at 0.25 m/s or more, and coming towards them or standing (not walking away: a
  back can't look back);
- not met in the last 45 s.

The player counts, as a stranger, and is only seen as anyone else is (not through a wall). After
meeting someone they don't take in anyone else for 2 to 5 s: in a crowd people can't attend to
everyone coming towards them, and look ahead. Except someone they know: a face you know stands
out (Tong and Nakayama 1999, *JEP: Human Perception and Performance* 25:1016, found people pick
their own face out of a crowd of faces faster than a stranger's, in a small study that later
work hasn't always repeated; that friends' and acquaintances' faces stand out too is a guess),
so meeting someone they know cuts short whatever they were doing.

**A stranger** gets none, one, two or three glances:

| Glances | Share (normal street, full attention) |
|---|---|
| none | 15% |
| one | 50% |
| two | 25% |
| three | 10% |

In lifts, Zuckerman, Miserandino and Bernieri (1983) found about half gave one brief glance and
about a third more; the shares here are fitted to that. The share who look at all is multiplied
by the setting's `gaze`, by attention and by how much the other person draws the eye (what they
carry and wear: a uniform, a bat, flowers; see [Annoyance and signals](agitation.md#signals)),
capped at 97%; the split between one, two and three stays the same. A glance lasts 0.4 to 0.9 s, with 0.4 to 1 s between glances, and only while the
other person is 2.4 m away or more and still ahead. Then, as they pass, eyes go down
(`eyesDown`, 0.8 to 1.5 s).

When encounters run, the crowd's own glances at the player are off: the player gets glances like
anyone else.

## Who knows whom

| Level | From | Meeting |
|---|---|---|
| Stranger | everyone else | glances (above) |
| Familiar stranger | sharing a `routine` (the same train every morning) | a longer look (1 to 2 s), a nod 15% of the time |
| Acquaintance | sharing a `circle` (a workplace, a building) | 80% nod or say hello (half each), and the other answers |
| Friend | the same `group`, or a relation of 0.5 or more | stop to talk (below), or wave and say hello |

`Simulation.familiarity(a, b)` (also `EventWorld.familiarity`) works it out.

- **Familiar strangers** (Milgram 1972): commuters recognise the same faces on the same train
  every morning without ever speaking; in Milgram's study about 89% recognised at least one other
  person in photographs of their platform, about four each.
- **Once is enough**: people who know each other and have greeted don't greet again for 30
  minutes (`greetAgain`); meeting again, they only look.
- A nod is the `nod` gesture; a hello is a `hello` line and the `nod` (an acquaintance) or `wave`
  (a friend); the answer comes about 0.6 s later.

## Stopping to talk

Friends who meet stop and talk 60% of the time, if neither is on the phone, hurrying, or due
anywhere within 2 minutes. They stop where they met, in the middle of the flow (Whyte saw people
stop to talk in the busiest part of a street, not to the side), 1.1 m apart (Hall's personal
distance is 0.46 to 1.2 m), facing each other, for 15 to 60 s and never past a minute before
they're due somewhere. They take turns (`chat` lines with the `chat` gesture every 4 to 7 s),
say goodbye (`chatBye`) and carry on where they were going.

Talking uses a **casual hold** (`Simulation.holdCasual(r, spot, yaw)`): like a hold, but anything
else that moves them (an event, a reaction) takes over, and the conversation ends. People on a
casual stop (talking, a call at a wall, looking where others look) are free for events: they
notice a fight and can join the crowd, a fire alarm takes them out, someone with authority
chatting can be told about something. A casual stop is never out in a carriageway (kerb to
kerb, junctions too: `onCarriageway`): nobody stops in the road to talk, look or take a call.
Nor is it ever inside a building's hidden entrance.

## Looking where others look

People staring at something make others look too, but weakly. Gallup et al. (2012, *PNAS*
109:7245) filmed 3,325 people passing groups of 1 to 15 confederates staring up at a building:
the share who looked rose with the size of the group and levelled off well below everyone, and
looking was copied mostly within about 2 m.

```
chance of looking = m Nᵏ / (Tᵏ + Nᵏ)     m 0.66, T 7.0, k 1.38 (their Experiment 1 fit)
```

| Group of N | 1 | 2 | 5 | 10 | 15 |
|---|---|---|---|---|---|
| Looking | 4% | 10% | 25% | 39% | 49% |

A passer-by within 2 m of someone standing and looking at something decides once per group per
minute. The group is everyone standing within 4 m of the nearest who's looking at about the same
place. The chance is multiplied by the setting's `gaze` and the passer-by's attention. Of those
who look, 14.2% stop (Gallup et al.'s figure) for 4 to 12 s, and are then part of the group.
Someone looking up gets the `lookUp` gesture.

Who's looking at what comes from `EventWorld.lookAt` (every look, from any system, is noted,
except looks at a person: a glance, a greeting, a conversation), and looking up from the
`lookUp`, `pointUp` and `filmUp` gestures: people looking up at a plane (see
[Time](time.md#aircraft)) draw others' eyes up too. Passers-by decide whether or not they're
meeting someone at the time: Gallup et al.'s share is of everyone passing.

## People approaching passers-by

A record with `approach` (`{ lines?, stop? }`) approaches people: a leafleter, a fundraiser,
someone with a clipboard. Every 3 s, if someone is walking towards them within 4 m, they turn to
them, hold out a hand (`offer`) and make their pitch (a `canvass` line, from `lines` if given).
The person approached:

- stops with chance `stop` (default 5%) × the setting's `strangers` × their attention, and talks
  for 20 to 50 s (unless they couldn't stop to talk to a friend: on the phone, hurrying or due
  soon);
- otherwise walks on, saying "No thanks" 30% of the time, and doesn't glance at them (the
  inattention is pointed).

Give them a slow speed (about 0.5 m/s) and a place to wander.

## Arrivals in waves

People off a train or a bus arrive together. A plan step can only be left at set times
(`PlanStep.departs`, see [Plans](plans.md#leaving-at-set-times)), so the people coming up from
a station arrive in waves, not one at a time at random.

## Tunables

`PACE_PARAMS` (`src/social/pace.ts`):

| Parameter | Default | Meaning |
|---|---|---|
| `textShare`, `callShare` | 0.073, 0.062 | Shares texting and on a call at any moment |
| `textBout`, `callBout` | [10, 40], [30, 120] | How long a bout lasts (s) |
| `texting` | table | Texting's factor on walking speed by age |
| `calling` | 0.94 | A call's factor |
| `phoneAttention` | 0.5 | How much someone on the phone notices |
| `callStop` | 0.3 | Share of calls taken standing still (by people with the time to spare) |
| `callStopMin` | 20 | Least time to spare (s) worth stopping for a call; they stand for as long as they can spare |
| `hurryMax` | 1.3 | Fastest a hurrying person walks, against their usual pace |
| `walkMax` | 2.0 | Fastest anyone walks (m/s) |
| `hurryMargin` | −30 | Seconds to spare people want (negative: how late before they bother) |
| `hurryTemper` | 60 | Seconds of margin between the least and the most patient |
| `hurryAt` | 1.1 | Walking this much faster counts as hurrying |
| `detour` | 1.3 | Route length over the straight line, for working out lateness |

`ENCOUNTER_PARAMS` (`src/social/encounters.ts`):

| Parameter | Default | Meaning |
|---|---|---|
| `glanceFar`, `glanceNear` | 10, 2.4 | Glances between these distances (m) |
| `cone`, `closing` | 0.55, 0.25 | Ahead (cosine of the half-angle); coming closer (m/s) |
| `glances` | [0.15, 0.5, 0.25, 0.1] | Chances of none, one, two, three glances |
| `glanceSeconds`, `glanceGap`, `eyesDown` | [0.4, 0.9], [0.4, 1.0], [0.8, 1.5] | How long (s) |
| `remember`, `between` | 45, [2, 5] | Not met again for (s); nobody else taken in for (s) |
| `greetAgain` | 1800 | People who know each other greet once in this long (s) |
| `familiarLook`, `familiarNod` | [1, 2], 0.15 | A familiar stranger's look (s); chance of a nod |
| `greet`, `chat` | 0.8, 0.6 | Chance acquaintances greet; friends stop to talk |
| `chatSeconds`, `chatSpare`, `chatDistance` | [15, 60], 120, 1.1 | How long; time both need before they're due (s); how far apart (m) |
| `follow` | m 0.66, T 7, k 1.38, range 2, stop 0.142, look [1.5, 3.5], stopFor [4, 12], again 60 | Looking where others look |
| `approach` | range 4, every 3, stop 0.05, seconds [20, 50], noThanks 0.3 | People approaching passers-by |

## Measured

A street 120 m long and 8 m wide (`tests/encounters.test.ts`): 200 people walking up and down
it, friends, people late, five standing looking up at the wall, someone with a clipboard; 222
people, all in full detail, 15 minutes, seeds 1 to 5. (Measured before each person got their own
random draws and before [annoyance](agitation.md) was added; the test's ranges still pass on seed
5, but the figures for the other seeds weren't measured again.)

| What | Target | Measured |
|---|---|---|
| Walking speed, not on the phone or hurrying (median): a commuter street | 1.4 to 1.7 m/s | 1.41 to 1.42 |
| ...a leisure street (seed 5) | 0.8 to 1.2 m/s | 1.08 |
| Walkers texting | 7.3% | 6.5 to 7.2% |
| Walkers on a call | 6.2%, some of them standing | 2.9 to 4.4% walking |
| Texters' speed against everyone else's | 0.89 to 0.70 by age (the street's people are 18 to 75) | 0.83 to 0.86 |
| Hurrying | only people held up | 1.1 to 1.6% |
| Strangers given no glance | 15% (fewer looks on the phone) | 16.9 to 17.0% |
| One, two, three glances, of those who glance | 58.8, 29.4, 11.8% | 58.7 to 59.4, 29.3 to 29.6, 11.2 to 11.9% |
| Glances closer than 2.4 m | none | none |
| Passers-by who look where five people are looking | 25% on Gallup et al.'s curve, 23.5% allowing for phones | 18.6 to 25.3% (127 to 167 passers a seed) |
| ...and stop | 14.2% of those who look | 13.7% (24 of 175, all seeds together) |
| Approached by the clipboard, and stopped | 5%, of people with time to stop | 0.6 to 1.8% (most are due within 2 minutes) |
| Calls taken standing: from the wall | at the edge | 0.40 m (median); never within 8 m of the shop door |
| Cost | | 0.50 to 0.52 ms a tick, against 0.37 to 0.46 without (three runs) |


## Limits

- **No faces yet**: smiles (people smile back at a smile, Patterson et al. 2002), and a look
  that reads as a look, need facial expressions.
- **Holding doors**: not yet. The research says the farther behind the next person, the less
  likely the door is held (Santamaria and Rosenbaum 2011); it needs doors that close by
  themselves.
- Phones only while people are on their way somewhere, not while they stand about or wait.
- Glances, nods and looks are head turns; eyes don't move on their own.
- Each person's random draws (pace and encounters) are their own: one person drawing more or
  fewer doesn't change anyone else's. Bodies still push each other about, so a small change can
  still spread through a crowd.
- The bout lengths, the share of calls taken standing, a familiar stranger's nod, how often
  acquaintances greet and friends stop are guesses: no figures were found.
