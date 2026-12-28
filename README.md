# wgp

**Gapless playback of long songs in the browser, without decoding them whole.**

A browser normally decodes a whole song before the Web Audio API can play it, which takes about 190 MB of memory for 8 minutes of stereo. With wgp a song stays one ordinary MP3. The player downloads and decodes it a few seconds at a time, straight from the middle of the file if need be, and plays that as one unbroken sound. Only about 13 MB is decoded at any moment.

**[Try it in your browser](https://suldashi.github.io/wgp/)**

## Who is this for?

For projects that need a performant gapless player and need a higher degree of control over the experience:

- DAWs
- Video Games
- Music and Podcast Players
- Musical Instruments
- MIDI Apps

## What you get

- **Gapless** playback, also from one song into the next.
- **An exact position**, for apps that depend on timing.
- **Seeking, scrubbing and winding** with sound, in both directions.
- **Any speed** from 1/4 to 4 times, at the same pitch.
- **Playback that keeps going** on a bad connection and in a hidden tab.
- **Your own `AudioContext`**, effects and visualisations.
- **No npm dependencies** at runtime, and written in TypeScript.

> [!NOTE]
> wgp requires a processing step on the server for all audio. This is included in the project. The server needs Node.js 22.18 or newer, and [ffmpeg](https://ffmpeg.org) with libmp3lame and ffprobe (not included) on its `PATH`.

## Why not HLS or `<audio>`?

If people only need to listen, use those. An `<audio>` element also plays a long song without decoding it whole, and HLS adapts to the connection, can stream live and has a large ecosystem. Neither needs wgp.

They play through the browser's media player, which decides when each sound starts. wgp decodes the MP3 itself, a few seconds at a time, and places the sound on the Web Audio clock, to the exact sample. Choose it when you need:

- a steady position, to match sound with notes, markers or a game
- songs that join without a gap
- sound while scrubbing, and in reverse
- the sound itself, as part of your own Web Audio setup

In return, you prepare every song first, and there is one quality for every connection.

## Quick start

**1. Install it** in your own project:

```sh
npm install @suldashi/wgp
```

The package has both sides: `@suldashi/wgp` is the player for your frontend, and `@suldashi/wgp/transcode` and `@suldashi/wgp/serve` are for your server.

**2. Prepare a song** on the server, in an existing folder of its own, and keep its manifest:

```ts
import { writeFile } from 'node:fs/promises';
import { prepareSong } from '@suldashi/wgp/transcode';

const { manifest } = await prepareSong('song.flac', 'songs/123');
await writeFile('songs/123/manifest.json', JSON.stringify(manifest)); // or put it in your database
```

The original stays as it is, and you get two things:

- `song.mp3`, in the folder, is the whole song. If the original already is an MP3, this is an exact copy.
- `manifest` describes it in a KB or two of JSON: its length, its sample rate, and a map from times in the song to places in the MP3.

**3. Serve the folder** your own way. Here they are two plain files, so any web server, storage bucket or CDN will do, as long as it supports the `Range` header. The player uses that to download only the bytes of `song.mp3` it needs. In Node.js, [`openSongFile`](docs/server.md#serving-the-files) from `@suldashi/wgp/serve` helps. The two can also be apart, with [the manifest in a database and the MP3 on a CDN](docs/server.md#a-database-and-a-cdn).

**4. Play it** in the browser:

```ts
import { Player } from '@suldashi/wgp';

const context = new AudioContext({ sampleRate: 48000 }); // the rate songs are prepared with
const player = await Player.open(context, '/songs/123/manifest.json');

playButton.onclick = () => player.play(); // browsers only allow sound after a click or tap
```

## Examples

To run these, clone this repository and run `npm install` in it first.

### [Static page](examples/static/)

Four songs with a waveform, and no server code. [See it running](https://suldashi.github.io/wgp/), or serve the folder yourself. Python's `http.server` won't do, because it doesn't support the `Range` header.

```sh
npx http-server examples/static -p 8000
```

Then open http://localhost:8000.

### [Server](examples/server/server.ts)

Takes uploads, prepares them and serves them on port 3100, with nothing but Node.js and wgp:

```sh
node examples/server/server.ts
```

### [Vue app](examples/vue/)

Upload songs and play them. Start the server above, and then in a second terminal:

```sh
cd examples/vue
npm install
npm start
```

Then open the address it prints.

### Your own song

To prepare a song of your own without writing code, use `npm run convert -- "/path/to/song.flac"`. It writes `song.mp3` and `manifest.json` next to the song, so give every song its own folder, and the original any name but `song.mp3`. An MP3 is copied as it is, unless you add `--force-reencode`. `--bitrate=128` changes the bitrate for whatever is encoded, and `--waveform` also writes `waveform.bin`, for drawing the song.

## Your own server

wgp is about the player, so the backend is left as an exercise for the reader. The [example server](examples/server/server.ts) is a starting point: it keeps everything in local folders. Change it to store metadata in a database or files in the cloud, or write your own in any language. All the player needs from it is the manifest, and the MP3 with support for `Range`.

## Documentation

- **[Using the player](docs/player.md):** everything it can do, playlists, scrubbing, speed, states and errors, effects.
- **[Preparing and serving songs](docs/server.md):** formats, bitrate, sample rate, the manifest, errors.
- **[How it works inside](docs/internals.md):** the design, the known limits and the tests, for contributors.

## Licence

[MIT](LICENSE). ffmpeg is not included and has its own licence. The music in `examples/static/songs/` is by Kevin MacLeod, under [CC BY 4.0](examples/static/songs/CREDITS.md).
