# WGP

**Gapless playback of long songs in the browser, without decoding them whole.**

To play a song with the Web Audio API, a browser normally decodes all of it first. For a stereo song of 8 minutes that takes about 190 MB of memory. WGP cuts songs into short chunks on your server and plays them as one unbroken sound, with about 16 MB decoded at a time.

- **Gapless:** between chunks, and from one song into the next.
- **Exact:** `position` is steady and says what you are hearing right now, for apps that depend on timing.
- **Quick to move around:** seek, scrub and wind with sound, in both directions.
- **Hard to stop:** it retries on a bad connection, plays on in a hidden tab, and keeps songs on the device between visits.
- **Open to the Web Audio API:** use your own `AudioContext`, effects and visualisations.
- **No npm dependencies** at runtime, and written in TypeScript.

> [!NOTE]
> WGP isn't on npm yet. It is tested in Chromium, Firefox and WebKit, but hasn't been tried on Android.

## How it works

```
 your server                                     the browser
┌─────────────────────────────────────┐         ┌────────────────────────┐
│ song.flac ─ makeChunks ─► 0.mp3     │         │                        │
│                           1.mp3 ... │ ─HTTP─► │ Player ─► AudioContext │
│                           manifest  │         │                        │
└─────────────────────────────────────┘         └────────────────────────┘
```

| Import | Runs in | |
|---|---|---|
| `wgp` | browser | `Player` plays the songs. |
| `wgp/transcode` | Node.js | `makeChunks` prepares a song. |
| `wgp/serve` | Node.js | `openSongFile` finds a prepared file, for any web server to send. |
| `wgp/manifest` | both | The type of the manifest. |

Accounts, uploads and who may hear a song are up to your app.

## Try the demo

You need Node.js 22.18 or newer, and [ffmpeg](https://ffmpeg.org) with libmp3lame on your `PATH`.

```sh
npm install
npm run demo -- "/path/to/song.mp3" "/path/to/another.mp3"
```

This prepares the songs in a temporary folder and prints the address of a test page, also for phones on the same Wi-Fi.

## Quick start

**1. Prepare a song and serve it**, in Node.js:

```ts
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { openSongFile } from 'wgp/serve';
import { makeChunks } from 'wgp/transcode';

await mkdir('songs/123', { recursive: true });
await makeChunks('song.flac', 'flac', 2, 'songs/123'); // file, format, channels, folder

createServer(async (request, response) => {
  const [, id, name] = /^\/songs\/(\d+)\/([^/]+)$/.exec(request.url) ?? [];
  const file = id && await openSongFile(`songs/${id}`, name);
  if (!file) return response.writeHead(404).end();
  response.writeHead(200, file.headers);
  await pipeline(file.stream, response).catch(() => {}); // the player often cancels a download
}).listen(3000);
```

**2. Play it**, on a page from the same server:

```ts
import { Player } from 'wgp';

const context = new AudioContext({ sampleRate: 48000 }); // the rate the songs were prepared with
const player = await Player.open(context, '/songs/123/manifest.json');

playButton.onclick = () => player.play(); // browsers only allow sound after a click or tap
```

## The player at a glance

Times are in milliseconds, within the current song.

| | |
|---|---|
| `Player.open(context, songs, options)` | Opens one manifest address, or a list of them. |
| `play()`, `pause()` | |
| `seek(ms)` | Goes there, and keeps playing if it was playing. |
| `scrub(ms)` | Goes there and plays a sliver of sound, for dragging. |
| `endScrub()` | You let go: keeps playing if it was playing. |
| `wind(rate)` | Fast forward with `4`, reverse with `-4`, and `0` to let go. |
| `next()`, `previous()`, `select(n)` | Goes to another song. |
| `add(songs)`, `remove(n)`, `move(from, to)`, `setPlaylist(songs)` | Changes the playlist, also while it plays. |
| `position`, `duration`, `state` | |
| `track`, `tracks`, `manifest` | The place of the current song, all manifests, and the current one. |
| `output` | The `GainNode` all sound goes through. |
| `on(event, callback)` | Listens for `state`, `track`, `playlist` or `error`. Returns a function that stops it. |
| `close()` | Stops for good. The `AudioContext` stays open. |
| `Player.clearDisk()` | Removes all songs kept on this device, for example when someone logs out. |

## Documentation

- **[Using the player](docs/player.md):** playlists, the `AudioContext`, states and errors, bad connections, memory and disk, effects.
- **[Preparing and serving songs](docs/server.md):** formats, sample rate, chunk length, errors.
- **[How it works inside](HANDOFF.md):** the design, the reasons for it and the known limits, for contributors.

## Development

```sh
npm install        # also builds dist/
npm test
npm run typecheck

npx playwright install chromium firefox webkit   # once, for the next one
npm run test:browser
```

`test:browser` plays tones in three real browsers and checks the recorded sound for clicks and gaps. It takes about 35 seconds and is silent.

## Licence

[MIT](LICENSE). ffmpeg is not included and has its own licence.
