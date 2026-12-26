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
| `src/manifest.ts` | both | The manifest type, the only thing the two sides share |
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

1. **Every file overlaps its neighbours.** Each has 100 ms of extra real audio on both sides, except where the song starts or ends. The player skips it, so the least accurate part of an MP3 is never heard.
2. **Chunks are placed by sample number** on the `AudioContext` clock. Each starts on the sample after the previous one ends, and nothing waits for an "ended" event.
3. **The `AudioContext` runs at the manifest's sample rate.** Otherwise the browser would resample each chunk separately, which can be heard at the joins.

### Loading

The player decodes from one chunk behind the playhead to two ahead, and drops the rest. The compressed files are small, so it downloads the whole song in the background, from the playhead onward and then from the start, and keeps it in memory.

A chunk needed now cancels background downloads.

One bad chunk doesn't hold up the others:

- **After most failures** the loader waits two seconds and tries again. Meanwhile it gets the rest of the song, and chunks that failed before come last. If a background download fails too, the connection may be gone, so the background waits for the retry.
- **After a 404 or 410**, or when a file fails to decode again after an earlier failure, it stops asking.
- **When playback reaches a chunk it can't get**, it asks once more. If that fails, the state becomes `failed` and there is an `error` event, or a `console.error` if nobody listens for it. The player stays there: `play` tries again, and `seek` can move past it.

### Playlist

`Player.open` takes one manifest address or a list. There is always a playlist: one address becomes a list of one song. It loads every manifest first, so all lengths are known and changing songs is immediate. If one can't be loaded, `open` rejects. All songs must have the same sample rate, because they share one `AudioContext`; `makeChunks` always uses 48 kHz.

Each song gets its own `Loader`, made when the song becomes the current one. The old song's audio is dropped then. At the end of a song the player goes on to the next, and it pauses at the end of the last.

### States

`paused`, `playing`, `buffering`, `winding` and `failed`. The `NEXT` table in `player.ts` lists every allowed move, and any other move throws, because it means there is a bug in the player.

## Decisions, and why

| Decision | Reason |
|---|---|
| MP3 | An iPhone on iOS 18.3.2 couldn't decode any Ogg file, and WebKit on a Mac cut 128 samples off the start of Ogg Vorbis. MP3 decoded to the exact length, with no shift, on that iPhone and in Chromium, Firefox and WebKit. |
| Separate files, not one file with byte ranges | They are simpler to serve and cache, and the browser's Cache API refuses partial responses. One file may pay off with thousands of songs in cloud storage. |
| Waveform optional, in its own file | It was almost the whole manifest: 748 of 749 KB for a stereo song of about 8 minutes. The player doesn't use it, so only apps that draw the song ask for it and download it. This is version 2 of the manifest. Version 1 had the waveform inside, and is no longer read. |
| ffmpeg only on the server | Common browser builds of ffmpeg are GPL, which is a problem in app stores. Keep ffmpeg out of anything shipped to users. A Docker image that contains it also counts as distributing it. |
| Users install ffmpeg themselves | `ffmpeg-static` was tried and worked, but it is GPL-3.0-or-later and WGP is MIT. Its ffmpeg for Macs with Apple chips is also built with `--enable-nonfree`, so it can't be passed on to others. |
| Chunks are for listening only | They are lossy, and LAME makes them about 5% quieter. Keep the original upload for any final output. |
| The player holds the playlist | It needs to know what comes next to play songs without a gap later on. The list is fixed once opened, to keep it small. |

The aim is the smallest version that works, so check before adding features or options.

## What was measured

With one stereo song of about 8 minutes, on a Mac:

| | |
|---|---|
| Preparation | 6.5 s |
| Result | 50 chunks, 9.9 MB, plus a manifest under 1 KB. The optional waveform is 561 KB. |
| Memory in the player | about 16 MB decoded (calculated) and 10 MB compressed |
| Jump to a part not yet downloaded, with 400 ms added to each request | 428–455 ms |
| Jump once everything is downloaded, with the network off | 15–56 ms |
| Roughness at joins, in recordings of a steady tone | 0.00016, against about 0.0002 elsewhere |

The jump and join figures come from Chromium, Firefox and WebKit. The browser scripts that produced them were throwaway and are not included.

The demo was also used on the iPhone and worked, with no gap noticed. Its live output has not been recorded and measured. No Android phone has been tried.

## Known limits

- **Playback stops at a missing chunk.** It doesn't skip to the next one by itself; the app has to `seek` past it.
- **There is a short gap between songs**, because the next one only starts loading when the last one ends.
- **The whole compressed song stays in memory**, about 1.2 MB per minute. An hour takes about 72 MB.
- **Opening a song downloads all of it**, even if only a few seconds are played.
- **Requests can't carry custom headers.** Access control has to use cookies on the same origin, or addresses that need no headers.
- **Song files are cached for good.** `openSongFile` marks them as never changing, so if you prepare a song again, put it at a new address.
- **Tests use a fake `AudioContext`.** Nothing here tests a real browser automatically, and `serve.ts` has no test of its own.
- **On iPhones**, the silent switch hasn't been tested. An interruption such as a call is meant to pause the player, which has only been tested with the fake `AudioContext`.

## What to do next

1. **Try it on an Android phone**, and check the silent switch and a phone call on an iPhone.
2. **Add a small test in real browsers.** Send its sound to a recorder or a silent output, not to the speakers.
3. **Publish it, if wanted.** The package is still marked `private` in `package.json`, so it can't be published by accident.

Ideas that were discussed and left for later:

- **Gapless between songs.** The format is ready for it: every song is 48 kHz with an exact length. `Run` in `output.ts` only knows "play these samples at this time", so the next song's first chunk could be scheduled like any other.
- **Offline use.** The files could be stored with the Cache API. Preparing a song would still need the server.
