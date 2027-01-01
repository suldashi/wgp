# wgp

Gapless playback of long songs in the browser. The name is always lowercase.

- Read [docs/internals.md](docs/internals.md) before changing `src/`, mainly its "Rules". Update it when the design changes.
- The API is in [docs/player.md](docs/player.md) and [docs/preparing.md](docs/preparing.md). Keep them in step with the code.
- Run `npm test` and `npm run typecheck` after a change, and `npm run test:browser` if it can affect the sound.
- After changing `src/`, run `npm run example`, which updates the copy of the player in `examples/static/`.
- Anything that plays sound in a test must be silent: disconnect `player.output` first.
