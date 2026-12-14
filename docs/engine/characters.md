# Characters

NPCs are drawn as instanced characters with limbs, hair and clothing. All body animation runs
in the vertex shader: there are no skeletons, bone matrices or animation clips. Per visible NPC
per frame, the CPU writes 32 floats.

## Meshes and levels of detail

| LOD | Triangles | Used within | Shadows | Detail |
|---|---:|---|---|---|
| 0 | 1,142 | 22 m | cast and receive | Rounded limbs, hands, nose, hair cap, long-hair panel, bun, a strip down the chest |
| 1 | 228 | 60 m | cast | Boxes; same parts, animation and hairstyles; hands and the chest strip as boxes |
| 2 | 84 | beyond | none | Torso, head, hair cap, whole arms and legs (no sleeves, bare legs or chest strip) |

Each LOD is one instanced draw call. Every vertex carries three attributes:

- `part`: torso, head, left/right upper arm, forearm, thigh, shin (10 parts);
- `slot`: which colour it takes: skin, top, trousers, shoes, hair, and three that depend on what
  they wear: the forearm (skin, or a long sleeve), the shin (trouser leg, or bare skin), and a
  strip down the chest front (the shirt under an open jacket, else the top);
- `hair`: which hairstyle it belongs to (cap, long panel, bun), or 0.

NPCs outside the camera's view are culled per NPC on the CPU before upload, and skip all
per-frame animation work.

## Per-instance data

`INSTANCE_STRIDE = 32` floats, read as eight `vec4`s:

| Vector | x | y | z | w |
|---|---|---|---|---|
| a | position x | position y | position z | body yaw |
| b | walk phase | walk amount | bump | head turn |
| c | skin colour | shirt colour | trouser colour | hair colour |
| d | height scale | width scale | hairstyle (0–3) | random seed |
| e | sit (0–1) | walk shape A (packed) | walk shape B (packed) | upper-body turn (rad, seated) |
| f | right shoulder | right elbow | left shoulder | left elbow |
| g | crouch (0–1) | lean | head tilt | arm fold |
| h | jacket colour | shoe colour | clothing bits | (spare) |

Colours are packed as 0xRRGGBB in one float each and unpacked in the vertex shader. They're
worked out per vertex, not per pixel: a packed colour needs all 24 bits of the float, and
interpolating it across a triangle loses some, which speckles pale colours. Each face takes one
colour, so per vertex is exact. The walk shape
([Gait](#gait-everyone-walks-like-themselves)) is packed the same way, six bits a value, so the
decode is exact: A holds each arm's swing, the bounce and the step width; B the limp, how high
the knees lift and the hip sway. h.w is the one spare float.

### Clothes

| Bit | Means | Drawn as |
|---|---|---|
| 1 | a jacket | the top (torso, shoulders, upper arms) in the jacket's colour, and long sleeves |
| 2 | worn open | the chest strip shows the shirt |
| 4 | long sleeves | the forearm in the top's colour (hands stay bare) |
| 8 | bare legs | the shins in skin: shorts or a skirt |

With no bits and no shoe colour, a character is drawn as before clothes were added: the shirt,
short sleeves, trousers and near-black shoes. See
[Population](population.md#appearance) for the fields and
[Kinds of people](population.md#kinds-of-people) for who wears what.

## What the shader animates

| Motion | Driven by |
|---|---|
| Walk cycle: thigh swing, knee bend in early swing, arm swing against the same-side leg, elbow, torso twist, vertical bob, forward lean with speed | walk phase and walk amount |
| Each person's own walk: each arm's swing (none for an arm that's holding something), bounce, step width (walking, the feet come in under the body: 7 to 13 cm apart), a limp (a shorter swing on the bad leg, a lurch and a dip), knee lift, hip sway | walk shape A and B, walk amount |
| Idle weight shift, so standing people are never frozen | time and seed, fading out with walk amount |
| Bump flinch: lean back, arms thrown up | bump |
| Head turn (look at a bumped NPC or the viewer) | head turn, clamped to ±1.2 rad |
| Sitting: thighs forward, shins down, body lowered onto the seat, forearms resting forward | sit |
| Turning in a seat to look: the upper body takes part of a seated person's head turn (up to 0.75 rad), so a seated room turns round to watch | upper-body turn |
| Gestures and custom animations (below): arms, crouching, leaning, head tilt | f and g |
| Height and build | height and width scales |
| Hairstyle (bald, short, long, bun) | hairstyle: unused hair pieces collapse to zero size |

Normals get the same rotations as positions, so lighting follows the limbs. Shadow passes use
the same vertex code, so shadows are animated too. The sun's shadow camera follows the player;
the sun is placed 60 m up along its direction, so a low sun is far away (274 m at 13°), and the
shadow camera's far plane grows with it to keep the player in range.

Shadow quality is a setting on the view (`shadows`): `'high'` draws a 2,048 shadow map over the
90 m around the player (4.4 cm a texel), `'low'` a 1,024 map (8.8 cm: softer edges) and `'off'`
none. Touch devices start on `'low'`; the HUD's Shadows menu changes it, and the choice is
remembered in the browser. See [Performance](performance.md#rendering-cost) for what it saves.

## What the CPU does per frame

For each NPC in view:

1. Interpolate position and pose between the last two simulation snapshots.
2. Turn the body smoothly (up to 7 rad/s) towards the explicit facing (when the NPC is at a
   slot, or squeezing past someone with its shoulders turned) or the direction of travel.
3. Work out their walk now (below): cadence and step length from their speed, height and walk
   ratio (`gaitStepBy`, every frame), and the rest of their walk from their traits and state
   (`gaitShape`, kept per person and worked out again only when their state word changes).
   Advance the walk phase by the cadence, so feet don't slide at any speed.
4. Ease the walk amount, each arm's swing, bounce, posture and head turn towards their targets.
5. If they're making a gesture (or standing their own way while they wait), work out its pose
   now (keyframes, below).
6. Pick the LOD by distance and write the 28 floats.

Everything this keeps per person sits in one run of floats per person, so a frame reads memory
in order. With 12,000 people drawn it takes about 3 ms a frame on a slow machine, 0.7 ms more
than before people had their own walks. Keep new per-frame work integer or typed-array based:
`Math.round` or `Math.pow` in this loop, or reading objects by key, costs milliseconds at these
counts.

## Gestures

A gesture is keyframed data (`src/sim/gestures.ts`): poses on a timeline, looping or played once,
over eight channels added on top of walking, standing or sitting:

| Channel | What | + means |
|---|---|---|
| `rShoulder`, `lShoulder` | raise the arm | forward and up (1.5 straight out, 2.8 overhead) |
| `rElbow`, `lElbow` | bend the forearm | forward and up |
| `crouch` | bend the knees, lower the body | 0 standing .. 1 squatting |
| `lean` | tip the upper body | backwards (forward is negative) |
| `head` | tilt the head | up |
| `fold` | turn both arms in at the shoulder, so bent forearms cross in front | inwards (about 1.1 crosses them) |

The simulation sets someone's gesture by name for a while (`Simulation.gesture(agent, name,
seconds)`, an event script's `w.gesture`, a behaviour's `gesture` step: see
[Behaviours](behaviours.md)); the snapshot carries its index (offset 10, see
[Architecture](architecture.md#snapshot-format)); the renderer plays it from when it started,
eased in and out, for the people in view only, and writes the channels (vectors f and g). Loops
start at a different point for each person so a crowd doesn't move in step.

| Gesture | Looks like | Used for |
|---|---|---|
| `argue` | both forearms up, the right beating | answering back, refusing |
| `point` | right arm straight out | telling someone off |
| `phone` | right hand up in front | filming |
| `shrug` | forearms forward, palms up | stalling |
| `handUp` | right arm raised | "Everyone else, carry on" |
| `punch` | right arm jabbing, left guarding | a scuffle |
| `shove` | both arms straight out | a shove |
| `cheer` | a fist pumping overhead | egging a fight on |
| `restrain` | both arms out and bent | holding someone back |
| `cower` | crouched, arms over the head, head down | scared |
| `coverFace` | forearms in front of the face | camera-shy |
| `wave` | right hand up, waving | hello |
| `callPhone` | phone to the ear | calling someone |
| `flinch` | a start: ducking, arms up, easing off (once) | a sudden noise |
| `beckon` | arm out, beckoning | "Come here" |
| `lookUp` | head back, leaning back a little | something overhead |
| `pointUp` | right arm up at the sky, head back | "Look, up there" |
| `filmUp` | phone held up in front of the face, head back | filming a plane |
| `text` | both hands in front, head down | texting as they walk |
| `eyesDown` | head lowered a little | passing a stranger (civil inattention) |
| `nod` | a nod (once) | greeting someone they know, answering |
| `chat` | the right hand moving as they talk | stopped to talk |
| `offer` | right arm out, holding something out | a leafleter's pitch |
| `handsUp` | both hands up, palms out | someone with a weapon |
| `palmsOut` | both palms out at chest height | "Back off", "Easy" |
| `armsCrossed` | arms folded | waiting it out, someone too close, backing up a friend; standing |
| `pockets` | hands in pockets | standing |
| `watch` | a look at a watch on the left wrist (once) | standing |
| `pickUp` | crouched, reaching down, one hand then the other | picking up dropped shopping, helping |
| `stumble` | a lurch forward, arms out, and recovering (once) | a trip |
| `holdDoor` | an arm out to the side, holding a door | holding a door for someone |
| `photo` | a phone held up in both hands at eye level | taking a photo for someone |

Your own, once, in code every thread runs (the map or scenario module), so names mean the same
in the simulation and the renderer:

```ts
defineGesture({
  name: 'salute',
  seconds: 2,
  loop: false,
  keys: [{ at: 0 }, { at: 0.2, rShoulder: 2.5, rElbow: 2.2 }, { at: 0.8, rShoulder: 2.5, rElbow: 2.2 }, { at: 1 }],
});
```

Keys are smoothstepped between; a mistake (an `at` outside 0..1, an unknown channel) is an error
that names the channels. Up to 255 gestures.

**The player's arms** (`src/render/arms.ts`): two arms in front of the camera that play the same
gestures when the player does something (wave to say hello, shove, step in, punch, beckon, hold
a phone up to film), out of sight otherwise, drawn over everything so they never poke into a
wall. The engine panel's **Arms (V)** hides them.

A greybox limit: the arms move, the hands and fingers don't exist.

## Gait: everyone walks like themselves

`src/social/gait.ts`, shared by the simulation and the renderer (no three.js). Three parts:

- **Traits**, fixed per person (`gaitTraitsFor(record)`): their walk ratio, arm swing, bounce,
  step width, a stoop, a shuffle, a limp, their spirits today (down to cheerful), whether they're
  irritable anyway, and how they stand while they wait. From their age, build and personality,
  and from their id for the rest: the same every run, and nobody else's draws change. A record's `gait` sets any of them (see [Population](population.md#records)). Packed into
  one number in the roster, sent once.
- **State**, each tick: how angry (annoyance or the `anger` mood, whichever is more), scared and
  excited they are, what's in their hands (`hands` of what they carry: none, one, both), and
  whether they're hurrying. 16 bits a person, sent beside the snapshot (`gait`, in row order)
  and kept by replay.
- **The walk** (`gaitFrame(traits, state, speed, height)`): what the renderer draws.

**Steps and cadence.** People lengthen their steps and quicken their cadence together: step
length over cadence (the *walk ratio*) stays about the same at any speed (Sekiya and Nagasaki
1998), 0.0063 m per step a minute at a young adult's own pace (Murakami and Otaka 2017). So
cadence = √(speed / ratio) and step = speed / cadence: 113 steps a minute of 0.71 m at 1.34 m/s,
97 at 1 m/s. Below about 62 m/min the ratio rises (people keep a longer step and drop the
cadence, Murakami and Otaka). At one speed, a taller person's step grows as leg length to the
0.71 (Donelan and Kram 1997), so the ratio grows as height to the 1.42. Past 80, steps are about
10% shorter at the same speed (Hollman et al. 2011). The legs swing as far as the step is long.

| | Arms | Steps | Posture and the rest |
|---|---|---|---|
| Angry (or irritable anyway) | swing ×1.5, elbows bent | a little longer | chest forward, more bounce, knees higher |
| Scared | swing ×0.7, elbows bent | shorter and quicker | hunched, head down a little, wider |
| Excited, hurrying | swing ×1.3 | | hurrying leans forward |
| Down today | swing ×0.65 | walks up to 10% slower | head down, slumped, less bounce, more sway |
| Cheerful today | swing ×1.15 | | bouncier, head up, upright |
| Something in one hand | that arm ×0.28, the other ×0.63 (Yu 2026) | | |
| A box in both arms | none: held in front | as usual (Ahn et al. 2022) | leaning back a little |
| Stoop, shuffle | smaller | | bent forward, knees low, little bounce |
| Limp | | | a shorter swing on the bad leg, a lurch towards it, a dip |

The signs follow the research on emotion in the walk (Roether et al. 2009, Michalak et al.
2009, Gross et al. 2012, Halovic and Kroos 2018); the sizes are chosen to be seen. Only one
changes speed: someone down today walks up to 10% slower (`moodPace`, applied by the simulation's
pace: sad walkers are slower in every study, 11% when the sadness is felt rather than acted,
Homagain 2022). Felt anger and fear barely change speed, so they don't here.

**Who has what** (`GAIT_PARAMS`):

| Trait | Who | Source |
|---|---|---|
| Limp | 2% at 20, 6% at 60, 15% at 70, 30% at 85; three in four mild | non-neurological gait disorders (Verghese et al. 2006, Mahlknecht et al. 2013) |
| Pronounced stoop | 15% at 70, 25% at 80, 35% at 90; a little forward for everyone from 60 | hyperkyphosis in about a fifth of 70-79s (Katzman et al. 2012) |
| Shuffle | 3% at 75, 8% at 90 | ageing alone doesn't lower the feet (Barrett et al. 2010); 2-7% of over-70s have a shuffling disorder |
| Down / cheerful today | 15% each, the rest middling | a design choice |

**Standing.** Someone standing with nothing else to do settles, after a few seconds, into their
own way of standing (`STANDING_STYLES`), always the same for the same person: on their phone
(45%: 62% of people waiting used theirs, Kruger et al. 2017), shifting their weight (25%), arms
folded (12%), hands in pockets (12%), or a look at their watch every 75 s (6%); not with their
hands full. Only the phone share has a source. People already standing when they come into view
are already settled.

`GAIT_PARAMS` holds the numbers; `HANDS_*` and `defineCarry(id, { hands })` say what a carried
thing does to the arms.

## Appearance

Appearance comes from the NPC's record (see [Population](population.md#appearance)) and is
looked up by record id, so an NPC looks the same whenever it is drawn. Without a scenario,
appearance is derived from the NPC's id with `appearanceFor(id)`.

## Extending

- New body parts: add geometry tagged with a `part` and `slot` in `character-geometry.ts`; parts
  that should move with an existing limb use that limb's part id.
- New gestures: `defineGesture` (above); no shader changes. A new pose channel needs a new
  vector in the instance data (none is free) and a line in the shader.
