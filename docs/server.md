# Preparing and serving songs

The server side of WGP. It runs in Node.js and needs [ffmpeg](https://ffmpeg.org) with libmp3lame on the `PATH`.

- [Preparing a song](#preparing-a-song)
- [Sample rate](#sample-rate)
- [Chunk length](#chunk-length)
- [When preparing fails](#when-preparing-fails)
- [Serving the files](#serving-the-files)

## Preparing a song

```ts
import { makeChunks } from 'wgp/transcode';

const manifest = await makeChunks(source, format, channels, dir, options);
```

| Argument | |
|---|---|
| `source` | The path of the audio file. |
| `format` | What ffmpeg calls the container: `mp3`, `wav`, `flac`, `ogg`, `aac`, or `mov` for M4A and MP4. |
| `channels` | How many channels the file has. More than two are mixed down to stereo. |
| `dir` | An existing folder for the result, one for each song. |

| Option | Default | |
|---|---|---|
| `sampleRate` | `48000` | Or `44100`. See [Sample rate](#sample-rate). |
| `chunkSeconds` | `10` | From 5 to 60. See [Chunk length](#chunk-length). |
| `waveform` | `false` | Also writes `waveform.bin`, for apps that draw the song. [`src/manifest.ts`](../src/manifest.ts) describes what is in it. |
| `signal` | | An `AbortSignal` that stops the work, for example after a time limit. |

The folder then holds `0.mp3`, `1.mp3` and so on, and `manifest.json`.

For uploads, work out the format and channels from the file itself, not from its name. The npm package `music-metadata` can do that.

Chunks are lossy and only meant for listening, so keep the original file.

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

## Serving the files

```ts
import { openSongFile } from 'wgp/serve';

const found = await openSongFile(dir, file); // null if there is no such file
```

It gives the `headers` to send and a `stream` with the contents, and works with any web server. It only opens the files that belong to a song, so an original kept in the same folder stays private.

- **Check who may hear the song** before you call it. That is up to your app.
- **Send the stream with `pipeline`** from `node:stream`, not `pipe`. The player often cancels downloads, and `pipe` would leave the file open each time.
- **Never change a song at the same address.** Browsers are told to keep the files for good. If you prepare a song again, put it at a new address.
- **Start answering within 10 seconds.** The player treats anything slower as a stalled connection.
