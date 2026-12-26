# WGP

Plays songs in the browser from small chunks, so a long song never has to be decoded whole. It has no npm dependencies and knows nothing about the app around it.

- `wgp/transcode` (Node.js, needs ffmpeg with libmp3lame): `makeChunks` cuts a song into MP3 chunks and writes `manifest.json` next to them. With `{ waveform: true }` as the last argument it also writes `waveform.bin`, for apps that draw the song.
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

To play several songs one after the other, give it a list of manifests:

```ts
const player = await Player.open(['/songs/123/manifest.json', '/songs/456/manifest.json']);
player.on('track', ({ from, to }) => {}); // another song is the current one

player.next();
player.previous();
player.select(0);

player.track;       // the place of the current song in the list
player.tracks;      // every song's manifest
```

The playlist can be changed at any time:

```ts
await player.add('/songs/789/manifest.json'); // at the end, one song or a list
player.move(2, 0);                            // from one place to another
player.remove(1);
await player.setPlaylist([/* manifests */]);  // replaces all of it, and stops

player.on('playlist', () => {}); // `tracks` changed, and maybe `track`
```

Only `setPlaylist` stops the sound. If you remove the current song, the next one starts, or the one before it if it was the last. If a manifest can't be loaded, `add` and `setPlaylist` reject and the playlist stays as it was.

A single address is a playlist of one song. A playlist can also be empty, after `Player.open()` without songs, or when you remove the last one. `track` is then -1 and `manifest` is undefined, and `play` gives an error, because there is nothing to play.

`position`, `duration`, `manifest` and `seek` are about the current song. Songs follow each other without a gap, if the files you prepared them from do. For an album whose songs run into each other, use lossless files such as FLAC.

## Memory and disk

```ts
await Player.open(songs, {
  memoryMB: 64,  // about how much memory to use for audio, at least 8
  diskMB: 256,   // how much to keep on the device, 0 for nothing
  diskDays: 14,  // how long to keep what isn't played
});

await Player.clearDisk(); // for example when someone logs out, after closing the player
```

These are the defaults. The player keeps songs on the device by itself, so they don't have to be downloaded again. It downloads the current song and the next one ahead of time.

Songs that weren't played for `diskDays` are removed the next time a player is opened, because a page can't do anything while it is closed. They can be played by anyone who uses the same browser and can get their manifest, so clear them when that matters.

## Your own AudioContext and fetch

The player uses the browser's by default. You can pass your own:

```ts
const context = new AudioContext({ sampleRate: 48000 }); // the rate `makeChunks` uses

await Player.open(songs, {
  context, // to share one with the app's other sounds
  fetch: (url, options) => { // for example to send a token
    const headers = new Headers(options?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(url, { ...options, headers });
  },
});
```

The context needs the songs' sample rate, or `Player.open` rejects. `play` resumes it, and the player pauses when it is suspended. `close` leaves it open, because it's yours.

Pass the `options` on in `fetch`, because the player uses them to cancel downloads. If it returns a response you made yourself, use absolute addresses for the manifests.

## Visualisations and effects

All sound goes through `player.output`, a `GainNode` that is connected to the speakers. Connect an analyser to draw a live waveform or spectrum:

```ts
const { output } = player, { context } = output;

const analyser = context.createAnalyser();
output.connect(analyser);

const spectrum = new Uint8Array(analyser.frequencyBinCount);
analyser.getByteFrequencyData(spectrum);         // the FFT, on every animation frame

const wave = new Float32Array(analyser.fftSize);
analyser.getFloatTimeDomainData(wave);           // the waveform
```

To change the sound, put your own nodes between the output and the speakers. You can then listen in before and after them:

```ts
const effect = context.createBiquadFilter(), before = context.createAnalyser(), after = context.createAnalyser();

output.disconnect();
output.connect(before);
output.connect(effect).connect(context.destination);
effect.connect(after);
```

`output.gain.value` is the volume. Analysers come after it, so they see the change too.

## States and errors

The states are `paused`, `playing`, `buffering`, `winding` and `failed`, explained in `src/player.ts`.

If playback needs a part of the song that can't be loaded, it stops there: the state becomes `failed` and `error` fires. If the playlist is empty, `play` only fires `error`. Show this to the listener. With no `error` callback, the player logs it with `console.error` instead. `play` tries again, and `seek` can move past it.

If a manifest can't be loaded there is no player yet, so `Player.open` rejects instead. One function can handle both:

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
npm run demo -- "/path/to/song.mp3" "/path/to/another.mp3"
```

This prepares the songs in a temporary folder and serves a test page, also to phones on the same Wi-Fi.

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
