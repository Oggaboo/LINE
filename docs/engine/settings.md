# Settings

The kind of place someone is in, and the norms that come with it. People slip into a place's
standing patterns of behaviour as they arrive (Barker's *behaviour settings*): quiet in a lift,
chatty at a counter, heads down at desks, unhurried on a promenade. `src/social/settings.ts`.

A place names its setting (`PlaceDef.setting`); open ground has the map's (`MapDef.setting`,
default `street`). The `street` norms are all neutral, so a map that names no settings behaves
exactly as before.

## Norms

| Norm | Meaning |
|---|---|
| `voice` | How loudly people talk: multiplies a line's loudness (a shout stays a shout) |
| `strangers` | How readily people speak to, greet or nod at strangers |
| `gaze` | How much people look at each other |
| `personal` | Personal space kept from strangers when standing (m) |
| `pace` | Walking pace, against a person's own |
| `queue` | People waiting here form a line rather than a cluster |
| `stand` | Where people who stop prefer to stand: `edge` (walls, doorways, shop fronts) or `any` |
| `outdoors` | Under the open sky: people here see and hear what's overhead (a plane, fireworks; see [Time](time.md#aircraft)) |

## The engine's settings

| Setting | Voice | Strangers | Gaze | Personal | Pace | Queue | Stand | Outdoors | What it is |
|---|---|---|---|---|---|---|---|---|---|
| `street` | 1 | 1 | 1 | 0.8 | 1 | no | edge | yes | people with somewhere to be |
| `leisure` | 1 | 1.2 | 1.3 | 0.8 | 0.75 | no | edge | yes | a street people stroll |
| `service` | 0.8 | 1.5 | 1 | 0.6 | 1 | yes | edge | no | a counter: queue, order, talk to the staff |
| `workplace` | 0.6 | 0.7 | 0.8 | 0.8 | 0.9 | no | edge | no | desks: quiet, greet the people you know |
| `lift` | 0.4 | 0.3 | 0.3 | 0.4 | 1 | no | any | no | silence, eyes front |
| `home` | 0.8 | 0.5 | 1 | 0.8 | 0.8 | no | any | no | the people here are family |
| `transit` | 0.8 | 0.5 | 0.6 | 0.8 | 1.1 | yes | edge | no | a station: hurrying, phones, little talk |
| `gathering` | 1.3 | 1.6 | 1.4 | 0.5 | 0.8 | no | any | yes | a crowd with a shared purpose |

An open-air platform is a transit setting that is outdoors: `defineSetting('platform', { base: 'transit', outdoors: true })`.

`defineSetting(id, { base: 'workplace', voice: 0.3 })` adds one (or changes one), missing norms
from its base.

## What reads them so far

| Norm | Read by |
|---|---|
| `voice` | Speech: every line below a shout is said at the setting's loudness |
| `pace` | Walking pace: everyone on their way walks at their own speed times it ([Strangers and passers-by](encounters.md#pace)) |
| `gaze` | Glances at strangers, and looking where others look: the share who look is multiplied by it ([Glances](encounters.md#glances)) |
| `strangers` | People approaching passers-by: the chance someone stops for them is multiplied by it |
| `stand` | Calls taken standing still: at a wall or shop front where it's `edge` ([Phones](encounters.md#phones)) |
| `outdoors` | Who sees and hears what's overhead ([Time](time.md#aircraft)) |
| all | `Simulation.settingAt(x, y, z)`; the inspector's Who line names the setting |

Personal space and queueing read theirs as those systems arrive; until then those norms are
data. The values are starting points, to be tuned against measurements: a leisure street's
pace of 0.75 puts strollers at 0.8 to 1.2 m/s, as measured on video of one.
