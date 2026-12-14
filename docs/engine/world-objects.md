# World objects

World objects are things in a map that people use and react to: **doors** that open, close and
lock, **light switches** whose lights people turn back on, and **objects people use** in passing,
such as water fountains and noticeboards. The simulation owns their state,
so they behave the same in a worker, on the main thread and in Node, and the same seed and the
same inputs give the same run. The renderer draws them from the snapshot; the player changes
them with messages to the simulation.

## Doors

### Declaring doors

Give an opening in `wallWithDoors` an id and it becomes a door:

```ts
wallWithDoors(b, 'x', -40, 40, 1.5, 0, 3.3, [
  [-28.3, 1.6, 'door-room-1', 'closed', 1],   // centre, width, id, initial state, swing
  [-18.3, 1.6, 'door-room-2', 'closed', 1],
  [5, 2.4],                                    // a plain opening: no door
]);
```

Or declare one directly with `b.door(def)`:

| `DoorDef` field | Meaning |
|---|---|
| `id` | Unique id; used by messages, tests and scripts |
| `position` | Centre of the opening at floor level |
| `width` | Opening width along the wall |
| `axis` | `'x'` if the wall runs along x, `'z'` if it runs along z |
| `depth` | Wall thickness at the opening |
| `height` | Opening height |
| `state` | `'open'`, `'closed'` or `'locked'` when the map loads (default `'open'`) |
| `swing` | Which way the leaf opens along the wall's normal: `1` towards +z for an `'x'` wall (+x for a `'z'` wall), `-1` the other way (default `1`). Visual only |
| `slide` | A sliding door (a lift's): the leaf slides aside instead of swinging |
| `glass` | A glass door: people see through it, shut or not |

Swing doors into the room rather than across a corridor: an open leaf is drawn, but nobody
collides with it.

### States

| State | People | Player | Routes |
|---|---|---|---|
| `open` | Walk through | Walks through | Through it |
| `closed` | Open it as they reach it, hesitating for the handle if it is shut; it swings shut 3 s after the last person | Opens it by walking up to it; blocked while it is less than 30% open | Through it |
| `locked` | Can't pass; wait for it (see below) | Blocked | Cut out of route planning |

A closed door opens for anyone within `openRadius` (1.4 m) of it who is going through it, at
`swingSpeed`: someone in the doorway, or moving towards the wall across it, within half a metre
of the opening along the wall. People walking past along the wall (a front door on a busy
pavement) don't open it. NPCs reaching a
shut door pause for `handleSeconds` (0.5 s) while it starts to swing. Because closed doors stay
in route planning and cost only that hesitation, closing every door in a building barely changes
how people move; it changes what the player sees and hears.

### Doors and sight

A door's leaf hides what's behind it (`WorldObjects.blocksSight(ax, ay, az, bx, bz)`): a line of
sight is blocked if it crosses the leaf as the renderer draws it, at its current openness. Shut,
the leaf covers the doorway; a swinging leaf part open hides only the part it still covers; wide
open (turned 0.95 of a right angle back against the wall), nothing; a sliding leaf hides as much
as hasn't slid away. Glass doors (`glass: true`) never hide anything. Only doors on the same
storey (within 1.5 m) count, found through a coarse grid, so the check costs little. Every sight
check in the engine uses it ([Perception](perception.md#sight)).

Someone can **hold a door** open for the person behind (`holdOpen(i, t, seconds)`, the event
native `holdDoor`): a shut door stays open as if someone were going through it. See
[Small moments](small-moments.md).

### How locking works

Locking is cheap and needs no navmesh rebuild:

1. **At build time** each door's footprint is marked as its own navmesh area (`DOOR_AREA`), so
   the polygons in the doorway belong to that door and nothing else. Their ids are kept per door
   (`NavWorld.doorPolys`).
2. **Locking** sets `LOCKED_FLAG` on those polygons (`setDoorLocked(nav, id, locked)`). Every
   route query passes `NavWorld.filter`, which excludes that flag, so a locked doorway is simply
   not there for route planning. The Detour backend's crowd excludes the same flag.
3. **Routes through it are replanned** for everyone near the door (`replanNear`, within half the
   door's width plus 1 m), and the crowd gets a temporary wall segment across the opening
   (`setBlockers`) so nobody already committed to the doorway steps through it.

People heading somewhere that still has another way in simply take it.

### When there is no other way

If a locked door cuts someone off from where they are going, they do what people do: go to the
door and wait.

- **Where they wait.** The engine finds the locked door in the way (of the nearest four on the
  floor of either end of the route, the one with exactly one side reachable) and routes them to
  a point 0.9 m from it on their side (`DOOR_PARAMS.waitOffset`). Without that, Detour's own
  fallback, the reachable point nearest the destination, can be in the next room through a
  wall, or on another storey. If no locked door explains it, they go as close as they can on the
  same storey, and never to another storey.
- **How they stop.** A crowd agent whose destination is unreachable stops within
  `blockedRadius` (2.5 m) of the end of its route, or where it stalls within twice that, so a
  crowd at a locked door gathers loosely instead of everyone pushing for one spot.
- **Waiting nearby.** If the destination is a place and they are near its doorway, they stand
  aside near it the way people waiting to go in do: by a wall, out of the way (see
  [Let them out first](population.md#let-them-out-first)).
- **Trying again.** A blocked NPC re-checks its route every 4 s (`BLOCKED_RETRY_SECONDS`). While
  there is still no way through and it is already within 7 m of the best point it can reach, it
  stays where it is; when the door opens, it goes.

People shut *inside* behind a locked door gather by the door, on the inside, and come out when
it is unlocked. Locking is two-way: there is no exit-only (panic bar) door yet.

Measured, in a 930-person scheduled change-over over three storeys: locking one room's door at the
change leaves exactly two groups unseated, the 28 people shut in and the 28 queuing outside.
Everyone else is seated on schedule. When the door is unlocked, both groups are seated within
three minutes.

## Light switches

A switch controls one place's lights:

```ts
b.lightSwitch({
  id: 'light-room-1',
  place: 'room-1',                            // the place whose lights it controls
  position: { x: -27, y: 1.2, z: 1.63 },      // the plate on the wall
  use: { x: -27, y: 0, z: 2.2 },              // where someone stands to use it
  restoreRoles: ['manager'],                  // who turns the lights back on
});
```

| `SwitchDef` field | Meaning |
|---|---|
| `id` | Unique id |
| `place` | The place whose lights it controls |
| `position` | Where the switch plate is (the player aims at this) |
| `use` | Where an NPC stands to use it, on the navmesh |
| `on` | Initial state (default on) |
| `restoreRoles` | Record roles that turn the lights back on when they find them off |

When the player switches a place's lights off, people settled in it (seated, standing at a slot,
or in the place) look round at the player for 2.5 s. After a reaction delay
(`LIGHT_PARAMS.reaction`, 3–7 s), the nearest person with a restoring role who is settled in the
place gets up, walks to the switch, takes 1 s to use it, and goes back to their slot. Nobody
else takes their seat while they are away: the reservation is kept. If nobody with a restoring
role is there, the engine looks again every 5 s, so the lights come back on when one arrives. An
errand that hasn't finished after 90 s (`errandTimeout`) is abandoned and someone is picked
again.

The renderer draws a switch plate and one ceiling lamp per switch, at the centre of its place,
glowing while the lights are on. The few lit places nearest the camera on the viewer's storey
(at most four) also get a real point light. Switching lights off doesn't darken a room's
ambient lighting yet.

## Objects people use

A slot with `use` is something people stop at for a while: a water fountain, a noticeboard, a
vending machine, a window with a view. It belongs to a place like any other slot:

```ts
b.place({
  id: 'corridor-1', name: 'Corridor', kind: 'corridor', rect: [-39.5, -1.3, 39.5, 0.9], y: 0,
  slots: [
    { position: { x: -1.5, y: 0, z: -0.6 }, yaw: 0, kind: 'stand', tag: 'fountain', use: [3, 6] },
    { position: { x: 13.8, y: 0, z: -0.8 }, yaw: 0, kind: 'stand', tag: 'noticeboard', use: [5, 15] },
    { position: { x: 14.6, y: 0, z: -0.8 }, yaw: 0, kind: 'stand', tag: 'noticeboard', use: [5, 15] },
  ],
});
```

`use` is how long one use takes, in seconds (random in the range); `yaw` is the way the user
faces. The slot's geometry (the fountain, the board) is ordinary map geometry.

People wandering in the place use them. Each time a wanderer decides where to go next, there is
a 30% chance (`USE_CHANCE`) that it goes to the nearest free object in the place instead, within
30 m and on the same storey. It reserves the object, walks to it, stands at it facing `yaw` for
the use time, and wanders on. It doesn't use anything again for at least 60 s. One person uses
an object at a time; anyone else finds another one or carries on wandering. Someone who can't
reach an object within 45 s gives up on it.

Someone standing at an object (or at any standing slot) is an obstacle: passers-by steer round
them and can't push them off the spot. Seated people are left out of steering, so rows of seats
don't clog the aisles.

Slots with `use` are never handed out as someone's seat or standing spot, unless a schedule
asks for one by index or tag.

Measured, in a 930-person break of 20 minutes with 23 objects spread over three storeys and a
yard: 297 different people used an object, about 6 at any moment and 13 at most.

## Errands

Restoring the lights is built on a general schedule feature that any world object can use: an
**errand** takes someone away from what they are doing for a moment and brings them back.

```ts
schedules.startErrand(record, agent, spot, t, crowd, () => { /* the action happens */ });
```

The NPC must be settled (`schedules.settledIn(record)` returns its place). It leaves its slot but
keeps the reservation, walks to `spot`, spends 1 s there, the callback runs, and it returns to
its slot (or to its place). `schedules.onErrand(record)` tells you whether it is still out.

## Player interaction

From code, use the simulation directly:

```ts
sim.doorAction('door-room-1', 'lock');   // 'toggle' (open <-> closed) | 'lock' | 'unlock'
sim.lightAction('light-room-1', false);
```

or send the same through the simulation host from the main thread:

```ts
host.send({ type: 'door', id: 'door-room-1', action: 'lock' });
host.send({ type: 'light', id: 'light-room-1', on: false });
```

Unlocking leaves a door closed. Toggling a locked door does nothing.

Each snapshot carries the objects' state as `world`:

| Field | Layout |
|---|---|
| `doors` | `Float32Array`, two values per door in map order: state code (0 open, 1 closed, 2 locked) and openness (0 shut to 1 fully open) |
| `lights` | `Uint8Array`, one value per switch in map order: 1 on, 0 off |

The built-in player client targets the door or switch the player is looking at, within 2.6 m
and 0.45 rad of the view centre, and shows a prompt. **E** opens or closes a door or flips a
switch, **L** locks or unlocks a door, and touch devices get a **Use** button. Locked doors
show a red mark on the leaf.

## Parameters

| Parameter | Default | Meaning |
|---|---|---|
| `DOOR_PARAMS.openRadius` | 1.4 m | People going through it, or the player, this close open a closed door |
| `DOOR_PARAMS.closeAfter` | 3 s | A closed door swings shut this long after the last person |
| `DOOR_PARAMS.swingSpeed` | 2.5 /s | Fraction of fully open per second |
| `DOOR_PARAMS.handleSeconds` | 0.5 s | Hesitation at a shut door |
| `DOOR_PARAMS.waitOffset` | 0.9 m | How far from a locked door (past its frame) people wait |
| `LIGHT_PARAMS.reaction` | 3–7 s | Delay before someone reacts to the lights going off |
| `LIGHT_PARAMS.errandTimeout` | 90 s | Abandon an errand after this long and pick someone again |
| `CROWD_PARAMS.blockedRadius` | 2.5 m | Stop this close to the end of a route that can't reach its destination |
| `BLOCKED_RETRY_SECONDS` | 4 s | How often a blocked NPC re-checks its route |
| `USE_CHANCE` | 0.3 | Chance a wanderer goes to use a free object when choosing where to go next |

## Limits

- Locks are two-way; there is no exit-only door.
- An open leaf is visual: people and the player pass through the space it swings into.
- Lights are a state, a lamp and a few point lights; the room's ambient light doesn't change.
- Objects people use have one user at a time and no queue; there is no notion of need (thirst)
  yet, only chance.
- With the Detour backend, locked doors are excluded from routes, but there is no
  waiting-at-the-door behaviour: Detour has no notion of an unreachable destination.
