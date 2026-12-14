/**
 * Starts the engine app in the page: reads the URL options, creates the Game, and shows an
 * error if the engine can't start. Games built on the engine call this after registering
 * their maps and scenarios.
 */
import { MAP_IDS } from '../world/maps';
import { Game, NPC_PRESETS } from './game';
import type { SimMode, WorkerFactory } from './sim-host';

export interface BootOptions {
  /** Map to load when the URL hash doesn't name one (default: the plaza). */
  defaultMap?: string;
  /** Simulation worker that registers the game's maps and scenarios too. */
  worker?: WorkerFactory;
}

export function boot(options: BootOptions = {}): Game {
  // Map comes from the hash (the only part of the URL an embedded artifact passes through).
  // Query parameters are for local development: ?sim=main&renderer=webgl&npcs=5000&crowd=detour&seed=7
  const params = new URLSearchParams(location.search);
  // '#map+tour' asks for the tour benchmark once the map loads (see Game.startTour).
  const hashMap = location.hash.slice(1).split('+')[0]!;
  const npcParam = Number.parseInt(params.get('npcs') ?? '', 10);
  const fallback = options.defaultMap && MAP_IDS.includes(options.defaultMap) ? options.defaultMap : 'plaza';

  const game = new Game({
    mapId: MAP_IDS.includes(hashMap) ? hashMap : fallback,
    seed: Number.parseInt(params.get('seed') ?? '', 10) || 20261127,
    npcs: Number.isFinite(npcParam) ? Math.max(0, Math.min(NPC_PRESETS.at(-1)!, npcParam)) : 1000,
    crowd: params.get('crowd') === 'detour' ? 'detour' : 'crowdline',
    simMode: (params.get('sim') === 'main' ? 'main thread' : 'worker') satisfies SimMode,
    forceWebGL: params.get('renderer') === 'webgl',
    worker: options.worker,
  });

  (window as unknown as { crowdline: Game }).crowdline = game;

  game.start().catch((err: unknown) => {
    console.error('[crowdline] failed to start', err);
    const status = document.getElementById('status');
    if (status) {
      const message = err instanceof Error ? err.message : String(err);
      status.hidden = false;
      status.dataset.kind = 'error';
      status.textContent =
        `The engine couldn't start: ${message}. ` +
        'It needs WebAssembly and WebGL 2 or WebGPU. Try a current desktop Chrome, Edge or Firefox.';
    }
  });
  return game;
}
