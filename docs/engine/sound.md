# Sound

A spatial Web Audio layer of synthesised greybox sounds: engines and tyres, horns, the beeps of
crossings with lights, footsteps, and a crowd murmur that rises with how many people are near.
Nothing is recorded; every sound is made from oscillators and filtered noise. `src/audio/`.

| Module | Does |
|---|---|
| `street-sound.ts` | `StreetSound`: the audio context, its unlocking, and every sound, placed in the world and heard from the camera |

**Main thread only**, like `src/render`: it is fed by what the simulation already sends the
renderer (vehicle and agent snapshots, the lights' state), and the simulation never imports it
(`tests/layering.test.ts` forbids `src/audio` and Web Audio in the simulation's folders, `traffic`
included).

## Using it

```ts
const sound = new StreetSound();
sound.attach(window);                    // starts on the first tap, click or key
sound.setCrossings(points);              // crossings with lights, crossingLights(map) order
// each snapshot:
sound.vehicles(snapshot.vehicles, now);  // VEHICLE_STRIDE floats each
sound.lights(snapshot.lights);           // StreetLights.write
// each frame:
sound.update(now, { x, y, z, yaw }, agents, player);  // the camera; AGENT_STRIDE floats each
sound.setMuted(true);
```

The game does all of this (`src/app/game.ts`); **M** mutes and unmutes. Replays feed it the same
way from their frames.

## Starting it: iPhone and the rest

Browsers only let a page make sound from inside a user gesture, and Safari on iOS is the strictest:
the context must be created or resumed, and something played, in the handler of a tap. `attach`
listens for the first `pointerdown`, `touchend` or `keydown`; `unlock` (called from there) creates
the context, resumes it and plays one silent sample, which is what unlocks it on iOS. Until then
nothing is made at all (no nodes, no cost). It suspends while the page is hidden and resumes when
it's shown again.

## The sounds

Every source goes through its own `PannerNode` placed where it is, with the inverse distance model
(reference 2 m, roll-off 1), so a source is 6 dB quieter for each doubling of distance, as a point
source in the open is. The listener is the camera, facing where it looks. A compressor before the
output keeps a horn next to you from clipping.

| Sound | Made from | Driven by | Numbers (`SOUND`) |
|---|---|---|---|
| **Engines** | a sawtooth through a low-pass filter, per vehicle | the `engines` (6) nearest within 70 m, each keeping its voice while it stays among them; speed from how far it moved between snapshots | firing note 30 Hz at idle (a four-cylinder at about 900 rpm), + 3 Hz per m/s; buses lower and louder (estimates) |
| **Tyres** | looped noise, band-passed round 900 Hz | the same voices | from 5 m/s, full by 15 m/s: above about 40 km/h tyre noise is most of what a car sounds like (known, in outline; levels estimates) |
| **Horns** | two square waves together, band-passed | `LIGHT_HORN` coming on in a vehicle's snapshot, until it goes off (at most 1.5 s) | 420 and 350 Hz, a common maker's dual-tone pair (known, from maker data: about 111 dB(A) at 2 m) |
| **Crossings** | short square-wave pips | each crossing with lights within 30 m, from the lights' state | on the green figure, ticks at 880 Hz, 8 a second; otherwise a locator tone once a second at 600 Hz (MUTCD 4E for accessible pedestrian signals: rapid tick 8 to 10 a second, locator once a second, known; MUTCD sets no locator frequency, so 600 Hz is an estimate) |
| **Footsteps** | a 70 ms burst of noise band-passed round 1.2 to 2 kHz | the `steppers` (6) nearest people walking within 20 m, and the player on the ground | one step per `stepLength` (0.7 m): about 2 a second at 1.4 m/s (known, in outline) |
| **Murmur** | looped noise band-passed round 500 Hz, wavering at about 3 Hz | everyone within 40 m: level 10 log10(Σ 1/r²) dB, r at least 1 m | each person a source falling off with distance, so it rises about 3 dB per doubling of a sparse crowd (the form known); silent below -12 dB, and its gain, estimates |

## Measured

Nothing automatic: sound can't be tested in Node, and the layering test only checks that the
simulation never reaches it. Checked by ear in the browser (see the sprint note for what to listen
for).

## Limits

- Greybox: synthesised, not recorded, and it sounds like it. No reverberation between buildings,
  no occlusion by walls, no indoor or underground acoustics.
- Engines are a note and a filter: no gears, no revving at the lights, no diesel or electric.
- The murmur is noise shaped like voices, not voices; people talking (speech bubbles) are silent.
  It rises 3 dB per doubling of the crowd; real dense crowds rise 5 to 6 dB, as people raise their
  voices to be heard (the Lombard effect), which isn't modelled.
- Doors, lifts, trains, planes and shouts are silent.
- One listener, the camera; on a phone, the phone's speaker or headphones as the browser chooses.
