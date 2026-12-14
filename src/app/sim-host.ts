/**
 * Starts the simulation in a Web Worker, or on the main thread if workers aren't available.
 * Both paths run the same SimRunner and exchange the same messages.
 */
import type { FromSim, ToSim } from '../sim/protocol';

export type SimMode = 'worker' | 'main thread';

export interface SimHost {
  readonly mode: SimMode;
  /** Why we fell back to the main thread, if we did. */
  readonly fallbackReason: string | null;
  send(msg: ToSim, transfer?: Transferable[]): void;
  dispose(): void;
}

const WORKER_START_TIMEOUT_MS = 5000;

/** Creates the simulation worker. Games with their own maps pass one that registers them. */
export type WorkerFactory = () => Worker;

const defaultWorker: WorkerFactory = () => new Worker(new URL('../sim/sim.worker.ts', import.meta.url), { type: 'module' });

function startWorker(onMessage: (msg: FromSim) => void, makeWorker: WorkerFactory): Promise<SimHost> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = makeWorker();
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => fail(new Error('the worker did not start within 5 s')), WORKER_START_TIMEOUT_MS);
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    worker.onerror = (ev) => {
      if (!settled) {
        ev.preventDefault();
        fail(new Error(ev.message || 'the worker failed to load'));
      } else {
        onMessage({ type: 'error', message: ev.message || 'worker error' });
      }
    };
    worker.onmessage = (ev: MessageEvent<FromSim>) => {
      if (!settled && ev.data.type === 'alive') {
        settled = true;
        clearTimeout(timer);
        resolve({
          mode: 'worker',
          fallbackReason: null,
          send: (msg, transfer) => worker.postMessage(msg, transfer ?? []),
          dispose: () => worker.terminate(),
        });
        return;
      }
      onMessage(ev.data);
    };
  });
}

async function startInline(onMessage: (msg: FromSim) => void, reason: string | null): Promise<SimHost> {
  const { SimRunner } = await import('../sim/runner');
  // Deliver asynchronously, like a worker would, so callers can't depend on timing.
  const runner = new SimRunner((msg) => queueMicrotask(() => onMessage(msg)));
  return {
    mode: 'main thread',
    fallbackReason: reason,
    send: (msg) => void runner.handle(msg),
    dispose: () => runner.dispose(),
  };
}

export async function createSimHost(prefer: SimMode, onMessage: (msg: FromSim) => void, makeWorker: WorkerFactory = defaultWorker): Promise<SimHost> {
  if (prefer === 'main thread' || typeof Worker === 'undefined') {
    return startInline(onMessage, prefer === 'main thread' ? 'requested' : 'Web Workers are not available');
  }
  try {
    return await startWorker(onMessage, makeWorker);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[crowdline] Simulation worker unavailable (${reason}); running on the main thread.`);
    return startInline(onMessage, reason);
  }
}
