/**
 * Test fixture: a two-storey building with seated rooms, one switchback stair core, a main door
 * onto a yard, chunks (each storey and the outside) and portals; and a scenario in which four
 * groups of 16 swap rooms between the storeys at t = 600 s.
 *
 *   north  [N0][N1][N2]          z  1.5 .. 8     (rooms 10 m wide, 16 seats each)
 *   corridor ---------------      z -1.5 .. 1.5   (main door at the west end, x = -15)
 *   south  [S0][S1][stairs]       z -8   .. -1.5
 */
import { appearanceFor } from '../../src/population/appearance';
import type { NpcRecord } from '../../src/population/records';
import type { Scenario } from '../../src/population/scenario';
import type { ScheduleBlock } from '../../src/population/schedule';
import { registerScenario } from '../../src/scenarios';
import { MapBuilder, seating, stairCore, wallWithDoors, type Rect } from '../../src/world/builder';
import { BUILDING, type MapDef } from '../../src/world/map';
import { registerMap } from '../../src/world/maps';

const H = BUILDING.floorHeight;
const T = BUILDING.slab;
const X0 = -15;
const X1 = 15;
const ZN = 8;
const ZS = -8;
const CORR = 1.5;

export const FIXTURE_ROOMS = ['F0-N0', 'F0-N1', 'F0-N2', 'F0-S0', 'F0-S1', 'F1-N0', 'F1-N1', 'F1-N2', 'F1-S0', 'F1-S1'];

export function building(): MapDef {
  const b = new MapBuilder();
  b.ground(40);
  const core = stairCore(b, { x: 8, z: -7.5, dir: '+x', floors: 2 });
  for (let f = 0; f < 2; f++) {
    const y = f * H;
    if (f > 0) b.slab([X0, ZS, X1, ZN], [core.hole], y);
    const wy = f > 0 ? y - T : y;
    const wh = H - T + (f > 0 ? T : 0);
    const t = BUILDING.wallThickness / 2;
    wallWithDoors(b, 'x', X0 - 2 * t, X1 + 2 * t, ZS - t, wy, wh);
    wallWithDoors(b, 'x', X0 - 2 * t, X1 + 2 * t, ZN + t, wy, wh);
    wallWithDoors(b, 'z', ZS, ZN, X0 - t, wy, wh, f === 0 ? [[0, 2.4, 'door-main']] : []);
    wallWithDoors(b, 'z', ZS, ZN, X1 + t, wy, wh);
    for (const side of ['N', 'S'] as const) {
      const s = side === 'N' ? 1 : -1;
      const doors: Array<[number, number, string]> = [];
      for (let k = 0; k < 3; k++) {
        const x0 = X0 + k * 10;
        doors.push(side === 'S' && k === 2 ? [x0 + 5, 1.8, `door-F${f}-stairs`] : [x0 + 1.7, 1.6, `door-F${f}-${side}${k}`]);
        if (k > 0) wallWithDoors(b, 'z', side === 'N' ? CORR : ZS, side === 'N' ? ZN : -CORR, x0, y, H - T);
        if (side === 'S' && k === 2) continue; // the stair core
        const seats = seating(b, { x: x0 + 1.3, z: s * 3.5, y, cols: 4, rows: 4, colPitch: 2.1, rowPitch: s * 1.0, facing: '+x' });
        const rect: Rect = side === 'N' ? [x0 + 0.3, CORR + 0.3, x0 + 9.7, ZN - 0.3] : [x0 + 0.3, ZS + 0.3, x0 + 9.7, -CORR - 0.3];
        b.place({ id: `F${f}-${side}${k}`, name: `Room ${f}.${side}${k}`, kind: 'room', rect, y, entry: { x: x0 + 1.7, y, z: s * 2.3 }, slots: seats });
      }
      wallWithDoors(b, 'x', X0, X1, s * CORR, y, H - T, doors);
    }
    b.place({ id: `corridor-${f}`, name: `Corridor ${f}`, kind: 'corridor', rect: [X0 + 0.5, -1.2, X1 - 0.5, 1.2], y, passage: true });
  }
  b.place({ id: 'yard', name: 'Yard', kind: 'outdoor', rect: [-36, -12, -20, 12], y: 0, passage: true });
  // A light switch by the door of room F0-N0; whoever sits there in group 0 restores the lights.
  b.lightSwitch({ id: 'light-F0-N0', place: 'F0-N0', position: { x: -14.85, y: 1.2, z: 2.4 }, use: { x: -14.3, y: 0, z: 2.4 }, restoreRoles: ['group 0'] });
  b.chunk({ id: 'floor-0', name: 'Floor 0', rect: [X0 - 0.5, ZS - 0.5, X1 + 0.5, ZN + 0.5], y0: -1, y1: H - 0.6 });
  b.chunk({ id: 'floor-1', name: 'Floor 1', rect: [X0 - 0.5, ZS - 0.5, X1 + 0.5, ZN + 0.5], y0: H - 0.6, y1: 2 * H + 1 });
  b.chunk({ id: 'outside', name: 'Outside', rect: [-100, -100, 100, 100], y0: -1, y1: 3 });
  b.portal('floor-0', 'outside', { x: X0, y: 0, z: 0 }, 'door');
  const [hx0, hz0, hx1, hz1] = core.hole;
  b.portal('floor-0', 'floor-1', { x: (hx0 + hx1) / 2, y: H / 2, z: (hz0 + hz1) / 2 }, 'stairs');
  return b.build({
    id: 'fixture-building',
    name: 'Test building',
    description: 'Two storeys, ten seated rooms, one stair core, a yard.',
    spawn: { position: { x: -30, y: 0, z: 0 }, yaw: -Math.PI / 2 },
    scenario: 'fixture-swap',
  });
}

/** Group g sits in FROM[g] until 600 s, then in TO[g]: every group changes storey. */
const FROM = ['F0-N0', 'F1-N0', 'F0-N1', 'F1-N1'];
const TO = ['F1-N2', 'F0-N2', 'F1-S0', 'F0-S0'];
export const SWAP_AT = 600;

export const fixtureSwap: Scenario = {
  id: 'fixture-swap',
  create(_map, rng) {
    const records: NpcRecord[] = [];
    for (let g = 0; g < 4; g++) {
      for (let k = 0; k < 16; k++) {
        const id = records.length;
        const blocks: ScheduleBlock[] = [
          { start: 0, end: SWAP_AT, activity: { place: FROM[g]!, mode: 'seat', slot: k } },
          { start: SWAP_AT, end: 86400, activity: { place: TO[g]!, mode: 'seat', slot: k } },
        ];
        records.push({
          id,
          name: `person ${id}`,
          role: `group ${g}`,
          appearance: appearanceFor(id),
          speed: Math.max(1, Math.min(1.8, rng.normal(1.4, 0.15))),
          departure: [0, 20],
          schedule: { blocks },
          home: FROM[g],
        });
      }
    }
    return { name: 'Room swap', records, start: SWAP_AT - 10, moments: [], periods: [] };
  },
};

let registered = false;
/** Registers the fixture map and scenario (idempotent). */
export function registerFixture(): void {
  if (registered) return;
  registered = true;
  registerMap('fixture-building', building);
  registerScenario(fixtureSwap);
}
