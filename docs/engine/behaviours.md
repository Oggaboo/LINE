# Behaviours: simple reactions, as rules

When something happens (a bang, someone screaming, a shove, the player filming), people react:
a start, a look, running, cowering, going to look, shoving back. In CROWDLINE that's a **rule**,
a few lines of data, not code. `src/social/behaviours.ts`.

## In one minute

```ts
sim.behaviours.add({
  id: 'scared of bangs',
  on: 'bang',                                  // what sets it off (a kind, or a '#tag')
  who: 'distance < 20 and boldness < 0.5',      // who reacts: an expression
  mood: { fear: '+0.6 * danger' },             // how it makes them feel (everyone in `who`)
  do: 'gesture flinch 1, flee 14 run, cower 5', // what they do, in order
});

sim.emit({ kind: 'bang', x, y, z, loud: 1, danger: 0.8, tags: ['loud', 'danger'] });
```

Everyone within earshot (through the space map: a bang carries along a corridor, through a door,
less through two) or in sight of it perceives it; anyone matching `who` gets the fear; those who
act start, run 14 m away (out of its sight if they can) and crouch with their arms over their
heads for five seconds, then go back to what they were doing.

Or start from a pack: `sim.behaviours.use('panic')`. Or type rules into the running engine (the
engine panel's **Behaviours** box) and watch.

## Stimuli

`sim.emit(stimulus)`, `w.emit(stimulus)` in an event script, or the `emit` step in a rule:

| Field | Meaning | Default |
|---|---|---|
| `kind` | what it is: 'bang', 'scream', 'shove', anything | |
| `x, y, z` | where | |
| `from` | who set it off (record), `BEHAVIOUR_PLAYER` (-2) for the player | -1 |
| `target` | who it was done to: they always perceive it | -1 |
| `loud` | how far it's heard, a shout being 1 (0: silent) | 0.6 |
| `seen` | how far it's seen (m; 0: only heard) | 20 |
| `danger` | how threatening, 0..1 | 0 |
| `tags` | for rules to match ('#loud', '#danger', '#spectacle', '#camera', '#alarm', yours) | |
| `lasts` | seconds it goes on; anyone who comes into range meanwhile notices it too | 0 |
| `everyone` | everyone with a body perceives it, any floor (a fire alarm, a tannoy) | false |
| `sky` | overhead (a plane, fireworks): everyone outdoors sees and hears it, however far; nobody indoors; `distance` on the ground | false |

Ready-made (`STIMULUS_PRESETS`, the panel's **Set off** list, T to set one off ahead of you):
`bang`, `scream`, `crash`, `busker` (something to watch, a minute), `alarm` (everyone, 30 s).

The engine sets some off itself: the player's shout (`shout`, #loud), G on someone (`shove`,
target them), the player filming (`player.film`, #camera, silent, just ahead of the camera every
2 s), and event scripts can (a fight's "join in" is a `shove`).

## Rules

| Field | Meaning | Default |
|---|---|---|
| `id` | its name; adding one with the same id replaces it | required |
| `on` | kinds, `'#tags'`, or `'*'`: one or a list | required |
| `who` | an expression, or `{ role, notRole, staff, within, sees, hears, target, seated, inEvent, if }` | everyone who perceives it |
| `chance` | of acting: a number or an expression | 1 |
| `mood` | `{ fear: '+0.5 * danger', anger: '=0' }`: added (`+` or a bare value) or set (`=`), for everyone in `who` | |
| `do` | steps: `'a, b, c'`, a list, or `{ pick: [{ weight, if?, do }] }` | required |
| `priority` | a higher one interrupts a lower reaction | 1 |
| `cooldown` | seconds before the same person reacts by this rule again | 20 |
| `delay` | reaction time, `n` or `[min, max]` s (plus 0.02 s a metre) | [0.25, 0.7] |
| `max` | at most this many act on one stimulus, the nearest first | all |
| `maxSeconds` | a reaction is cut short after this long | 120 |
| `note` | what it's for, in words | |

Each person reacts to one stimulus once, by the highest-priority rule that makes them act (all
the matching rules' moods still apply). People in an event, or held by something else, are left
alone unless `who.inEvent` is true, and even then only do what doesn't move them (look, say,
gesture, emit, mood): the event keeps them where it wants them.

### Expressions

`0.2 + 0.6 * curiosity`, `staff or boldness > 0.8`, `clamp(1.2 - distance / 25, 0, 1)`. Numbers,
names, + - * /, < > <= >= == !=, and or not (also && || !), parentheses, `min max clamp abs`.
Parsed once (no `eval`), so safe to take from a text box, a file or an AI agent. An unknown name
is an error that lists the known ones:

| Name | Meaning |
|---|---|
| `patience`, `boldness`, `politeness`, `curiosity`, `conformity`, `temperament` | personality, 0..1 (`temperament`: 1 hot-headed, 0 even-tempered) |
| `fear`, `anger`, `excitement` | mood now, 0..1 |
| `distance` | metres from it |
| `loud` | how loud it is to them (halved if muffled) |
| `danger` | the stimulus's danger |
| `hears` | 1 clearly, 0.5 muffled, 0 not |
| `sees` | 1 if they can see it |
| `authority`, `staff` | 0..1; 1 if 0.7 or more |
| `seated` | 1 if sitting |
| `target` | 1 if it was done to them |
| `friend`, `enemy` | 1 if a friend of / fallen out with whoever set it off |
| `opinion` | what they think of the player, -1..1 |
| `random` | a fresh random number |
| `hour` | time of day |

### Steps

A string `'verb values key=value'` (a bare `run` or `loud` switches it on), or an object
`{ flee: 12 }`, `{ flee: { distance: 12, run: true } }`, plus `for: seconds`:

| Step | What | Values (in order) |
|---|---|---|
| `look` | turn their head to it, keep going | seconds 2 |
| `freeze` | stop dead, facing it | seconds 1 |
| `watch` | stop and watch it | seconds 10 |
| `approach` | walk over and watch from a distance | distance 4, seconds 10, `run` |
| `runTo` | run to it | distance 2 |
| `flee` | get away, out of its sight if they can | distance 12, `run` (on) |
| `hide` | get out of its sight and stay | distance 18, seconds 20 |
| `cower` | crouch, arms over the head | seconds 6 |
| `fight` | go to whoever set it off and shove them | hits 1 |
| `follow` | follow whoever set it off (the player too) | seconds 20, distance 1.5 |
| `film` | phone up at it | seconds 8 |
| `call` | phone to the ear | seconds 6, words |
| `say` | words, or a line kind | words, `loud` |
| `gesture` | play an animation, any (yours too: [Characters](characters.md#gestures)) | name, seconds 3 |
| `emit` | set off another stimulus where they are: a scream spreads panic | kind, `loud=`, `danger=`, `tags=a+b` |
| `mood` | change how they feel | `fear=+0.3 anger=-0.2` |
| `goTo` | go somewhere in a place (an evacuation spreads over it) | place, `run`, seconds 300 |
| `wait` | stand still | seconds 2, `together` (counted from when it was set off, not from now: an all-clear, everyone at once) |
| `resume` | back to what they were doing (every reaction ends so) | |

`describeBehaviours()` prints all of this from the code, for a person or an AI agent writing
rules (the panel's **Help**).

## Moods

Fear, anger and excitement, 0..1 each, per person: raised by rules' `mood`, fading with
half-lives of 30, 45 and 20 s. Rules read them (`fear > 0.4`), so someone already scared panics
at a smaller noise, and a scream after a bang hits harder. The inspector's **Who** line shows
them ("scared 0.62").

## Packs

`sim.behaviours.use(name)`, a scenario's `behaviourPacks`, or the panel's pack list:

| Pack | On | Does |
|---|---|---|
| `startle` | #loud | a flinch and a look, nearer means likelier |
| `panic` | #danger | the frightened run (shouting "Run!", some screaming: a `scream` stimulus, so it spreads); the rest keep their distance |
| `curious` | #spectacle, #loud | the curious and unafraid go and watch (25 at most) |
| `brave` | #danger | staff and the very bold go towards it (3 at most) |
| `camera-shy` | #camera | being filmed: the shy cover their faces and say so, the bold wave |
| `aircraft` | #aircraft | a plane overhead: most ignore it; the curious and excited look up (`lookUp`), some point (`pointUp`), a few stop and film (`filmUp`); once in 15 minutes at most |
| `fight-back` | shove | the one shoved shoves back (angry or bold) or gets away; onlookers look |
| `horn` | #horn | a horn from the traffic ([Traffic](traffic.md#horns-buses-and-deliveries)): the one honked at starts and looks; others nearby glance, fewer further off; a horn is not `#loud`, so it doesn't startle or draw the curious |
| `evacuate(place, on?, stay?)` | #alarm | everyone to the place, walking or (scared) running; they stay until the all-clear, `stay` seconds (600) after it went off, and go back all at once |

## Steps from code

`sim.behaviours.act(world, r, 'say staredAt, look 2.5', { from, x, y, z }, { id, priority, why, maxSeconds, takeOver })`
runs steps on one person now, as a reaction (it shows in the inspector with `why`). It's refused if
they're reacting to something of the same priority or more, or if they're busy (an event, a
hold) unless `takeOver` is set: then it holds them even where their schedule was holding them,
and lets them go back to it afterwards. [Annoyance](agitation.md) runs its ladder this way.

## Why someone did that

`sim.behaviours.explain(r)` (the inspector's **Thinking** line while it's recent):
`heard bang 9 m away (fear 0.62) → panic: say "Run!" loud, emit scream, flee 16 run, cower 4`.
`sim.behaviours.stats` counts stimuli, perceptions and reactions.

## Trying it first

`sim.previewStimulus(stimulus)` (or `sim.behaviours.preview(world, stimulus)`) says who would
react to it now and how, with nothing happening: no moods, cooldowns or reactions, and its own
random stream, so the world goes on exactly as if you hadn't asked.

```ts
sim.previewStimulus({ kind: 'bang', x, y, z, loud: 1, danger: 0.8, tags: ['loud', 'danger'] });
// { perceived: 41, byRule: { panic: 18, startle: 12 }, examples: ['Mia Ross: panic: say "Run!" loud, ...', ...] }
```

It's a forecast, not a promise: when the stimulus really goes off, chance rolls come out
differently, and panic spreading through screams adds more people than the first wave.

## Live

The engine panel's **Behaviours** box: pick a stimulus and set it off ahead of you (T), or ask
**Who'd react?** first (the preview above, for the same spot); paste
rules (JSON, one or a list) and **Add rules**; add a pack; **Help** shows the language. Errors say
what's wrong and what's allowed (`unknown name 'nerve' (known: patience, boldness, ...)`,
`'flee' has no 'speed' (has: distance, run)`). Messages: `behave` (rules, `pack:<name>`,
`remove:<id>`) and `emit` (a preset at a point; `dry: true` for a preview, answered with a
`preview` message); the answer is a `behaviours` message.

## Measured

On the test building (`tests/behaviours.test.ts`) and a 930-person, three-storey reference
scene:

| | |
|---|---|
| A bang in a busy corridor | 29 started, 33 panicked (fleeing, some screaming: 24 more stimuli), 16 went towards it; two minutes later nobody still reacting, and everyone reached their next room as usual |
| The fire alarm, 930 people seated | out through the one 4 m door at about 3 a second: 89% outside in five minutes, 90% in five and a half, and nobody heading back in before the all-clear |
| Same seed twice | the same reactions and state hash |
| Rules | every error reported with what's allowed |

## Limits

- One reaction at a time per person (a higher priority interrupts).
- `flee` and `hide` pick from a handful of spots away from it; they don't plan a whole escape.
- Moods change how people walk (anger, fear and excitement in their arms, steps and posture: see
  [Characters](characters.md#gait-everyone-walks-like-themselves)) but not their speed by
  themselves (a rule's `run` does).
