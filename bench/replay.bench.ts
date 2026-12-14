/**
 * What replay costs: packing and unpacking a frame, and memory a minute, from 1,000 to 100,000
 * people (frames at 10 a second). The drawing side is measured in the browser by the replay
 * benchmark (engine panel: "Replay ceiling").
 *   npx vitest run --config vitest.bench.config.ts bench/replay.bench.ts
 */
import { it } from 'vitest';
import { AGENT_STRIDE } from '../src/sim/protocol';
import { decodeFrame, encodeFrame, REPLAY_BYTES_PER_PERSON } from '../src/replay/replay';

it('replay codec', () => {
  const rows: string[] = ['people | pack ms | unpack ms | MB a minute at 10 Hz | minutes in 256 MB'];
  for (const n of [1000, 10000, 30000, 100000]) {
    const a = new Float32Array(n * AGENT_STRIDE);
    for (let k = 0; k < a.length; k++) a[k] = Math.sin(k) * 100;
    const out = new Float32Array(a.length);
    let enc = 0;
    let dec = 0;
    const reps = Math.max(5, Math.round(200000 / n));
    let f = encodeFrame(a);
    for (let r = 0; r < reps; r++) {
      const t0 = performance.now();
      f = encodeFrame(a, 0, 0, f.data);
      const t1 = performance.now();
      decodeFrame(f, 0, 0, out);
      dec += performance.now() - t1;
      enc += t1 - t0;
    }
    const perMin = (n * REPLAY_BYTES_PER_PERSON * 10 * 60) / 1e6;
    rows.push(`${n} | ${(enc / reps).toFixed(2)} | ${(dec / reps).toFixed(2)} | ${perMin.toFixed(1)} | ${(256 / perMin).toFixed(1)}`);
  }
  console.log(rows.join('\n'));
});
