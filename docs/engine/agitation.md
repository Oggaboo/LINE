# Annoyance, escalation and signals

How people react to being bothered: by the player, or by anyone else. Someone stared at, stood
too close to, followed, walked into, shoved or filmed gets annoyed. As that builds they look
back, then say something or move away, then confront, then push, then fight. At any point they
may let it go, leave or call someone instead. What someone carries and wears changes all of
this: a uniform is put up with, and a weapon is feared.

| System | File | What it does |
|---|---|---|
| Agitation | `src/social/agitation.ts` | A level of annoyance per person, what raises it, how it fades, the ladder of what they do, friends backing each other up, apologies |
| Signals | `src/social/signals.ts` | What someone carries and wears and how they're behaving, and what that tells people (threat, authority, how much it draws the eye, how much room it takes) |
| Labels | `src/render/labels.ts` | Names over the people and buildings near the player, with what they're doing and how they feel, plus a feed of what just happened |

Agitation is on for every scenario population. A scenario turns it off, or changes its numbers
or its ladder, in its instance:

```ts
return { records, ..., agitation: { rungs: [0.2, 0.4, 0.65, 0.85, 0.95], ladder: myLadder } };
return { records, ..., agitation: false };
```

## What sets it off

Everyone keeps one level of annoyance (0..1) and the person it's aimed at (the focus). Each new
thing from the same person adds to the level. Something from someone else takes over the focus.

| Cause | When | How much |
|---|---|---|
| `stare` | The player's gaze held on their face (within 0.09 rad, or a 0.3 m head at that range), within 12 m, for more than 1.2 s, and they can see it | 0.018 a second; more where people hardly look at each other (the setting's `gaze`), close up and when they're standing still; less from a uniform |
| `close` | Both standing, closer than the setting's personal space, for 2 s, and fewer than 3 others within 1.2 m (a crowd makes it expected) | 0.0032 a second, more the closer; more if the player is dirty, less from a uniform |
| `follow` | The player 1.2 to 6 m behind them, going their way, for 10 s | 0.03 a second, less from a uniform |
| `bump` | Walked into (from the crowd core's visible bumps): the player 0.2, anyone else 0.08; running into them ×1.6; at most one every 2 s each | Whoever was moving into the other is to blame. The one who did it may say sorry (the polite more often) |
| `shove` | Shoved by the player, or pushed in a fight | 0.55, more if already angry |
| `film` | In front of the player's camera, within 7 m, while filming | 0.035 a second, more for the timid |
| `block` | Held up behind someone and complaining about it (see [Reactions](reactions.md)) | 0.2 |
| `threat` | A weapon in view within 12 m (16 m raised) | Annoyance at 0.4 a second × the threat, and fear. Held down, a bat barely registers; raised, it's alarming |
| `backing` | A friend squaring up to someone, or shoved, within 9 m | 70% of the friend's level, and at least enough to act |
| `shout` | The player shouting within 6 m | 0.12, more where voices are quiet |

How fast it builds depends on the person: the impatient and the hot-headed fastest
(`(1.4 − 0.8 × patience) × (0.7 + 0.6 × temperament)`), and people who don't like the player
(their opinion) build faster too. `temperament` is a personality trait (0 even-tempered, 1
hot-headed), drawn like the others; see [Population](population.md).

Only people near the player are checked for what the player does, a few times a second. Between
people, only bumps set it off. Only people who are annoyed are looked at each tick. With nobody
annoyed, the system costs almost nothing.

## Fading

It doesn't fade while it's still rising (for 2 s after the last rise). Then it halves every 25 s
while whoever it was is within 15 m, and every 6 s once they've gone. An apology takes some off.
Below 0.03 it's forgotten.

## The ladder

| Rung | Starts at | What happens |
|---|---|---|
| 1 | 0.15 | They notice: look back, stare back, eyes down, close up (arms folded) |
| 2 | 0.35 | Say something, move away, walk on, or let it go. With a weapon: get away, hands up, or tell them to put it down |
| 3 | 0.6 | Confront (turn square, step in, raise their voice), leave, or call someone. Staff tell them instead |
| 4 | 0.82 | Push, a last warning, or leave |
| 5 | 0.95 | Fight (a few shoves, which draws a crowd; see [Events](events.md)), or storm off |

It climbs at most two rungs past the last one they acted on, with 3 to 6 s between acts. A
sudden jump (a shove, a weapon) still shows as a quick run of steps rather than one leap.

Each rung has options. Each option has a condition (`if`), a weight and behaviour steps (`do`).
The options whose condition holds are chosen between by a softmax over their weights (temperature
0.25), so the strongest usually wins, but not always. The ladder is data, `AGITATION_LADDER`:

```ts
{ id: 'say something', rung: 2, if: 'threat < 0.6 and not by_backing',
  weight: '(0.2 + boldness + 0.5 * temperament + 0.4 * (1 - politeness) + 0.5 * backing) * voice - fear - 0.6 * uniform - 1.2 * by_close - 0.4 * by_stare',
  do: 'say {remark}, look 2.5' },
{ id: 'move away', rung: 2, if: 'not walking and threat < 0.6 and not by_backing',
  weight: '(1 - boldness) + 0.4 * politeness + fear + 0.3 * by_stare',
  do: 'flee 6 run=false, wait 15', ends: 'leave' },
```

- **Steps** are [behaviour](behaviours.md) steps. `{remark}` is the line that fits the cause (a
  stare: "What are you looking at?"; too close: "Do you mind?"). `{mutter}` is what's said under
  their breath as they leave.
- **`ends: 'leave'`**: they've left it, and nothing more comes of this episode. Someone who moves
  away from where they sat or stood doesn't go back to that spot (4 m) for up to 5 minutes while
  whoever it was is still there: if their day would take them back (their seat), they wait where
  they are; if it takes them somewhere else, they go.
- **`calms`**: putting up with it. More of the same gets to them less for the rest of the episode
  (eyes down ×0.7, closing up ×0.85, letting it go ×0.5).
- What they do runs as a behaviour reaction with `takeOver`. It holds them (even someone their
  schedule is holding), explains itself in the inspector, and lets them go afterwards.

**Age.** The default ladder doesn't use age. Older people say they let more pass in their own
circles (Birditt and Fingerman 2005), but also say they'd express disapproval in public *more*
(Brauer and Chaurand 2010), and neither measures confronting or pushing a stranger. There's no
effect to put a number on. The name `older` is there for a ladder that adds one: for example,
`- older` on `push`.

Names a ladder expression can use:

| Name | Meaning |
|---|---|
| `patience`, `boldness`, `politeness`, `curiosity`, `conformity`, `temperament` | personality, 0..1 |
| `fear`, `anger` | mood now, 0..1 |
| `level` | annoyance now |
| `distance` | to whoever it is (m) |
| `walking`, `seated` | 1 or 0: on their way somewhere (moving, or with a trip under way), or sitting |
| `authority`, `staff` | their own authority, and 1 if it's 0.7 or more |
| `older` | 0 up to 40, rising to 1 at 80 (`AGITATION_PARAMS.older`); 0 for anyone whose record gives no age. Not used by the default ladder |
| `uniform`, `threat` | what the other person wears (authority 0..1) and carries (threat 0..1) |
| `backing` | friends within 9 m, 0..1 (two or more is 1) |
| `voice` | the setting's voice norm (quieter places, fewer words) |
| `opinion` | what they think of the player (or their relation to whoever it is) |
| `player` | 1 if it's the player |
| `by_stare`, `by_close`, `by_follow`, `by_bump`, `by_shove`, `by_film`, `by_block`, `by_threat`, `by_backing`, `by_shout` | 1 for what set it off |
| `random` | 0..1, drawn per act |

`setLadder()` replaces the ladder and throws, naming the option, if an expression or step is
wrong.

## Friends, apologies, the player

- **Friends back each other up.** When someone confronts, pushes or is shoved, friends within 9 m
  (their contacts) take their side. They step in beside them ("Is there a problem here?") or
  stay out of it. It goes one step only: someone there for a friend doesn't bring in their own
  friends, and nobody gets more worked up for a friend than 70% of that friend's level, however
  many friends square up. A look at someone they're annoyed with isn't something passers-by follow
  (see [Strangers and passers-by](encounters.md)).
- **Apologies.** `apologise(w, r, from)` takes `0.45 × (0.5 + politeness)` off, less the higher it
  has gone. If that brings them below rung 2 it's accepted ("It's alright."); otherwise they say
  "Yeah, whatever." In the game, the use key on someone annoyed with you is "apologise".
- **The player shoving.** The alt action shoves the person in front. Onlookers who see it think a
  little less of the player.
- **Opinion.** Acting at rung 2 or above lowers what they think of the player.

## Signals

What someone gives off: what they carry and wear, and how they're behaving (running, shouting,
filming, standing about).

```ts
interface Signals { carry: string; raised: boolean; wear: string; dirty: number;
                    running: boolean; shouting: boolean; filming: boolean; loitering: number }
```

| Carry | Threat (down / raised) | Bulk (m) | Notice | Hands |
|---|---|---|---|---|
| `none` | 0 | 0 | 1 | 0 |
| `phone`, `coffee` | 0 | 0 | 1 | 1 |
| `bag` | 0 | 0.1 | 1 | 1 |
| `box` (both arms) | 0 | 0.25 | 1.2 | 2 |
| `flowers` | 0 | 0.05 | 1.5 | 1 |
| `bat` | 0.35 / 0.9 | 0 | 2.2 | 1 |

| Wear | Authority | Notice | Regard |
|---|---|---|---|
| `own` | 0 | 1 | 0 |
| `smart` (a suit) | 0.05 | 1 | 0.1 |
| `scruffy` | 0 | 1.1 | −0.15 |
| `hiVis` (a worker) | 0.3 | 0.6 | 0.2 |
| `security` | 0.6 | 1.3 | 0.3 |
| `police` | 0.9 | 1.8 | 0.4 |

- **Threat** (`threatOf`) feeds the `threat` cause and the ladder's `threat` name. From 0.6 up,
  people get away rather than argue.
- **Authority** (`authorityOf`) makes stares, standing close and following less resented, and
  makes people let it go (Bickman 1974). It only changes how they react; nothing makes them obey.
- **Notice** (`noticeOf`) multiplies a passing stranger's chance of looking (see
  [Strangers and passers-by](encounters.md)). It's ×1.5 raised, ×1.5 running and ×2 shouting.
- **Bulk** (`bulkOf`) widens the player's body in the crowd core, so people pass wider round a
  big box.
- **Regard** makes people put up with someone standing close a little more.
- **Hands** (0 none, 1 one hand, 2 both arms) changes the walk: one arm hardly swings, or both
  are held in front (see [Characters](characters.md#gait-everyone-walks-like-themselves)).

Records carry and wear things with `wear` and `carry` (see [Population](population.md)). The
player's are set with the `signals` message (`{ type: 'signals', carry, wear, raised, dirty }`),
or `Simulation.setPlayerSignals()`. The simulation fills in running (over 2.5 m/s), shouting (in
the last 3 s), filming and standing about. A project adds its own with
`defineCarry(id, { threat, raised, bulk, notice, hands, note })` and `defineWear(id, { authority, notice,
regard, note })`.

## Labels and the feed

`Simulation.labels(radius = 16, max = 14)` gives the people nearest the viewer. For each: their
name, their role, what they're doing (the behaviour they're carrying out, the event they're in,
or their schedule: "on the way: Café", "at Office 2"), and how they feel ("annoyed with you
(you stood too close) · noticed", "scared"). A tone from 0 to 3 colours the label.
`buildingLabels(radius = 80)` gives the buildings near the viewer: what they are ("shops under
flats, 4 floors, lift") and who belongs there ("40 live here: 12 in, 28 out"), or none while the
viewer is inside a building.
`feed(radius = 30, seconds = 90)` lists what just happened nearby: acts at rung 2 and up, what
the player did, and events whose type has `feed: true` (like [small moments](small-moments.md))
when they end, if they played out in full detail.

In the worker build, `{ type: 'labels', on: true }` adds `labels` (every 8 ticks), `buildings`
(every 60) and `feed` (when it changes) to the snapshot. `src/render/labels.ts` draws them as
HTML over the canvas (people within 16 m, buildings within 90 m) with the feed in a corner.
Nearer labels come first, people before buildings, and a label that would cover one already
placed is left out for that frame.

## Measured

`tests/agitation.test.ts` sets up rows of benches (and a quiet workplace version) and runs each
case over 72 trials:

| Case | Research | Measured |
|---|---|---|
| Sat next to on an empty bench, 2 minutes | About a third leave within two minutes (Felipe and Sommer 1966: 36%; 0 to 5% with nobody close) | 31% left (under 5% sat apart); most close up first; fewer than 10% say anything; nobody pushes |
| Stared at | People stared at leave sooner (Ellsworth, Carlsmith and Henson 1972) | Everyone stared at leaves (median 27.5 s), against far fewer when looked away from |
| Most confrontations stop at words | | Words 45, pushes 5 (shoved, then glared at from 1.3 m) |
| Quiet places, fewer words | | Said something after a shove: 53% on a street, 31% at desks |
| A police uniform | Uniforms are deferred to (Bickman 1974) | Peak annoyance 0.13 against 0.35; leaving under half as often |
| A raised bat | Fear and flight | 66 of 72 got away; fear above 0.3 for over 80% |
| Friends | Friends back each other up | Shove one of a pair: the other is annoyed and backs them up or stays out of it; a stranger nearby isn't |
| An apology | | Accepted lines, and the level falls by more than 40% |
| Labels and the feed | | Before: the three nearest named, calm, each doing something; the stranger 21 m off not labelled. After a shove: "annoyed with you (you shoved them)", coloured to match, and "You shoved someone" in the feed |

The same seed gives the same run.

## Limits

- Someone who moves away from their seat waits for whoever it was to leave, up to 5 minutes,
  rather than finding another seat for the rest of their block.
- Only the player's stares, closeness, following and filming are watched. Between other people,
  only bumps, shoves, being held up and friends set it off.
- Nothing is drawn in anyone's hands yet. What's carried changes how people react and how the
  carrier's arms move (held, or not swinging), but the thing itself isn't drawn.
- A stare that's kept up makes almost everyone leave within two minutes. The research says
  "sooner", not "everyone"; there's no data on a stare held that long.
