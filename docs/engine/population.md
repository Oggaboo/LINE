# Population

The population layer decides *who* is in the world and *what they are doing*; the
[crowd](crowd.md) decides how their bodies move. Everything here is deterministic and runs in
the simulation thread.

A map gets its population in one of two ways:

- **Scenario** (`MapDef.scenario`): a fixed cast of NPC records, each with a schedule, driven
  by the world clock.
- **Ambient**: any number of anonymous wanderers (0 to 100,000), resizable at runtime.

## NPC records

A record is an NPC's persistent identity. It exists whether or not the NPC currently has a
body in the world, and the body is always rebuilt from it the same way.

```ts
interface NpcRecord {
  id: number;                    // stable; the renderer looks up appearance by it
  name: string;
  role: string;                  // free-form group, e.g. "visitor", "staff"
  kind?: string;                 // a kind of person (see Kinds of people)
  appearance: Appearance;
  speed: number;                 // preferred walking speed, m/s
  departure: [number, number];   // seconds to wait before leaving for the next block: [min, max]
  schedule: ScheduleDef | null;  // null: ambient wandering
  home?: string;                 // place id where the NPC starts
  group?: number;                // friend group (see Friend groups)
  personality?: Partial<Personality>; // patience, boldness, politeness, curiosity, conformity, temperament, 0..1
  authority?: number;            // 0..1: how readily others do what they say
  age?: number;                  // years (drawn from the id, 18 to 75, if missing)
  circles?: string[];            // people sharing one are acquaintances (a workplace, a building)
  routines?: string[];           // people sharing one are familiar strangers (the same train)
  approach?: { lines?: string[]; stop?: number }; // approaches passers-by (a leafleter)
  wear?: string;                 // a WEAR id: 'smart', 'hiVis', 'security', 'police'... (default 'own')
  carry?: string;                // a CARRY id: 'coffee', 'box', 'bat'... (default 'none')
}
```

`age`, `circles`, `routines` and `approach` are read by [Strangers and passers-by](encounters.md);
`wear`, `carry` and `temperament` by [Annoyance and signals](agitation.md).

Traits a record leaves out are drawn from its id, the same every run (`personalityOf`). The
[reaction system](reactions.md) uses them, and `authority`: people with it step in when they
see or hear a crowd held up.

**Holds.** `sim.hold(r, spot, yaw)` takes a record out of its schedule to stand at a spot,
solid, until `sim.release(r)`; its schedule carries on underneath (it will be late), and its
seat stays reserved. Events use holds to set up situations ([Reactions](reactions.md#holds)).

### Appearance

```ts
interface Appearance {
  skin: number; shirt: number; pants: number; hair: number; // colours, 0xRRGGBB
  hairStyle: number;   // 0 bald, 1 short, 2 long, 3 bun
  height: number;      // scale, 1 = average adult
  width: number;       // build
  seed: number;        // per-NPC variation (idle sway phase, initial heading)
  jacket?: number;     // a jacket over the shirt (0xRRGGBB); none if left out. Long sleeves
  jacketOpen?: boolean;// worn open: the shirt shows down the front
  longSleeves?: boolean;
  bareLegs?: boolean;  // bare below the knee: shorts or a skirt
  shoes?: number;      // 0xRRGGBB; else near-black (SHOES)
}
```

- `appearanceFor(seed)` generates a varied, plausible look from a number: weighted skin tones
  and hair colours, a clothing palette, height and build distributions. The same seed always
  gives the same look.
- Override any field for uniforms, work clothing or a named character; `rgb('#24324f')`
  parses a colour and `shadeColour(c, k)` varies its brightness.
- `appearanceFor` leaves the clothes fields out (no jacket, short sleeves, trousers, dark shoes);
  kinds and scenarios set them.
- `packAppearance(a, out, offset, gait)` writes the 12-float form (`APPEARANCE_FLOATS`) the
  renderer uses: the look, the jacket and shoe colours, the clothes as bits (`clothingBits`), and
  the person's packed gait traits (see
  [Characters](characters.md#gait-everyone-walks-like-themselves)). The simulation sends the whole
  roster once, when the map loads; the renderer then looks
  up each NPC by the record id in the snapshot. NPCs keep their look whichever body or buffer
  slot carries them.

### Looks by age

`appearanceFor(seed, age)` gives hair that goes with an age; without an age, a look is as it
always was. `lookByAge(look, age)` does the same for a look already drawn (keyed on its `seed`,
so the same look at the same age always gives the same hair):

- **Grey:** each person starts to grey at their own age (`LOOKS.greyFrom`, about normal, mean 45,
  sd 8) and is as grey as they'll get `LOOKS.greyOver` (25) years later; the hair is their natural
  colour mixed towards `LOOKS.grey`, so it goes grey gradually. `greyness(look, age)` gives how
  far (0 to 1).

  | | Under 30 | 30s | 40s | 50s | 60 and over | At least half grey at 50 |
  |---|---|---|---|---|---|---|
  | Some grey, these values | 0.5% | 12.5% | 50% | 88% | 99.7% | 18% |
  | Measured | 0 of 51 | 19.5% | 53.6% | 85% | 97% | 6 to 23% |

  Measured: a market sample of 307 adults, by inspection (Anaba et al.); at least half grey
  across several origins (Panhard et al. 2012). Each band is within two standard errors.
- **Bald on top** (`LOOKS.baldByAge`): none under 18, 0.5% at 30, 3% at 50, 5% at 60, 8% from 75,
  men and women together. Most hair loss is thinning, which the bodies don't draw; clear baldness
  (Norwood VI to VII) is 0.9% of men 25 to 36 (Nyholt et al.), the one anchor. Above that age the
  values are estimates.
- **Shaved:** 2% of adults from 18 to 65 (`LOOKS.shaved`), whatever their age: a choice. An
  estimate.

### Kinds of people

A kind (`src/population/kinds.ts`) is who someone is, as data:

```ts
interface KindDef {
  note: string;
  age?: [number, number];        // years, drawn evenly for records without an age
  shirts?: number[];             // top colours (0xRRGGBB): one picked, its shade varied
  trousers?: number[];
  jackets?: { share: number; colours: number[]; open?: number }; // who wears one; share open
  longSleeves?: number;          // share in long sleeves
  bareLegs?: number;             // share with bare legs (shorts or a skirt)
  shoes?: number[];              // shoe colours
  wear?: Record<string, number>; // WEAR ids by weight ('own': their own clothes)
  carry?: Record<string, number>;// CARRY ids by weight ('none')
  personality?: Partial<Record<keyof Personality, [number, number]>>; // ranges
  pace?: [number, number];       // walking speed, m/s: [mean, sd], kept within 0.7 to 2.0
}
```

| Function | Does |
|---|---|
| `dressAs(rec, kind)` | Looks only: tops, trousers, a jacket (or none; open or closed), sleeves, bare legs and shoes from the kind's colours and shares, and hair for the record's `age`. Sets `rec.kind`. Nothing the simulation reads changes |
| `applyKind(rec, kind)` | `dressAs`, then fills what the record leaves out: an age in range, what they wear and carry, traits in the kind's ranges (each trait drawn from the id as usual, then placed in the range), and the kind's pace, which replaces `speed`. These change behaviour |
| `defineKind(id, def)` | Adds a kind or changes one (`KINDS`) |

Everything is drawn from the record's id, never from a scenario's generator: applying a kind
moves nobody else's draws, and the same record always comes out the same. The kinds that come
with the engine (office worker, manual worker, courier, shop worker, retired, child, undergraduate,
tourist) use estimated colours and shares for a mild, dry morning; a map can change them or add
its own (a cold or a hot day changes jackets, sleeves and bare legs most).

**Dressed alike.** The expected number of pairs among 100 people whose clothes match (each colour
within ΔE 10), for a crowd three quarters office workers and the rest of every other kind:

| | At a glance (top and trousers) | Whole outfit (also the chest strip, sleeves, legs, shoes) |
|---|---|---|
| The general palette, no kinds | 42 | 42 |
| Kinds, shirts and trousers only | 134 | 134 |
| Kinds with jackets, sleeves, bare legs and shoes | 99 | 6 |

A kind's palette is narrower than the general one (office workers dress darkly), so a crowd of
kinds looks more alike at a glance; the clothes bring whole-outfit matches down twentyfold. How
alike a real street looks hasn't been measured here: the colours are estimates.

### Bodies

A record doesn't always have a body. Near the player it does; elsewhere it carries on abstractly
(departing, travelling and taking seats on time, without a crowd agent). See
[Chunks and population LOD](lod.md).

## The world clock

Time of day in seconds since midnight (`hm(9, 45)` is 09:45; `formatTime(t)` gives
`"09:45:00"`). It advances with the fixed tick. Fast-forward runs more ticks per second, so
movement is identical at ×1 and ×16.

`Simulation.jump(time)` sets the clock and **settles** everyone as if the day had run: in their
seat, at their spot or somewhere in their wander place if they're there by then; still where
they were if they haven't left yet; partway along their route, walking, if they're on the way.
Speeds, pausing, jumping, timed events, the sun and aircraft are in [Time](time.md).

## Schedules

A schedule is a sorted list of blocks. Each block says "be at this place, doing this, from
`start` to `end`":

```ts
interface ScheduleBlock {
  start: number;            // seconds since midnight
  end: number;
  label?: string;
  activity: Activity;
}

interface Activity {
  place: string;            // place id
  mode: 'seat' | 'stand' | 'wander';
  slot?: number | string;   // a slot index, a slot tag, or omitted for any free slot
  fallback?: Activity;      // what to do instead when no suitable slot is free
}
```

| Mode | Behaviour |
|---|---|
| `seat` | Walk to a seat slot of the place and sit down facing the slot's yaw |
| `stand` | Walk to a standing slot and stand facing its yaw |
| `wander` | Walk between random spots in the place, pausing at each (first pause 3–12 s, then 6–25 s between moves) |

The block in effect at time t is the first block whose `end` is after t. Before its first block
starts, an NPC is already on its way there.

**Fallbacks.** A seat or stand activity can name a `fallback`, used when no suitable slot is free
at departure (and when settling after a jump): "a seat in the canteen, or else eat outside":

```ts
{ place: 'canteen', mode: 'seat', fallback: { place: 'square', mode: 'wander' } }
```

Without a fallback, an NPC that finds no free slot spends the block in the place without one.

**Settling in crowded places.** An NPC heading for a spot rather than a slot (wandering, or
without a slot) settles where it is once it has been inside its destination place for 10 s
(`SETTLE_SECONDS`), even if it hasn't reached the exact spot. In a packed space, people stop once
they are in rather than shoving through to a particular square metre.

### Departures

When a block ends, each NPC waits a personal departure delay before leaving, drawn from its
record's `departure` range by a stable hash of the record id and block index. A scheduled
change-over therefore produces a realistic surge spread over the range, not everyone moving on the
same tick, and the same NPC leaves at the same moment on every run.

### Phases and statistics

Each scheduled NPC is in one phase at a time: *waiting* to leave, *travelling*, *at its slot*,
*at its place* (wandering), *waiting beside its slot* for the previous user to leave,
*waiting* outside its place, *blocked* (its destination can't be reached, say behind a locked
door; see [World objects](world-objects.md#when-there-is-no-other-way)), out on an *errand*, or
*using* an object while wandering.
`Simulation.scheduleStats` (and the engine panel) reports:

| Field | Meaning |
|---|---|
| `scheduled` | NPCs with a schedule and a body |
| `atSlot` | Seated or standing at their slot |
| `atPlace` | In their wander place |
| `travelling` | On the way (including waiting beside a slot, waiting to go in, or blocked) |
| `waiting` | Still in their departure delay |
| `late` | Travelling to a seat or stand block that has already started |

## Slots

Slots are the engine's smart objects: seats and standing spots that one NPC uses at a time.

- **Choosing.** A numeric `slot` asks for that index (a seating plan); a string asks for the
  first free slot with that tag (`'counter'`, `'front'`); no `slot` takes the first free slot of
  the right kind.
- **Reservation and occupancy are separate.** A reservation says who uses a slot *next*;
  occupancy says who is on it *now*. When a block ends, the NPC's reservation is released
  immediately, so the next user can claim the seat while the current one is still sitting out
  their departure delay.
- **Approach.** NPCs walk to within 1.2 m of their slot (`APPROACH_RADIUS`); the enter
  transition then eases them onto it and sits them down. A slot doesn't need to be exactly on
  the navmesh, and the last metre never depends on steering through a packed row.
- **Hand-over.** An NPC that arrives while the previous user is still on the slot waits beside
  it and takes it the moment it frees up. After 60 s (`SLOT_WAIT_LIMIT`) it gives up and uses
  the place freely.
- **Unreachable slots.** After three attempts to reach a slot, the NPC releases it and
  wanders in the place instead.
- **Objects people use.** A slot with `use: [min, max]` is something wanderers stop at for a
  while (a fountain, a noticeboard). See [World objects](world-objects.md#objects-people-use).

## Let them out first

People going into a room let the people coming out go first, and the engine does the same,
person by person rather than by rule:

- **Seeing it.** Someone heading into a place looks at its doorway (the point of the place's
  outline nearest its entry). Anyone inside the place within 4 m of the doorway who is moving and
  on their way somewhere else counts as "coming out". Nobody counts people they can't see
  (someone still packing up at the back of the room), or someone standing stuck in the doorway:
  you'd go round them.
- **Stepping aside.** If anyone is coming out, an arrival within 7 m stands aside to wait.
  Everyone does this, bold or not; it's the norm. Only once out of the place they're leaving
  themselves, so two groups swapping rooms never wait on each other.
- **Where they stand.** They pick a spot near the doorway but clear of its mouth (1.4 m), in the
  space just outside the door (the corridor outside a room; never a stair lobby, a stair or
  the room across the way: see [Spaces](navigation.md#spaces)), at least 0.6 m clear of every
  other doorway and 2 m clear of every throughway (an opening between two passages, such as a
  stair lobby's door onto the corridor: `WAIT_PARAMS.throughwayClear`), and by a wall or railing
  if there's one close. They face the door. They avoid where people
  have been walking: everyone keeps a short memory of the foot traffic around them, so nobody
  waits in front of a stairwell or another room's door during a change-over. They keep about
  0.8 m from others waiting (strangers' personal space), and prefer short walks. Waiting people
  on railway platforms choose spots the same way: by walls and obstacles, away from where others
  walk, more so the longer they wait ([trajectory study](https://arxiv.org/pdf/2303.07783);
  [waiting pedestrians in the social force model](https://www.diva-portal.org/smash/get/diva2:784672/FULLTEXT01.pdf)).
- **Shifting.** Every few seconds they check their spot. If they were jostled well off it, pushed
  into a doorway or onto stairs, someone is standing on it, or people keep walking through it,
  they move.
- **Going in.** They go when it looks clear to them: patient people when nobody is coming out,
  bold ones while one or two still are. Patience runs out: every 15 s of waiting, they put up
  with one more person still coming out. Each waits a moment first (0.3–2.5 s), so a waiting
  group doesn't move as one.

Tunables are in `WAIT_PARAMS` (`src/population/schedule.ts`). People shut out by a locked door
wait the same way (see [World objects](world-objects.md#when-there-is-no-other-way)).

## Out of sight

Most of a city's people are indoors most of the time, in buildings whose insides you never
see. A place marked `hidden` (see [Maps](maps.md#buildings-and-entrances)) is one of those
insides: nobody in it has a body, and nobody needs one.

- **Indoors, no body.** Someone settled in a hidden place (at home, at their desk upstairs) is
  abstract wherever the player is, even beside the front door. Their schedule runs as usual.
- **Coming out.** When their next block starts they get a body at the back of the entrance
  room (the foot of the stairs, the lift car) and walk out through its door, which opens for
  them. A body appears there even in view: the door is shut, so nobody sees them arrive behind
  it. While the door is open and the player can see into the room through it, nobody else
  sets off from inside: they wait (checking twice a second) until it has swung shut, so nobody
  appears in an open doorway in front of you.
- **Going in.** People going into a hidden place walk through its door into the room and lose
  their body there once nobody can see them do it: the door has shut behind them, or the player
  can't see into the room through the opening (an exact line-of-sight check through the
  doorway, not just "the door is in view", so a busy entrance seen from an angle doesn't fill up
  with people waiting to vanish). Someone whose arrival the player is watching stays until they
  can't be.
- **Lifts.** A lift is a hidden place behind sliding doors. People leaving a building with a
  lift come down in it a car-load at a time: give the leaving step `departs` from
  `liftTrips` (see below) and they come out together as each car arrives.
- **Groups.** Friends leave and arrive together as anywhere; each gets their body at the
  entrance as they set off.
- **Ways off the map.** A hidden place without a door is a spot out of sight in the open (a
  pavement going on round a corner, see [Streets](streets.md#streets-that-go-off-the-map)):
  people come into the map there and leave it there, but only while the spot is out of view.

`Simulation.indoors(r)` says whether record `r` is in a hidden place (settled or waiting to
leave). The LOD rules for indoors are in [Population LOD](lod.md#indoors).

## Buildings: who lives and works there

`src/population/buildings.ts` turns a building's size and use (`BuildingDef`, see
[Maps](maps.md#buildings-and-entrances)) into people, for scenarios to give days to. Nothing
there decides anyone's day.

| Function | Gives |
|---|---|
| `grossArea(b, use?)` | Floor area of the building's storeys of a use (m²): all of them, or all but the ground floor when the ground floor has another use |
| `flatsIn(b)` | Flats: gross area × `efficiency` ÷ average flat size |
| `households(b, rng)` | One household size per occupied flat, drawn from the size shares |
| `desksIn(b)` | Desks: gross area × `efficiency` ÷ floor area per desk |
| `officeWorkersToday(b, rng)` | How many of those desks' people come in today (each with chance `present`) |
| `liftTrips(b, rng, from)` | A `departs` schedule for leaving by lift: a car every 40 to 90 s (by height), its people out over 1 to 4 s |

The defaults (`OCCUPANCY`), with their sources:

| Parameter | Default | Source |
|---|---|---|
| Flats: share of gross area inside the flats | 0.8 | residential blocks are commonly 70 to 85% net to gross |
| Flats: average flat | 60.3 m² | English Housing Survey 2023 (via Nationwide) |
| Flats: share lived in | 0.97 | about 3% of homes stand empty |
| Flats: household sizes 1 to 8 | 51.7, 28.8, 10.7, 5.7, 2.0, 0.7, 0.2, 0.2% (mean 1.81) | Census 2021, England, households in flats |
| Offices: net internal share of gross | 0.8 | offices are about 80 to 85% |
| Offices: floor area per desk | 9.6 m² | British Council for Offices occupier density study (2018) |
| Offices: share of desks in use on a mid-week day | 0.61 | Kastle's Tuesday average (51 to 71%), as cited by the BCO's 2025 review |

The lift's round trip is a guess. Pass your own parameters to any of these for another place
or period.

## Visitors: who comes in, by kind and hour

People who don't live or work on the map but come through it (`src/population/visitors.ts`). A
table gives, for each kind, how many arrive an hour through the day, where they come in, where
they go and for how long:

```ts
interface VisitorDef {
  kind: string;                         // a KINDS id
  perHour: Array<[number, number]>;     // [time, arrivals an hour], straight lines between; none outside
  from: string[];                       // places they come in from (beyond the map)
  to?: string[];                        // where they go; without it, through: out by another of `from`
  mode?: 'wander' | 'seat' | 'stand';   // what they do there (default wander)
  slot?: number | string;
  stay?: [number, number];              // how long (s), then out by one of `from`; without it, they stay
  label?: string;                       // what their plan calls it
  purpose?: string;                     // why they're out, for tripStarts
}
```

`visitorPlans(table, { start, until, travel, depart, rng })` draws the arrivals (a Poisson process
at each row's rate) and gives each a plan that sets off from where they come in at that time: the
scenario makes the records, and `applyKind` makes them that kind of person. `rateAt(points, t)`
reads a rate.

**Trip starts.** `tripStarts(records, { from, until, bin, purpose, planned? })` counts, from the
schedules alone, when people set off and why: when a block ends plus their delay getting going
(`departureDelay(rec, block)`, the delay the schedule itself waits), or with `planned`, at the
block's end. Someone held by an event leaves later than this. `purpose(rec, block, index)` names
the trip to `block`, or null to leave it out. For checking a map's day against travel surveys'
trip-start times by purpose: compare trips from home, since a survey counts a trip from its
start (someone off a train is part-way through theirs).

## Friend groups

Records with the same `group` are friends (`NpcRecord.group`). Friends:

- **leave together**: one departure delay for the whole group, plus a second or two each to
  gather;
- **walk together**: at the pace of the slower ones, abreast when there's room and in file in a
  crowd (see [Crowd](crowd.md#walking-together));
- **wait together**: waiting to go in, friends stand within about a metre of each other rather
  than a stranger's 0.8 m apart, so a group waits as a cluster;
- **hang about together**: wandering in the same place, the first of them there (the anchor)
  goes where it likes; the others gather round it on a circle about a metre out, facing in, a
  conversation circle, and follow when it moves on.

Scenarios decide who's friends with whom and what friends do together (where a group spends a
break, say): give the members the same choices.

## Scenarios

A scenario creates the records for a map:

```ts
interface Scenario {
  id: string;
  create(map: MapDef, rng: Rng): ScenarioInstance;
}

interface ScenarioInstance {
  name: string;
  records: NpcRecord[];
  start: number;                                       // clock time at load
  moments: { label: string; time: number; event?: string }[]; // shown in "jump to"
  periods: { label: string; start: number; end: number }[]; // labels for the clock readout
  events?: Record<string, () => ScenarioEvent>;        // situations a moment can start
  timed?: TimedDef[];                                  // things at set times (see Time)
  flights?: FlightDef[];                               // aircraft overhead (see Time)
}
```

A moment with an `event` starts that event when jumped to: an event picks people and holds
them somewhere (a group chatting in a doorway, say), and the engine's reactions do the rest.
See [Reactions](reactions.md#events).

Register scenarios in `SCENARIOS` (`src/scenarios/index.ts`) and name one in a map's
`scenario` field. `create` receives the map (to find places by kind, count rooms and so on)
and a random stream forked from the world seed, so a scenario is fully reproducible. See
[Getting started](getting-started.md#your-first-scenario) for a complete example.

## Ambient populations

Maps without a scenario get wanderers. Their behaviour is tuned to pedestrian data:

| Setting | Value |
|---|---|
| Free walking speed | mean 1.34 m/s, SD 0.26 |
| Pause on arrival | 2–8 s; a quarter stop for 10–25 s |
| Trip length | 90% within about 70 m, 10% anywhere on the map |
| Growth | at most 2,000 new NPCs per tick, so adding thousands never stalls a tick |

## Measured behaviour

Scheduled change-over: 926 seated NPCs swap between 35 rooms of 28 seats spread over three storeys
(three switchback stair cores with 2 m lanes, 1.6 m room doors, 3 m corridors with lockers),
departure delays of 0–45 s. Mean of four seeds:

| Time after the change | Seated |
|---|---:|
| 3 min | 75% |
| 4 min | 95% |
| 5 min | 99.8% (everyone seated in 4.7 to 6.0 min) |

People spread over the three stair cores by route choice (see
[Navigation](navigation.md#choosing-between-staircases)); crowds slow down with density and keep
moving (see [Crowd](crowd.md#step-space-dense-crowds-that-keep-moving)); and people waiting to go
into a room stand aside by the doorway until the people coming out are out.

The full simulation tick (schedules and crowd) for these 930 NPCs averages 0.3 ms in Node; the
schedule system itself is a single O(n) pass per tick.

Stair capacity dominates: the same population with two stair cores instead of three reached
only 61% seated at 5 minutes and 79% at 9. Plan about one 2 m switchback core per 300 people
who change floors at the same time.
