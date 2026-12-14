/**
 * Test fixture: the room-swap building with someone on duty in the ground-floor corridor (a
 * record with authority, wandering the corridor all day). For reactions to a blocked way.
 */
import { appearanceFor } from '../../src/population/appearance';
import type { Scenario } from '../../src/population/scenario';
import { registerScenario } from '../../src/scenarios';
import { registerMap } from '../../src/world/maps';
import { building, fixtureSwap, registerFixture } from './building';

export const DUTY = 64;

export const fixtureBlock: Scenario = {
  id: 'fixture-block',
  create(map, rng) {
    const inst = fixtureSwap.create(map, rng);
    inst.records.push({
      id: DUTY,
      name: 'on duty',
      role: 'staff',
      appearance: appearanceFor(DUTY),
      speed: 1.3,
      departure: [0, 0],
      schedule: { blocks: [{ start: 0, end: 86400, activity: { place: 'corridor-0', mode: 'wander' } }] },
      home: 'corridor-0',
      authority: 1,
    });
    return inst;
  },
};

/** The same, with the person on duty in a room at the far end (out of sight and earshot). */
export const fixtureFetch: Scenario = {
  id: 'fixture-fetch',
  create(map, rng) {
    const inst = fixtureBlock.create(map, rng);
    const duty = inst.records[DUTY]!;
    duty.schedule = { blocks: [{ start: 0, end: 86400, activity: { place: 'F0-N0', mode: 'wander' } }] };
    duty.home = 'F0-N0';
    return inst;
  },
};

let registered = false;
export function registerBlockFixture(): void {
  if (registered) return;
  registered = true;
  registerFixture();
  registerScenario(fixtureBlock);
  registerScenario(fixtureFetch);
  registerMap('fixture-block', () => ({ ...building(), id: 'fixture-block', scenario: 'fixture-block' }));
  registerMap('fixture-fetch', () => ({ ...building(), id: 'fixture-fetch', scenario: 'fixture-fetch' }));
}
