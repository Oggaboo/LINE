/**
 * Web Worker entry point for the simulation.
 */
import type { FromSim, ToSim } from './protocol';
import { SimRunner } from './runner';

interface WorkerScope {
  postMessage(msg: FromSim, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<ToSim>) => void) | null;
}

const scope = self as unknown as WorkerScope;
const runner = new SimRunner((msg, transfer) => scope.postMessage(msg, transfer ?? []));
scope.onmessage = (ev) => void runner.handle(ev.data);
scope.postMessage({ type: 'alive' });
