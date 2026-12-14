# Perception

What NPCs notice, and how they react. Perception runs only when something happens near people
(the player close by, a sound), so it costs nothing in a quiet crowd.

## Sight

NPCs see along clear lines of sight: a straight line that leaves the walkable area (a wall, a
railing, the edge of a drop) is blocked. The test reuses the navmesh boundary that steering
already reads (`edgesNear`, `clearOfEdges` in `src/nav/navdata.ts`).

- **Doors.** A shut door hides what's behind it: its leaf is tested as the renderer draws it,
  so a door partly open hides only the part of the doorway it still covers, and a door wide open
  hides nothing. A glass door (`DoorDef.glass`) hides nothing. This holds for every sight check
  (`sees`, behaviours' `lineOfSight`, glances at the player). See
  [World objects](world-objects.md#doors-and-sight).
- **Glancing at the player.** NPCs within 5 m of the player who are roughly facing them, and can
  see them, glance at them (one in three doesn't). Nobody glances at the player through a wall
  (`tests/groups.test.ts`).

## Hearing

A sound is heard through the [space map](navigation.md#spaces): it carries through a room and
out of its doorways, fading with every doorway, and not between storeys. How far depends on how
loud it is. A shout (loudness 1):

| Where the listener is | Heard within |
|---|---:|
| The same space (the room, the corridor) | 30 m |
| One doorway away (the corridor outside a room: room, doorway, corridor) | 15 m |
| Two doorways away (the room across the corridor) | 8 m |
| Further, or on another storey | not heard |

Quieter sounds carry proportionally less: a polite "excuse me" (0.25) 7.5 m in the same space,
an order (0.8) 12 m through a doorway. On maps without a space map, a sound is heard within
20 m × loudness on the same storey. `sim.hears(from, to, loudness)` answers for any two points.

Event scripts also hear **through walls** (`EventWorld.hears`, see [Events](events.md#the-natives)):
a sound not heard clearly is heard **muffled** within 12 m × loudness on the same storey, so
raised voices reach the rooms either side, and people there glance at the wall.

What people say is a sound like this ([Reactions](reactions.md#speech)): the person spoken to
looks round, and so does anyone in earshot of a complaint or an order. A crowd held up behind
someone in its way makes a noise that grows with its size and its annoyance; people with
authority who hear it come to see.

Everyone who hears it turns their head towards it after their own reaction time (0.2 to 0.8 s,
so a room doesn't turn as one) and looks for 2.5 s; seated people too.

```ts
sim.shout(x, y, z);   // returns how many heard it
sim.playerShout();    // at the player's position
host.send({ type: 'shout' });
```

**The player's shout**: Q, or the Shout button on touch screens. Measured
(`tests/groups.test.ts`): a shout in a seated room is heard by everyone in it, by nobody in the
room two doors along, and by nobody on the floor above.

## Limits

- Sight is used for glances and for noticing a backup so far; people don't yet see each other
  for following a friend who's out of reach, or noticing a fight.
- Walls damp sound only by the doorway count (and the muffled distance for events), and apart
  from someone with authority coming to clear a backup and passers-by stopping to watch an
  event, people only look; nobody yet moves away from a sound.
