# Contributing to LINE
Start with the existing offline engine. Useful first contributions include a reproducible simulation or rendering bug, a small docs correction, or a regression test for an existing behavior.

1. In an issue, give your browser/OS, map, seed and NPC count if relevant, exact steps, and expected vs actual behavior. Don't include credentials or private data.
2. Keep the change narrow. For simulation fixes, add a small test with a fixed seed where practical. Include the command and result in your pull request.
3. Run `npm run typecheck`, `npm test`, and `npm run build`. Keep generated builds and external media out of pull requests unless the maintainers ask for them.

If changing a reference map, see [map authoring](docs/engine/maps.md). The online editor, premium content and private experiments are outside this repository's scope.

By contributing original material, you agree to license it under the project’s [MIT licence](LICENSE). Only submit material you have permission to contribute. Third-party material must retain its own applicable terms and attribution.
