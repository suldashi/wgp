# Preparing and serving songs

The server side of wgp. It runs in Node.js and needs [ffmpeg](https://ffmpeg.org) with libmp3lame on the `PATH`, and ffprobe, which normally comes with it.

- [Preparing a song](#preparing-a-song)
- [Bitrate](#bitrate)
- [Keeping MP3s as they are](#keeping-mp3s-as-they-are)
- [Sample rate](#sample-rate)
- [The manifest](#the-manifest)
- [When preparing fails](#when-preparing-fails)
- [Serving the files](#serving-the-files)

## Preparing a song

```ts
import { prepareSong } from '@suldashi/wgp/transcode';

const { manifest, reencoded, reportedSeconds } = await prepareSong(source, dir, options);
```

| Argument | |
|---|---|
| `source` | The path of the audio file. It is only read, never changed. |
| `dir` | An existing folder for the result, one for each song. |

| Option | Default | |
|---|---|---|
| `bitrate` | `192` | In kbit/s, one that MP3 has, from 32 to 320. See [Bitrate](#bitrate). |
| `preserveMp3` | `false` | Serves MP3s exactly as they came. See [Keeping MP3s as they are](#keeping-mp3s-as-they-are). |
| `sampleRate` | `48000` | Or `44100`. See [Sample rate](#sample-rate). |
| `waveform` | `false` | Also writes `waveform.bin`, for apps that draw the song. [`src/manifest.ts`](../src/manifest.ts) describes what is in it. |
| `signal` | | An `AbortSignal` that stops the work, for example after a time limit. |

The folder then also holds `song.mp3` and `manifest.bin`.

It takes MP3, WAV, FLAC, Ogg, AAC, M4A and MP4. ffprobe works out the format and channels from the file itself, so an upload's name doesn't matter. Anything else is refused, also a playlist that would make ffmpeg open other files. A mono song stays mono, and more than two channels are mixed down to stereo.

**Listeners don't get the upload itself**, unless you set `preserveMp3`. `song.mp3` is a new file with nothing but audio frames, so titles, pictures, comments and anything else around the sound are gone. It is decoded once from start to end before it is accepted.

**Keep the original**, because `song.mp3` is only meant for listening, and you need the original to prepare the song again. It can be in the same folder, under any name but `song.mp3`. If the folder already has a `song.mp3`, `waveform.bin` or `manifest.bin`, `prepareSong` refuses to replace it.

## Bitrate

`bitrate` is the highest that listeners have to download:

- **An MP3 at or below it** keeps its sound exactly as it is. Only its frames are copied to the new file, which takes well under a second.
- **An MP3 above it** is encoded again at this bitrate. For a variable bitrate, the average counts.
- **Any other format** is encoded at this bitrate.
- **An MP3 that is damaged or unusual** is encoded too, for example with a sample rate below 32000.

`reencoded` says which it was. Encoding takes about a second for every 20 to 30 seconds of music.

An MP3 that keeps its sound can still hold hidden data inside its frames, where decoders don't look. If that matters to you, choose a low bitrate, so that uploads are encoded.

## Keeping MP3s as they are

```ts
await prepareSong(source, dir, { preserveMp3: true });
```

With this, `song.mp3` is an exact copy of an uploaded MP3, byte for byte. `bitrate` then only counts for what has to be encoded: other formats, and MP3s that are damaged or unusual.

**Listeners can then download everything in the upload**, also its title, pictures and comments, so only use it for files you trust. To keep the sound of every MP3 but not the rest, use `bitrate: 320` instead, because MP3 doesn't go higher.

## Sample rate

**The server and the client must use the same sample rate.** You set it on both sides:

```ts
// Server: 48000 by default, or 44100
await prepareSong(source, dir, { sampleRate: 48000 });

// Client: the same number
const context = new AudioContext({ sampleRate: 48000 });
```

Most apps should use 48000 and never think about it again. Use 44100 if the player has to fit into an audio setup that already runs at that rate.

- **Always write it out on the client.** `new AudioContext()` without it takes the rate of the device, so it can work on your computer and fail on someone else's.
- **If they differ, the player refuses the song.** `Player.open`, `add` and `setPlaylist` reject, and the error names both rates. The map in the manifest only fits one rate, and at another the parts wouldn't join exactly.
- **All songs in a player need the same rate.** To change it, prepare the songs again, at a new address.
- **Uploads can have any rate.** An MP3 that keeps its sound keeps its own rate too, and the browser converts it. Listeners' devices can have any rate as well.

## The manifest

`manifest.bin` maps times in the song to places in `song.mp3`, one for every 5 seconds. It is packed, so it stays small: about 1.3 KB for 8 minutes. To read or write one yourself, in Node.js or in the browser:

```ts
import { decodeManifest, encodeManifest } from '@suldashi/wgp/manifest';

const manifest = decodeManifest(await readFile('songs/123/manifest.bin')); // or an ArrayBuffer from fetch
await writeFile('songs/123/manifest.bin', encodeManifest({ ...manifest, file: 'https://cdn.example/123.mp3' }));
```

It starts with text, so you can see what it is in any editor: a line with the size of the JSON in bytes, then the JSON and a newline.

```
213
{"version":5,"sampleRate":48000,"fileRate":48000,"channels":2,"totalSamples":3233664,"chunkSamples":240000,"file":"song.mp3","sha256":"7ee4…","chunks":14}
```

The size says exactly where the JSON ends, so it can have newlines in it. The rest is a packed table with the chunks. Decoded, one looks like this:

```js
{ time: 5, from: 96480, bytes: 108960, skip: 14353, samples: 261504 }
```

To play from 5 seconds on, the player downloads 108960 bytes from byte 96480, decodes them and leaves out the first 14353 samples.

- **Every part starts early**, by 0.3 seconds or up to 1.6, because MP3 frames can't be decoded properly without the ones before. `skip` is exactly how much that is.
- **The padding that MP3 adds is undone.** At the start of the song it is the `skip` of the first part, and at the end the player stops at `totalSamples`. If an MP3 that keeps its sound doesn't say how much its encoder added, that part stays, as in any other player.
- **`sha256` is the hash of the whole MP3.** The player keeps a part on the device under that hash, the sample rate and its time, such as `7ee4…:48000:5`, so it finds it again at any address.
- **`file` is relative to the manifest**, so you can move a song's folder anywhere. To keep the MP3 somewhere else, change it to a relative or absolute address, as above.

[`src/manifest.ts`](../src/manifest.ts) describes every field, and how the table is packed.

## When preparing fails

If `prepareSong` rejects, it leaves nothing behind in the folder, and the original is still there.

- **`UnreadableAudio`** means the file isn't audio that wgp accepts, or can't be read, so tell the person who uploaded it.
- **Any other error** isn't about the file: the disk is full, or ffmpeg or ffprobe is missing or was stopped.
- **A damaged file is not always an error.** ffmpeg skips what it can't read, so the song can come out shorter, often without any sign of it. Compare `manifest.totalSamples / manifest.sampleRate` with `reportedSeconds`, which is how long the file says it is. Only warn about a difference, don't refuse the song: for AAC and some MP3 files it is an estimate, and it can be undefined. A cut-off WAV, Ogg or AAC file just looks like a shorter song.
- **There is no time limit unless you set one.** ffmpeg could hang on a strange file, or a small file could hold days of silence. With a `signal`, `prepareSong` stops ffmpeg and rejects with the signal's reason, here a `TimeoutError`:

  ```ts
  await prepareSong(source, dir, { signal: AbortSignal.timeout(5 * 60_000) });
  ```

## Serving the files

```ts
import { openSongFile } from '@suldashi/wgp/serve';

const found = await openSongFile(dir, file, request.headers.range); // null if there is no such file
```

It gives the `status` and `headers` to send and a `stream` with the contents, and works with any web server. It only opens the files that belong to a song, so an original kept in the same folder stays private.

- **Any server has to support the `Range` header**, because the player asks for `song.mp3` in parts. Most servers, buckets and CDNs do, but `python3 -m http.server` doesn't. Without it the player keeps `buffering`, and the console says why. If songs are on another origin than the page, allow the `Range` header with CORS too, for older browsers.
- **Check who may hear the song** before you call it. That is up to your app.
- **Send the stream with `pipeline`** from `node:stream`, not `pipe`. The player often cancels downloads, and `pipe` would leave the file open each time.
- **Never change a song at the same address.** Browsers are told to keep the files for good. If you prepare a song again, put it at a new address.
- **Start answering within 10 seconds.** The player treats anything slower as a stalled connection.

Together, with nothing but Node.js:

```ts
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { openSongFile } from '@suldashi/wgp/serve';
import { prepareSong } from '@suldashi/wgp/transcode';

await mkdir('songs/123', { recursive: true });
await prepareSong('song.flac', 'songs/123');

createServer(async (request, response) => {
  const [, id, name] = /^\/songs\/(\d+)\/([^/]+)$/.exec(request.url) ?? [];
  const file = id && await openSongFile(`songs/${id}`, name, request.headers.range);
  if (!file) return response.writeHead(404).end();
  response.writeHead(file.status, file.headers);
  await pipeline(file.stream, response).catch(() => {}); // the player often cancels a download
}).listen(3000);
```

The [example server](../examples/server/server.ts) also takes uploads.
