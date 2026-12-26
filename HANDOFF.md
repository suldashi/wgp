# Handoff: WGP, a chunked audio player

For whoever picks this project up, with no earlier knowledge of it. Written 26 December 2026.

## What this is

A library that plays long songs in the browser without decoding them whole. A server cuts each song into 10-second MP3 files and writes a manifest. The browser player downloads those files and plays them as one unbroken song.

A browser normally decodes the whole song, which takes about 192 MB of memory for a song of about 8 minutes. The player holds about 16 MB of decoded audio at a time.

The library works and has no runtime npm dependencies. The package is called `wgp` and is MIT licensed. It has not been published.

## Start here

You need Node.js 22.18 or newer, and ffmpeg with libmp3lame on your PATH.

```sh
npm install
npm test
npm run demo -- "/path/to/song.mp3" "/path/to/another.mp3"
```

The demo prints an address for this computer and one for phones on the same Wi-Fi. Its page has play, next and previous song, hold-to-wind, scrubbing and a button that plays the next join between two chunks. It also reports whether the browser decodes the chunks to exactly the right length.

## The parts

| File | Runs in | Job |
|---|---|---|
| `src/transcode.ts` | Node.js | `makeChunks`: song in, chunks and `manifest.json` out, and `waveform.bin` if asked for |
| `src/serve.ts` | Node.js | `openSongFile`: headers and stream for one file, for any web server |
| `src/manifest.ts` | both | The manifest type (version 4, the only one the player reads), the only thing the two sides share |
| `src/player.ts` | browser | The public `Player`: states, position, scheduling |
| `src/loader.ts` | browser | Downloads and decodes chunks |
| `src/output.ts` | browser | Plays pieces of sound at exact times, with short fades |
| `demo/` | both | The test page and its server |

The `README.md` shows the player's API. The host app handles everything else: accounts, uploads, storage, and who may hear a song.

## How it works

### Preparing a song

`makeChunks(source, format, sourceChannels, dir, { waveform })` decodes with ffmpeg to 48 kHz, in mono or stereo. It writes `0.mp3`, `1.mp3` and so on at 160 kbit/s, encoding four at a time.

- `format` is ffmpeg's name for the container (`mp3`, `wav`, `flac`, `ogg`, `aac`, `mov`). It is passed explicitly so that ffmpeg can't guess a format that opens other files, such as a playlist. Work it out from the file's content, not its name: the npm package `music-metadata` can do this.
- `waveform` is off by default. With `true` it also writes `waveform.bin`, and the manifest gets a `waveform` entry that names it.
- The manifest is written last. If it exists, the song is complete.
- If preparation fails, the caller removes the folder. `UnreadableAudio` means ffmpeg ran but failed, which is nearly always a bad file.

### Gapless playback

Three things make the joins inaudible. Keep all three.

1. **Every file has 100 ms of extra sound on both sides**, which the player skips, so the least accurate part of an MP3 is never heard. It is real audio from the neighbouring chunks. Where the song starts or ends, `continuation` in `transcode.ts` makes it up by turning the song around that point.
2. **Chunks are placed by sample number** on the `AudioContext` clock. Each starts on the sample after the previous one ends, also from one song to the next, and nothing waits for an "ended" event.
3. **The `AudioContext` runs at the manifest's sample rate.** Otherwise the browser would resample each chunk separately, which can be heard at the joins.

### Loading

`Loader` numbers the chunks through the whole playlist and has two layers. Each has a list of what it wants, the most urgent first, made again whenever the playhead reaches another chunk:

1. **Decoded audio**, about 3.9 MB per stereo chunk: the current chunk, two ahead and one behind. What is ahead runs on into the next song.
2. **Compressed files**, about 0.2 MB each: those same chunks, then the first chunk of the next three songs, this one and the previous one, then the rest of this song, from the playhead to the end and then from the start.

There are no endless loops. The layers look again after a tick while playing, a seek, another song, a download or a decode.

`memoryMB` (64 by default) limits both together, approximately. Decoded audio takes its part first, and files get what is left: about 48 MB, or 40 minutes. When that is full, files that are no longer wanted go, the oldest first. The current and next chunk are always kept, so it never uses less than about 8 MB.

A chunk needed now cancels background downloads.

One bad chunk doesn't hold up the others:

- **After most failures** the loader waits two seconds and tries again. Meanwhile it gets the rest of the song, and chunks that failed before come last. If a background download fails too, the connection may be gone, so the background waits for the retry.
- **After a 404 or 410**, or when a file fails to decode again after an earlier failure, it stops asking.
- **When playback reaches a chunk it can't get**, it asks once more. If that fails, the state becomes `failed` and there is an `error` event, or a `console.error` if nobody listens for it. The player stays there: `play` tries again, and `seek` can move past it.

### Playlist

`Player.open` takes one manifest address or a list. There is always a playlist: one address becomes a list of one song. It loads every manifest first, so all lengths are known and changing songs is immediate. If one can't be loaded, `open` rejects. All songs must have the same sample rate, because they share one `AudioContext`; `makeChunks` always uses 48 kHz.

Songs follow each other without a gap. `schedule` lines up every chunk that is decoded, on into the next songs. `follow` changes the current song, and fires `track`, once you hear it, up to 50 ms late. If the next song isn't there in time, the player buffers at its start. It pauses at the end of the last song.

### States

`paused`, `playing`, `buffering`, `winding` and `failed`. The `NEXT` table in `player.ts` lists every allowed move, and any other move throws, because it means there is a bug in the player.

## Decisions, and why

| Decision | Reason |
|---|---|
| MP3 | An iPhone on iOS 18.3.2 couldn't decode any Ogg file, and WebKit on a Mac cut 128 samples off the start of Ogg Vorbis. MP3 decoded to the exact length, with no shift, on that iPhone and in Chromium, Firefox and WebKit. |
| Separate files, not one file with byte ranges | They are simpler to serve and cache, and the browser's Cache API refuses partial responses. One file may pay off with thousands of songs in cloud storage. |
| Waveform optional, in its own file | It was almost the whole manifest: 748 of 749 KB for a stereo song of about 8 minutes. The player doesn't use it, so only apps that draw the song ask for it and download it. Version 1 of the manifest had it inside. |
| ffmpeg only on the server | Common browser builds of ffmpeg are GPL, which is a problem in app stores. Keep ffmpeg out of anything shipped to users. A Docker image that contains it also counts as distributing it. |
| Users install ffmpeg themselves | `ffmpeg-static` was tried and worked, but it is GPL-3.0-or-later and WGP is MIT. Its ffmpeg for Macs with Apple chips is also built with `--enable-nonfree`, so it can't be passed on to others. |
| Chunks are for listening only | They are lossy, and LAME makes them about 5% quieter. Keep the original upload for any final output. |
| A size and SHA-256 for every chunk in the manifest | The size lets the player plan its memory. The hash is for the disk layer that comes next: it will know a chunk it already has, whatever its address. Nothing checks the hash yet. |
| Made-up sound around a song | Without it, a sound that went on from one song into the next had a click at the join: a roughness of 0.17, against 0.0003 with it. |
| Songs are only gapless if the uploads were | The player adds no gap and removes none. It doesn't guess which silence to trim or smooth over a join, because that could change the music. Lossless files keep their exact length. Many MP3, M4A and AAC files have a little silence added by their encoder, and ffmpeg can't always tell. |
| The player holds the playlist | It needs to know what comes next to play songs without a gap. The list is fixed once opened, to keep it small. |

The aim is the smallest version that works, so check before adding features or options.

## What was measured

With one stereo song of about 8 minutes, on a Mac:

| | |
|---|---|
| Preparation | 6.5 s |
| Result | 50 chunks, 9.9 MB, plus a manifest of about 6 KB. The optional waveform is 561 KB. |
| Memory in the player | about 16 MB decoded (calculated) and 10 MB compressed |
| Jump to a part not yet downloaded, with 400 ms added to each request | 428–455 ms |
| Jump once everything is downloaded, with the network off | 15–56 ms |
| Roughness at joins between chunks, in recordings of a steady tone | 0.00016, against about 0.0002 elsewhere |
| Roughness where one song joins the next, measured later with another tone | 0.0002, against about 0.0001 elsewhere |

The jump and join figures come from Chromium, Firefox and WebKit. The browser scripts that produced them were throwaway and are not included.

The demo was also used on the iPhone and worked, with no gap noticed. Its live output has not been recorded and measured. No Android phone has been tried.

## Known limits

- **Playback stops at a missing chunk.** It doesn't skip to the next one by itself; the app has to `seek` past it.
- **Opening a song downloads all of it**, as far as it fits in memory, even if only a few seconds are played.
- **Requests can't carry custom headers.** Access control has to use cookies on the same origin, or addresses that need no headers.
- **Song files are cached for good.** `openSongFile` marks them as never changing, so if you prepare a song again, put it at a new address.
- **Tests use a fake `AudioContext`.** Nothing here tests a real browser automatically, and `serve.ts` has no test of its own.
- **On iPhones**, the silent switch hasn't been tested. An interruption such as a call is meant to pause the player, which has only been tested with the fake `AudioContext`.

## What to do next

1. **A disk layer** under the two in `Loader`, invisible to the app. It keeps a record of the chunks it has by their hash, so it can skip the server. Its limit is to be an option, 256 MB by default.
2. **Try it on an Android phone**, and check the silent switch and a phone call on an iPhone.
3. **Add a small test in real browsers.** Send its sound to a recorder or a silent output, not to the speakers.
4. **Publish it, if wanted.** The package is still marked `private` in `package.json`, so it can't be published by accident.

Ideas that were discussed and left for later:

- **Offline use.** Mostly a matter of the disk layer keeping whole songs, and manifests too. Preparing a song would still need the server.
