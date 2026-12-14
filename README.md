# LINE — offline engine
LINE is a browser game engine in development. This snapshot contains **CROWDLINE**, the working crowd and NPC simulation, with its existing 3D reference viewer. It is not the complete LINE editor or an online service.

The simulation includes navigation, crowd movement, NPC schedules and reactions, and world objects such as doors and crossings. The browser demo and source are available to try locally; no sign-in or hosted database is required.

## Run it
Use Node.js 22 or newer. Install the pinned dependencies once (internet access is needed for that step). The demo itself runs locally.

```sh
npm ci
npm run dev -- --host 127.0.0.1
```

Open the localhost URL Vite prints. Choose a map from the engine panel; start with the default population before scaling up. The panel shows runtime stats and controls. Use a current browser with WebGPU or WebGL 2. No particular frame rate or device capacity is guaranteed.

```sh
npm run typecheck
npm test
npm run build
npm run preview -- --host 127.0.0.1
```

Serve the built `dist/` directory through a local static server rather than opening it as a file, since the worker and bundled JavaScript are served as modules.

## Find your way around
- [Engine docs](docs/engine/README.md) and [architecture](docs/engine/architecture.md)
- `src/sim/` runs the simulation and worker; `src/crowd/`, `src/nav/`, and `src/population/` implement core systems.
- `src/world/` contains reference maps and map building blocks. `src/render/` is the existing viewer, not a new renderer.
- `tests/` contains regular engine regressions. The separate development Testing Ground is not included.

## Scope and licence
The offline project code is [MIT-licensed](LICENSE). Third-party code keeps its original terms. This repository does not include or license the hosted LINE service, separate premium content, or LINE branding.

## Contribute
See [CONTRIBUTING.md](CONTRIBUTING.md). [Third-party notices](THIRD-PARTY-NOTICES.md) cover the runtime dependencies; they are separate from the project's own terms.
