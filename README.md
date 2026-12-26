# WGP

Plays songs in the browser from small chunks, so a long song never has to be decoded whole. It has no npm dependencies and knows nothing about the app around it.

- `wgp/transcode` (Node.js, needs ffmpeg with libmp3lame): `makeChunks` cuts a song into MP3 chunks and writes `manifest.json` next to them.
- `wgp/serve` (Node.js): `openSongFile` finds one of those files for your web server to send. Checking who may hear the song is up to you.
- `wgp/manifest`: the type of the manifest, which is all the two sides share.

- `wgp` (browser): the player.

```ts
const player = await Player.open('/songs/123/manifest.json');
player.on('state', ({ from, to }) => {});
player.on('error', error => {}); // without this, errors go to console.error

player.play();      // call it from a click or tap the first time, or browsers won't allow sound
player.pause();
player.seek(ms);
player.wind(4);     // fast forward while held, -4 for reverse, 0 to let go
player.scrub(ms);   // move there and hear a sliver of it
player.close();

player.state; player.position; player.duration; player.manifest;
```

The states are `paused`, `playing`, `buffering`, `winding` and `failed`, explained in `src/player.ts`.

If playback needs a part of the song that can't be loaded, it stops there: the state becomes `failed` and `error` fires. Show this to the listener. With no `error` callback, the player logs it with `console.error` instead. `play` tries again, and `seek` can move past it.

If the manifest can't be loaded there is no player yet, so `Player.open` rejects instead. One function can handle both:

```ts
const showError = error => {}; // tell the listener

try {
  const player = await Player.open('/songs/123/manifest.json');
  player.on('error', showError);
} catch (error) {
  showError(error);
}
```

## Try it

```sh
npm run demo -- "/path/to/song.mp3"
```

This prepares the song in a temporary folder and serves a test page, also to phones on the same Wi-Fi.

## Work on it

You need Node.js 22.18 or newer, and ffmpeg with libmp3lame on your PATH.

```sh
npm install        # also builds dist/
npm test
npm run typecheck
npm run build
```

`HANDOFF.md` explains how it works, why it is built this way and what is left to do.

## Licence

MIT, see `LICENSE`. ffmpeg is not included and has its own licence.
