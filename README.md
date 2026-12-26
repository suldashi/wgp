# WGP

Plays songs in the browser from small chunks, so a long song never has to be decoded whole. It has no npm dependencies and knows nothing about the app around it.

- `wgp/transcode` (Node.js, needs ffmpeg with libmp3lame): `makeChunks` cuts a song into MP3 chunks and writes `manifest.json` next to them. With `{ waveform: true }` as the last argument it also writes `waveform.bin`, for apps that draw the song.
- `wgp/serve` (Node.js): `openSongFile` finds one of those files for your web server to send. Send its stream with `pipeline` from `node:stream`, not `pipe`: the player often cancels downloads, and `pipe` would leave the file open each time. Checking who may hear the song is up to you.
- `wgp/manifest`: the type of the manifest, which is all the two sides share.

- `wgp` (browser): the player.

```ts
const context = new AudioContext({ sampleRate: 48000 }); // must match the server, see "Sample rate"
const player = await Player.open(context, '/songs/123/manifest.json');
player.on('state', ({ from, to }) => {});
player.on('error', error => {}); // without this, errors go to console.error

player.play();      // call it from a click or tap the first time, or browsers won't allow sound
player.pause();
player.seek(ms);   // keeps playing if it was playing
player.wind(4);     // fast forward while held, -4 for reverse, 0 to let go
player.scrub(ms);   // move there and hear a sliver of it
player.close();

player.state; player.position; player.duration; player.manifest;
```

To play several songs one after the other, give it a list of manifests:

```ts
const player = await Player.open(context, ['/songs/123/manifest.json', '/songs/456/manifest.json']);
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

To keep only what is still to come, remove each song once it has played. In the `track` event, `from` is the place of the song before in `tracks`, or -1 if it is no longer there:

```ts
player.on('track', ({ from }) => { if (from >= 0) player.remove(from); });
```

A single address is a playlist of one song. A playlist can also be empty, after `Player.open(context)` without songs, or when you remove the last one. `track` is then -1 and `manifest` is undefined, and `play` gives an error, because there is nothing to play.

`position`, `duration`, `manifest` and `seek` are about the current song. Songs follow each other without a gap, if the files you prepared them from do. For an album whose songs run into each other, use lossless files such as FLAC.

## Sample rate

**The server and the client must use the same sample rate.** You set it on both sides:

```ts
// Server: 48000 by default, or 44100
await makeChunks(source, format, channels, dir, { sampleRate: 48000 });

// Client: the same number
const context = new AudioContext({ sampleRate: 48000 });
```

Most apps should use 48000 and never think about it again. Use 44100 if the player has to fit into an audio setup that already runs at that rate.

- **Always write it out on the client.** `new AudioContext()` without it takes the rate of the device, so it can work on your computer and fail on someone else's.
- **If they differ, the player refuses the song.** `Player.open`, `add` and `setPlaylist` reject, and the error names both rates. Otherwise the browser would convert every chunk separately, which can be heard where they join.
- **All songs in a player need the same rate.** To change it, prepare the songs again, at a new address.
- **Uploads can have any rate.** `makeChunks` converts them. Listeners' devices can too, because the browser converts the finished sound.

## Chunk length

Chunks are 10 seconds long. You can choose another length on the server, from 5 to 60 seconds:

```ts
await makeChunks(source, format, channels, dir, { chunkSeconds: 5 });
```

The player reads it from the manifest, so there is nothing to set there, and songs in one playlist can differ. Shorter chunks start sooner after a jump to a part that isn't downloaded yet, but take more requests and somewhat more data, because every file has 0.2 seconds extra. To change it for a song you already prepared, prepare it again, at a new address.

## When preparing fails

If `makeChunks` rejects, remove the folder. There is never a manifest for a song that isn't complete.

- **`UnreadableAudio`** means ffmpeg couldn't read the file, so tell the person who uploaded it.
- **Any other error** isn't about the file: the disk is full, or ffmpeg is missing or was stopped.
- **A damaged file is not always an error.** ffmpeg skips what it can't read, so the song can come out shorter, often without any sign of it. If you know how long it should be, compare that with `totalSamples / sampleRate` of the manifest.
- **There is no time limit unless you set one.** ffmpeg could hang on a strange file, or a small file could hold days of silence. With a `signal`, `makeChunks` stops ffmpeg and rejects with the signal's reason, here a `TimeoutError`:

  ```ts
  await makeChunks(source, format, channels, dir, { signal: AbortSignal.timeout(5 * 60_000) });
  ```

## Memory and disk

```ts
await Player.open(context, songs, {
  memoryMB: 64,  // about how much memory to use for audio, at least room for two chunks: 8 if they are 10 seconds
  diskMB: 256,   // how much to keep on the device, 0 for nothing
  diskDays: 14,  // how long to keep what isn't played
});

await Player.clearDisk(); // for example when someone logs out, after closing the player
```

These are the defaults. The player keeps songs on the device by itself, so they don't have to be downloaded again. It downloads the current song and the next one ahead of time.

Songs that weren't played for `diskDays` are removed the next time a player is opened, because a page can't do anything while it is closed. They can be played by anyone who uses the same browser and can get their manifest, so clear them when that matters.

## The AudioContext

You make the `AudioContext`, and it stays yours. You can share it between players and with the app's other sounds.

- Make it with the sample rate of the songs, as explained above.
- While it isn't running, the player is `suspended`: before the first click, after you suspend it, or during a phone call. Once it runs again, the player goes on with what it was doing.
- Only `play`, `wind` and `scrub` try to resume it, so nothing else undoes it when you suspend it.
- **Resume it at the start of the click**, not after loading something, because browsers may only allow it for a short time:

  ```ts
  button.onclick = async () => {
    void context.resume();
    const player = await Player.open(context, songs);
    player.play();
  };
  ```
- To stay paused after an interruption, for example to count down first, call `player.pause()` when the state becomes `suspended`.
- `player.close()` leaves it open. Call `context.close()` once nothing needs it any more. That closes its players too, for good: a closed context can't be opened again, so you need a new one and a new player.

### The iPhone's silent switch

An iPhone on silent mutes the player, as it does all Web Audio by default. The player can't tell: everything looks as if it plays. If sound is the point of your page, you can ask Safari to treat it like a music app, from about iOS 17:

```ts
if ('audioSession' in navigator) navigator.audioSession.type = 'playback';
```

This is for the whole page, so the player leaves it to you. It also pauses music from other apps. Some versions of iOS had bugs with it, so try it on a real phone.

## Your own fetch

The player uses the browser's by default. You can pass your own, for example to send a token:

```ts
await Player.open(context, songs, {
  fetch: (url, options) => {
    const headers = new Headers(options?.headers);
    // Only for your own server, see below.
    if (new URL(String(url), location.href).origin === location.origin) headers.set('Authorization', `Bearer ${token}`);
    return fetch(url, { ...options, headers });
  },
});
```

- **Check the address before you add a secret.** The chunks are downloaded from next to the manifest. If your server redirects the manifest to another one, such as a CDN, or the manifest names files elsewhere, the player asks for the chunks there, with whatever your `fetch` adds. If your songs are on another server than the page, compare with that server's origin instead.
- **Pass the `options` on**, because the player uses them to cancel downloads.
- **It is called again for every retry**, so it can use a new token each time. If it throws, that counts as a bad connection: the player waits and tries again.

If it returns a response you made yourself, use absolute addresses for the manifests.

## Visualisations and effects

All sound goes through `player.output`, a `GainNode` that is connected to the speakers. Connect an analyser to draw a live waveform or spectrum:

```ts
const { output } = player;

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

The states are `paused`, `playing`, `buffering`, `winding`, `failed` and `suspended`, explained in `src/player.ts`.

`suspended` means the `AudioContext` isn't running, so there can be no sound. You can still call everything, and the player does what you last asked once the context runs. A button that calls `play` is enough to fix it:

```ts
player.on('state', ({ to }) => { tapToPlay.hidden = to !== 'suspended'; });
tapToPlay.onclick = () => player.play();
if (player.state === 'suspended') tapToPlay.hidden = false; // no event for the state it starts in
```

If an `on` callback of yours throws, the player carries on, and the error shows up as an uncaught one.

If playback needs a part of the song that is missing on the server (404 or 410) or damaged, it stops there: the state becomes `failed` and `error` fires. If the playlist is empty, `play` only fires `error`. Show this to the listener. With no `error` callback, the player logs it with `console.error` instead. `play` tries again. Going somewhere else, with `seek`, `next` or by removing the song, plays on from there.

### In the background

Songs play on in a hidden tab, one after the other, even at volume 0. Browsers hold back timers there, so while it isn't standing still the player also plays a silent sound every second, straight to the context's `destination`, and does its work when that ends. This can't help when the browser stops the page or the `AudioContext`, as phones may do.

### A bad connection

The player deals with this by itself, so nobody has to reload the page. If the connection is slow, stalls or goes away, or the server has trouble, the state is `buffering` for as long as it takes. The player keeps trying, and then goes on from the same place.

- **Pace:** it tries again after about 1 second, then 2, 4, 8 and 16, and then every 30. If the server sends `Retry-After`, it waits that long, but at most 5 minutes. From another origin, the player only sees that header if the server lists it in `Access-Control-Expose-Headers`.
- **Right away:** when the browser is back online, the tab is shown again, or when you call `play` or `seek` while it is `buffering`.
- **No `error`:** that only fires when playback stops. The console gets one warning with the reason, once per interruption, which helps to find a mistake in your own `fetch` or an expired login. To tell the listener about the connection, wait until it has been `buffering` for a while:

  ```ts
  let timer;
  player.on('state', ({ to }) => {
    clearTimeout(timer);
    trouble.hidden = true;
    if (to === 'buffering') timer = setTimeout(() => { trouble.hidden = false; }, 5000);
  });
  ```

An expired login (401 or 403) is tried again in the same way, so a `fetch` of your own can send a new token the next time.

If a manifest can't be loaded there is no player yet, so `Player.open` rejects instead. Like `add` and `setPlaylist`, it first tries up to 4 times, which can take about 50 seconds for each manifest if the server never answers. It rejects at once if the server refuses. You can simply call it again. One function can handle both:

```ts
const showError = error => {}; // tell the listener

try {
  const player = await Player.open(context, '/songs/123/manifest.json');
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
