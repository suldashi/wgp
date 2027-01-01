# Preparing and serving songs

The server side of wgp. It runs in Node.js and needs [ffmpeg](https://ffmpeg.org) with libmp3lame on the `PATH`, and ffprobe, which normally comes with it.

- [Preparing a song](#preparing-a-song)
- [MP3s and encoding](#mp3s-and-encoding)
- [Sample rate](#sample-rate)
- [The manifest](#the-manifest)
- [When preparing fails](#when-preparing-fails)
- [Serving the files](#serving-the-files)
- [A database and a CDN](#a-database-and-a-cdn)

## Preparing a song

```ts
import { prepareSong } from '@suldashi/wgp/transcode';

const { manifest, path, reencoded, reportedSeconds } = await prepareSong(source, dir, options);
```

| Argument | |
|---|---|
| `source` | The path of the audio file. It is only read, never changed. |
| `dir` | An existing folder for the result, one for each song. |

| Option | Default | |
|---|---|---|
| `forceReencode` | `false` | Encodes MP3s too, instead of copying them. See [MP3s and encoding](#mp3s-and-encoding). |
| `bitrate` | `192` | For whatever is encoded, in kbit/s. One that MP3 has, from 32 to 320. |
| `sampleRate` | `48000` | Or `44100`. See [Sample rate](#sample-rate). |
| `waveform` | `false` | Also writes `waveform.bin`, for apps that draw the song. [`src/manifest.ts`](../src/manifest.ts) describes what is in it. |
| `signal` | | An `AbortSignal` that stops the work, for example after a time limit. |

| Result | |
|---|---|
| `manifest` | What the player needs to find its way in the MP3, as a plain object. It isn't written anywhere, so [keep it](#the-manifest), in your database or in a file. |
| `path` | Where the MP3 is: `song.mp3` in `dir`. It is the whole song. |
| `reencoded` | `false` if the source was an MP3 that was copied. |
| `reportedSeconds` | How long the original says it is, if it does. See [When preparing fails](#when-preparing-fails). |

It takes MP3, WAV, FLAC, Ogg, AAC, M4A and MP4. ffprobe works out the format and channels from the file itself, so an upload's name doesn't matter. Anything else is refused, also a playlist that would make ffmpeg open other files. A mono song stays mono, and more than two channels are mixed down to stereo.

`song.mp3` is always decoded once from start to end before it is accepted.

**Keep the original**, because you need it to prepare the song again. It can be in the same folder, under any name but `song.mp3`. If the folder already has a `song.mp3` or `waveform.bin`, `prepareSong` refuses to replace it.

## MP3s and encoding

- **An MP3 is copied as it is**, byte for byte, whatever its bitrate. That takes under a second and loses no quality.
- **Any other format** is encoded at `bitrate`.
- **An MP3 that is damaged or unusual** is encoded too, for example with a sample rate below 32000, because the player couldn't find its way in it.

`reencoded` says which it was. Encoding takes about a second for every 20 to 30 seconds of music.

To encode every MP3 as well:

```ts
await prepareSong(source, dir, { forceReencode: true, bitrate: 192 });
```

**Listeners can download everything that is in a copied MP3**, also its title, pictures, comments and whatever else someone put in it. Use `forceReencode` if you take uploads from people you don't know, or want to limit how much listeners download. An encoded song has nothing in it but sound. MP3s with a low bitrate are then encoded too, which makes them larger but not better.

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
- **If they differ, the player refuses the song.** `Player.open`, `add` and `setPlaylist` reject, and the error names both rates. The map in the manifest only fits one rate, and at another the sound wouldn't join exactly.
- **All songs in a player need the same rate.** To change it, prepare the songs again, at a new address.
- **Uploads can have any rate.** A copied MP3 keeps its own rate, and the browser converts it. Listeners' devices can have any rate as well.

## The manifest

The manifest describes the song, and maps times in it to places in `song.mp3`, one for every 5 seconds. The MP3 itself isn't divided: the map only says which bytes to ask for. As JSON it looks like this:

```json
{"version":5,"sampleRate":48000,"fileRate":48000,"channels":2,"totalSamples":3233664,"chunkSamples":240000,"file":"song.mp3","sha256":"7ee4…","positions":"AIC5Bp…"}
```

Keep it wherever you like, as JSON, and send it when the player asks for it. In a database, use a JSON or text column:

```ts
const { manifest } = await prepareSong('song.flac', 'songs/123');
await database.save(123, manifest); // your own. For a text column, JSON.stringify(manifest)
```

In TypeScript its type is `PackedManifest`, for typing that column or your own functions:

```ts
import type { PackedManifest } from '@suldashi/wgp/manifest'; // also in /transcode
```

Or write it next to the MP3, and serve the folder:

```ts
await writeFile('songs/123/manifest.json', JSON.stringify(manifest));
```

**The player looks for `file` relative to the address the manifest came from.** With `song.mp3`, the MP3 of `/songs/123/manifest` has to be at `/songs/123/song.mp3`. If it is anywhere else, change `file`, as in [A database and a CDN](#a-database-and-a-cdn).

The song's length in seconds is `manifest.totalSamples / manifest.sampleRate`. The places in the MP3 are packed into `positions`, as base64, so it all stays small: about 1.6 KB for 8 minutes. You normally never need to look inside. If you do, in Node.js or in the browser:

```ts
import { decodeManifest, encodeManifest } from '@suldashi/wgp/manifest';

const { chunks } = decodeManifest(manifest); // the object, or its JSON as text
```

One of the `chunks` looks like this:

```js
{ time: 5, from: 96480, bytes: 108960, skip: 14353, samples: 261504 }
```

To play from 5 seconds on, the player downloads 108960 bytes from byte 96480, decodes them and leaves out the first 14353 samples. `encodeManifest` packs a manifest with `chunks` again.

- **The bytes for every 5 seconds start early**, by 0.3 seconds or up to 1.6, because MP3 frames can't be decoded properly without the ones before. `skip` is exactly how much that is.
- **The padding that MP3 adds is undone.** At the start of the song it is the `skip` of the first chunk, and at the end the player stops at `totalSamples`. If a copied MP3 doesn't say how much its encoder added, that part stays, usually a few hundredths of a second.
- **Times in such an MP3 differ between programs.** wgp still leaves out the delay of the decoder, which is always 529 samples, and so do Apple's decoders. ffmpeg, Chromium and Firefox don't, so their times are 12 ms later at 44.1 kHz, or 11 at 48. If your app compares times with ffmpeg's, `forceReencode` makes them agree, because ffmpeg then decodes the original.
- **`sha256` is the hash of the whole MP3.** The player keeps a chunk on the device under that hash, the sample rate and its time, such as `7ee4…:48000:5`, so it finds it again at any address.

[`src/manifest.ts`](../src/manifest.ts) describes every field, and how the positions are packed.

## When preparing fails

If `prepareSong` rejects, it leaves nothing behind in the folder, and the original is still there. If it succeeds but you can't save the manifest, remove `song.mp3` yourself, because it is of no use without it.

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

It gives the `status` and `headers` to send and a `stream` with the contents, and works with any web server. It only opens `song.mp3`, `waveform.bin` and a `manifest.json` you put there, so an original kept in the same folder stays private.

- **Any server has to support the `Range` header**, because the player asks for `song.mp3` a few seconds at a time. Most servers, buckets and CDNs do, but `python3 -m http.server` doesn't. Without it the player keeps `buffering`, and the console says why. If they are on another origin than the page, they need [CORS](#a-database-and-a-cdn) too.
- **Check who may hear the song** before you call it. That is up to your app.
- **Send the stream with `pipeline`** from `node:stream`, not `pipe`. The player often cancels downloads, and `pipe` would leave the file open each time.
- **Never change a song at the same address.** Browsers are told to keep the files for good. If you prepare a song again, put it at a new address.
- **Start answering within 10 seconds.** The player treats anything slower as a stalled connection.

Together, with nothing but Node.js:

```ts
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { openSongFile } from '@suldashi/wgp/serve';
import { prepareSong } from '@suldashi/wgp/transcode';

await mkdir('songs/123', { recursive: true });
const { manifest } = await prepareSong('song.flac', 'songs/123');
await writeFile('songs/123/manifest.json', JSON.stringify(manifest));

createServer(async (request, response) => {
  const [, id, name] = /^\/songs\/(\d+)\/([^/]+)$/.exec(request.url) ?? [];
  const file = id && await openSongFile(`songs/${id}`, name, request.headers.range);
  if (!file) return response.writeHead(404).end();
  response.writeHead(file.status, file.headers);
  await pipeline(file.stream, response).catch(() => {}); // the player often cancels a download
}).listen(3000);
```

The [example server](../examples/server/server.ts) also takes uploads.

## A database and a CDN

The manifest and the MP3 don't have to be in the same place. For example, your server can keep the manifest in its database, while a bucket or CDN serves the MP3.

After preparing the song, upload the MP3 and put its address in `file`. `database` and `cdn` stand for your own:

```ts
const { manifest, path } = await prepareSong('song.flac', 'songs/123');
manifest.file = await cdn.upload(path); // for example https://cdn.example/123.mp3
await database.save(123, manifest);
```

Then send the manifest from any address you like:

```ts
createServer(async (request, response) => {
  const id = /^\/api\/songs\/(\d+)$/.exec(request.url)?.[1], manifest = id && await database.load(id);
  if (!manifest) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' }).end(JSON.stringify(manifest));
}).listen(3000);
```

The player only needs that address, and finds the MP3 by itself:

```ts
const player = await Player.open(context, '/api/songs/123');
```

- **The CDN has to support `Range` and CORS.** On another origin than the page, it has to send `Access-Control-Allow-Origin` with the page's origin, or `*`. Older browsers also need `Access-Control-Allow-Headers: Range`. If it doesn't, the player keeps `buffering`, and the console says why.
- **You can move the MP3 later.** Change `file` in the manifest you keep. Listeners who have the song on their device don't download it again, because the player knows it by its hash and not by its address.
- **Let browsers ask for the manifest again**, as `no-cache` does here, or they may go on using the old address. `openSongFile` tells them to keep `manifest.json` for good, so with that, a changed manifest needs a new address.
- **For private songs with signed addresses**, keep the manifest as it is and fill in `file` when you send it: `{ ...manifest, file: signedAddress }`. The player asks for the manifest once and uses that address until it is closed, so it has to stay valid for as long as someone may listen.
- **The waveform is yours to serve.** The player doesn't use it. If you asked for one, `waveform.bin` is next to the MP3, and `manifest.waveform.file` is only its name.
