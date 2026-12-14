/**
 * Flow capacity against pedestrian research: specific flow (people per metre of width per
 * second) through a 2 m wide, 16 m long corridor between two rooms, one-way and two-way.
 * Reference values: corridors carry about 1.2-1.4 p/(m s) at capacity (Weidmann 1993; Fruin);
 * bottleneck experiments reach 1.6-1.9 p/(m s) (Seyfried et al. 2009). Two-way flow loses 10-20%.
 *
 *   npm run bench -- bench/flow.bench.ts          (PARAMS=... overrides as in crowd.bench.ts)
 */
import { it } from 'vitest';
import { CROWD_PARAMS } from '../src/crowd/crowdline';
import { measureFlow } from '../tests/fixtures/flow';

for (const kv of (process.env.PARAMS ?? '').split(',').filter(Boolean)) {
  const [k, v] = kv.split('=') as [string, string];
  if (!(k in CROWD_PARAMS)) throw new Error(`Unknown crowd parameter "${k}"`);
  (CROWD_PARAMS as Record<string, number>)[k] = Number(v);
}

it('corridor flow capacity', async () => {
  for (const mode of ['one-way', 'two-way'] as const) console.log(JSON.stringify(await measureFlow(mode, 300)));
}, 600_000);
