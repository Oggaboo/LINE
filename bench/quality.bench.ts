/**
 * Crowd quality diagnostics: are NPCs moving, on the navmesh, not overlapping?
 */
import { it } from 'vitest';
import type { CrowdKind } from '../src/crowd/types';
import { AGENT_STRIDE, SIM_DT } from '../src/sim/protocol';

const S = AGENT_STRIDE;
import { Simulation } from '../src/sim/simulation';
import { loadMap } from '../src/world/maps';

const COUNTS = (process.env.COUNTS ?? '500,2000,5000').split(',').map(Number);
const KINDS = (process.env.KINDS ?? 'crowdline,detour').split(',') as CrowdKind[];
const MAP = process.env.MAP ?? 'plaza';
const SECONDS = Number(process.env.SECONDS ?? 30);

it('crowd quality', async () => {
  for (const crowd of KINDS) {
    for (const npcs of COUNTS) {
      const sim = await Simulation.create(loadMap(MAP), 99, { npcs, crowd });
      if (process.env.LOD !== '0') sim.player = { x: 0, y: 0, z: -21 };
      const first = sim.writeSnapshot().slice();
      let pathsServed = 0;
      for (let i = 0; i < SECONDS * 30; i++) {
        sim.step(SIM_DT);
        pathsServed += sim.lastStats.paths;
      }
      const s = sim.writeSnapshot();
      const n = s.length / S;
      let moving = 0, speedSum = 0, offMesh = 0, overlaps = 0, displaced = 0;
      for (let i = 0; i < n; i++) {
        const o = i * S;
        const sp = Math.hypot(s[o + 3]!, s[o + 4]!);
        if (sp > 0.3) { moving++; speedSum += sp; }
        if (Math.hypot(s[o]! - first[o]!, s[o + 2]! - first[o + 2]!) > 5) displaced++;
        const c = sim.nav.query.findClosestPoint({ x: s[o]!, y: s[o + 1]!, z: s[o + 2]! }, { halfExtents: { x: 1, y: 1, z: 1 } });
        if (!c.success || Math.hypot(c.point.x - s[o]!, c.point.z - s[o + 2]!) > 0.15) offMesh++;
      }
      // Overlap check with a coarse grid.
      const cell = new Map<string, number[]>();
      for (let i = 0; i < n; i++) {
        const k = `${Math.floor(s[i * S]! / 1)},${Math.floor(s[i * S + 2]! / 1)},${Math.round(s[i * S + 1]! / 3)}`;
        (cell.get(k) ?? cell.set(k, []).get(k)!).push(i);
      }
      let minGap = Infinity;
      for (let i = 0; i < n; i++) {
        const cx = Math.floor(s[i * S]!), cz = Math.floor(s[i * S + 2]!), cy = Math.round(s[i * S + 1]! / 3);
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
          for (const j of cell.get(`${cx + dx},${cz + dz},${cy}`) ?? []) {
            if (j <= i) continue;
            const d = Math.hypot(s[i * S]! - s[j * S]!, s[i * S + 2]! - s[j * S + 2]!);
            minGap = Math.min(minGap, d);
            if (d < 0.4) overlaps++; // bodies are 0.5 m wide: > 10 cm interpenetration
          }
        }
      }
      console.log(JSON.stringify({
        crowd, npcs, seconds: SECONDS,
        movingPct: +(100 * moving / n).toFixed(1),
        meanSpeed: +(speedSum / Math.max(1, moving)).toFixed(2),
        movedOver5mPct: +(100 * displaced / n).toFixed(1),
        offMesh,
        overlapPairs: overlaps,
        minGap: +minGap.toFixed(3),
        pathsPerSecond: +(pathsServed / SECONDS).toFixed(1),
      }));
      sim.dispose();
    }
  }
});
