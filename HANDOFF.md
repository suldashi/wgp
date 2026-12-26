# Handoff: WGP, a chunked audio player

For whoever picks this project up, with no earlier knowledge of it. Written 26 December 2026.

## What this is

A library that plays long songs in the browser without decoding them whole. A server cuts each song into MP3 files of 10 seconds, or another length you choose, and writes a manifest. The browser player downloads those files and plays them as one unbroken song.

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
| `src/loader.ts` | browser | Decides what to have ready, downloads and decodes it |
| `src/net.ts` | browser | Downloads one file, notices when that stalls, and says how long to wait before a retry |
| `src/beat.ts` | browser | Keeps the player and its timeouts going in a hidden tab |
| `src/clock.ts` | browser | Tells what you are hearing, without the jitter of the audio clock |
| `src/disk.ts` | browser | Keeps files between visits |
| `src/output.ts` | browser | Plays pieces of sound at exact times, with short fades |
| `demo/` | both | The test page and its server |

The `README.md` gives an overview of the API, and `docs/` has the details. The host app handles everything else: accounts, uploads, storage, and who may hear a song.

## How it works

### Preparing a song

`makeChunks(source, format, sourceChannels, dir, { waveform, sampleRate, chunkSeconds, signal })` decodes with ffmpeg to 48 kHz, or 44.1 kHz if asked for, in mono or stereo. It writes `0.mp3`, `1.mp3` and so on at 160 kbit/s, encoding four at a time.

- `format` is ffmpeg's name for the container (`mp3`, `wav`, `flac`, `ogg`, `aac`, `mov`). It is passed explicitly so that ffmpeg can't guess a format that opens other files, such as a playlist. Work it out from the file's content, not its name: the npm package `music-metadata` can do this.
- `chunkSeconds` is 10 by default, and from 5 to 60. It is rounded to a whole number of waveform points, or those would drift. The player takes the length from the manifest.
- `waveform` is off by default. With `true` it also writes `waveform.bin`, and the manifest gets a `waveform` entry that names it.
- The manifest is written last, under another name until it is whole. If it exists, the song is complete.
- If preparation fails, the caller removes the folder. `UnreadableAudio` means ffmpeg couldn't read the file. A full disk, or an ffmpeg that is missing or was stopped, gives another error.
- **Don't go by ffmpeg's exit code alone.** There is none when it is killed, and with a full disk it is 0 unless `-xerror` is on. Both used to give a manifest for a song that was cut short or had empty chunks.

### Gapless playback

Three things make the joins inaudible. Keep all three.

1. **Every file has 100 ms of extra sound on both sides**, which the player skips, so the least accurate part of an MP3 is never heard. It is real audio from the neighbouring chunks. Where the song starts or ends, `continuation` in `transcode.ts` makes it up by turning the song around that point.
2. **Chunks are placed by sample number** on the `AudioContext` clock. Each starts on the sample after the previous one ends, also from one song to the next, and nothing waits for an "ended" event.
3. **The `AudioContext` runs at the manifest's sample rate.** Otherwise the browser would resample each chunk separately, which can be heard at the joins.

Safari on a Mac (26.6) leaves the encoder's delay in: every decoded chunk is too long, and its sound 576 samples late, which is 12 ms at 48 kHz. `bufferStart` in `player.ts` sees that from the length and skips it, so `position` is right for apps that depend on timing.

### Position

`position` has to be steady, for apps that draw or judge timing by it. `currentTime` isn't: it stands still and then jumps with every block of sound, and Chrome rounds `outputLatency` to 8 ms. So `Clock` moves along with `performance.now()`, and averages the difference with the audio clock over half a second. If they differ by more than 50 ms, the sound was interrupted or changed device, and it starts again.

Measured over 6 s, the spread of `position` went from 13 to 0.4 ms in Chrome, 10 to 1.5 in Firefox and 3.3 to 1.1 in Playwright's WebKit, where 1 ms is how exact `performance.now()` is. That says how steady it is, not how right: the delay to the speakers is what the browser reports. Playwright's WebKit reports none, so there `position` is ahead of the sound.

Scheduling sound uses `currentTime` itself, which is exact for that.

### Stopping, seeking and scrubbing

- **Every start and stop is planned 20 ms ahead** (`LEAD` in `output.ts`), and fades over 8 ms. The two have to be equal, or old and new sound add up during a seek.
- **Don't read `gain.value` to find out how far a fade is.** Firefox leaves automation out of it, so nearly every pause and seek clicked. `Run` works it out from the times instead.
- **A new snippet stops the one before.** They used to overlap while scrubbing, which doubled the volume.
- **Chunks are decoded one at a time**, the most urgent first. Decoding can't be cancelled, so dragging across a song used to queue dozens of chunks ahead of the one where you stopped.

In recordings of a steady tone in Chromium, Firefox and Playwright's WebKit, pausing, seeking, scrubbing and winding no longer click.

### In a hidden tab

Browsers let timers go off only once a second in a hidden tab, and Chrome only once a minute after a while if there is nothing to hear, for example at volume 0. Only 20 to 30 seconds of sound are lined up, so the song had gaps. `Beat` plays a silent sound of a second again and again, and its `ended` event, which isn't held back, does what the 50 ms timer does. It also sets off the timeouts made with `after` that are overdue, so stalls and retries are in time too. It only runs while playing, buffering or winding.

`ended` depends on the audio clock, so nothing happens while the context is suspended or the page is frozen. When the tab is shown again, the loader tries at once what had failed.

### Loading

`Loader` has three layers for the whole playlist. Each has a list of what it wants, the most urgent first, made again whenever the playhead reaches another chunk or the playlist changes:

1. **Decoded audio**, about 3.9 MB per stereo chunk: the current chunk, those that make up the next 20 seconds (two of the usual 10) and one behind. What is ahead runs on into the next song.
2. **Compressed files**, about 0.2 MB each: those same chunks, then the first chunk of the next three songs, this one and the previous one, then the rest of this song, from the playhead to the end and then from the start.
3. **Files on disk**: all of those, then the rest of this song if it didn't fit in memory, and then all of the next song.

There are no endless loops. The layers look again after a tick while playing, a seek, another song, a change to the playlist, a download or a decode.

`memoryMB` (64 by default) limits both together, approximately. Decoded audio takes its part first, and files get what is left: about 48 MB, or 40 minutes. When that is full, files that are no longer wanted go, the oldest first. The current and next chunk are always kept, so it never uses less than about 8 MB with chunks of 10 seconds, and more with longer ones.

Chunks are downloaded one at a time, the most urgent first, so a slow connection isn't shared. A chunk needed now cancels the others. Only a retry runs next to another download.

`Disk` uses IndexedDB, and finds files by the hash in the manifest, so a chunk it has is never downloaded again, whatever its address.

- **It never gets in the way.** Without IndexedDB, or if it doesn't answer within a second, the player works without it. A file that can't be read within two seconds is downloaded.
- **`diskMB`** (256 by default) limits it. The chunks unused for longest go first. Two tabs don't see each other's files until they are opened again, so together they can go over it.
- **If the browser runs out of room first**, new files aren't kept until old ones expire, and playing goes on as usual. Don't make room by removing old files: Chromium often doesn't give that room back, even seconds later, so each try removed more until nothing was left.
- **`diskDays`** (14 by default) counts from when a chunk was last stored or read from disk. Old chunks are removed when a player opens.
- **It checks each file against its hash** before storing it, where the browser allows that: on https and localhost. A stored file that can't be decoded is removed.
- **Chunks are fetched with `no-store`** while it is on. Otherwise the browser would keep its own copy too, which nobody could limit or clear.

One bad chunk doesn't hold up the others:

- **After most failures** the loader tries again, for as long as it takes. It waits about 1 second, then 2, 4, 8 and 16, and then 30 each time, and starts over once a download succeeds. There is one timer for all chunks. Meanwhile it gets the rest of the song, and chunks that failed before come last. If a background download fails too, the connection may be gone, so the background waits for the retry.
- **A stalled download is a failure too.** After 10 seconds without any data it is cancelled. This matters when a phone goes from Wi-Fi to mobile: the old connection can go quiet without an error. A slow download that keeps moving is left alone.
- **So is a file of the wrong size**, which was cut off or is something else, such as the login page of a Wi-Fi network.
- **`Retry-After`** is respected, up to 5 minutes. Until then only a chunk that playback needs is asked for.
- **After a 404 or 410**, or when a file can't be decoded twice, it stops asking.
- **When playback reaches a chunk that failed**, it asks again right away, at most once a second. So do `play` and `seek` while buffering, and the browser's `online` event does it for everything, as does showing the tab again.
- **While playback waits** the state stays `buffering`, and one `console.warn` says why, until it plays again. It only becomes `failed` for a chunk the loader gave up on, with an `error` event, or a `console.error` if nobody listens for it. The player stays there: `play` tries again, and `seek`, `next` or removing the song plays on from there.

Manifests are different, because the app is waiting for an answer. They are tried up to 4 times, four at a time, and then `open`, `add` or `setPlaylist` rejects.

### Playlist

`Player.open` takes the app's `AudioContext`, and one manifest address or a list. One address becomes a list of one song. It loads every manifest first, so all lengths are known and changing songs is immediate. If one can't be loaded, `open` rejects. All songs must have the same sample rate, because they share one `AudioContext`; `makeChunks` uses 48 kHz unless told otherwise.

Songs follow each other without a gap. `schedule` lines up every chunk that is decoded, on into the next songs. `follow` changes the current song, and fires `track`, once you hear it, up to 50 ms late. If the next song isn't there in time, the player buffers at its start. It pauses at the end of the last song.

`setPlaylist`, `add`, `remove` and `move` change the playlist, and all go through `edit`. It gives the loader the new list, which forgets songs that are gone from memory but not from disk. The next song may already be lined up, 10 to 30 seconds ahead. If it is no longer next, `cut` in `output.ts` takes it back and `schedule` lines up the right one. The current song isn't touched.

The playlist can be empty. Then the player stays `paused`, `track` is -1, and `play` fires `error`. Songs added later must match the rate of the `AudioContext` too.

Changes that load a manifest happen in the order they were asked for, so one that hangs holds up the later ones, until it is given up after about 50 seconds.

### States

`paused`, `playing`, `buffering`, `winding`, `scrubbing`, `failed` and `suspended`. The `NEXT` table in `player.ts` lists every allowed move, and any other move throws, because it means there is a bug in the player.

`suspended` goes before all others: it is the state whenever the `AudioContext` isn't running. What to do afterwards is kept in `later`, which calls like `pause` and `seek` change meanwhile. The context tells about changes a little late, so the calls that depend on it look at `context.state` first, through `contextChanged`.

## The browser test

`test/browser/` plays a tone of 440 Hz in Chromium, Firefox and Playwright's WebKit, and looks at every sample that leaves `player.output`. That is disconnected from the speakers, so the test is silent. Keep it that way.

- **A click** is a sharp bend between three samples. Clean sound stays under 0.003 here and the limit is 0.004. Without fades it was 0.07 to 0.14.
- **Sounds that add up** show in the peak: 0.34 is right, and overlapping snippets gave 0.67.
- **Joins** are compared with the tone itself, on the exact sample. They differ by 0.0004, and one sample off gives 0.021.
- **Don't record with an `AudioWorklet`.** Headless Chromium leaves blocks of 128 samples out of it, mostly when sounds start and stop. That looks just like clicks, but another recorder in the same run heard none. So the test uses the old `ScriptProcessorNode`.
- **One click is unexplained.** Chromium had one of 0.055 once, while decoding was slow. It didn't come back in about 80 more tries of that check. If it does, the message says where it was: right between two blocks it can be the recorder that lost one, and anywhere else it is the player.

## Decisions, and why

| Decision | Reason |
|---|---|
| MP3 | An iPhone on iOS 18.3.2 couldn't decode any Ogg file, and WebKit on a Mac cut 128 samples off the start of Ogg Vorbis. MP3 decoded to the exact length, with no shift, on that iPhone and in Chromium, Firefox and WebKit at the time. Safari 26.6 turned out to add a fixed 576 samples, which the player skips. |
| Separate files, not one file with byte ranges | They are simpler to serve and cache, and the browser's Cache API refuses partial responses. One file may pay off with thousands of songs in cloud storage. |
| Waveform optional, in its own file | It was almost the whole manifest: 748 of 749 KB for a stereo song of about 8 minutes. The player doesn't use it, so only apps that draw the song ask for it and download it. Version 1 of the manifest had it inside. |
| ffmpeg only on the server | Common browser builds of ffmpeg are GPL, which is a problem in app stores. Keep ffmpeg out of anything shipped to users. A Docker image that contains it also counts as distributing it. |
| Users install ffmpeg themselves | `ffmpeg-static` was tried and worked, but it is GPL-3.0-or-later and WGP is MIT. Its ffmpeg for Macs with Apple chips is also built with `--enable-nonfree`, so it can't be passed on to others. |
| Chunks are for listening only | They are lossy, and LAME makes them about 5% quieter. Keep the original upload for any final output. |
| A size and SHA-256 for every chunk in the manifest | The size lets the player plan its memory. The hash lets the disk layer know a chunk it already has, whatever its address. |
| Made-up sound around a song | Without it, a sound that went on from one song into the next had a click at the join: a roughness of 0.17, against 0.0003 with it. |
| IndexedDB, not the Cache API | The Cache API only works on https and localhost, so not when trying the demo on a phone. |
| Songs are only gapless if the uploads were | The player adds no gap and removes none. It doesn't guess which silence to trim or smooth over a join, because that could change the music. Lossless files keep their exact length. Many MP3, M4A and AAC files have a little silence added by their encoder, and ffmpeg can't always tell. |
| The app makes and closes the `AudioContext` | Then it is always clear who controls it, and players and other sounds can share one. `play` still resumes it, because browsers only allow that from a click or tap. |
| The sample rate is set on both sides, and has to match | The player can't pick it, because the app makes the `AudioContext`. 44.1 kHz is for apps that already have an audio setup at that rate. Others aren't offered, because MP3 doesn't have most of them and ffmpeg would silently use another. |
| Of the rest, only `fetch` can be injected | Apps have a reason to: sending headers. The timers, clocks, IndexedDB and `crypto` are the same everywhere, and `diskMB: 0` turns the disk off. |
| One `output` node, not separate hooks before and after effects | Apps build their own chain behind it with plain Web Audio, and can tap that anywhere. It can be changed at any time, and the player needs no code for it. |
| Temporary errors never stop the player | Nobody should have to reload the page after losing the connection. The price is that `error` doesn't fire during a long outage, so an app that wants to show one looks at how long the state is `buffering`. |
| A silent sound as a timer, not a worker | A worker needs its own file or a `blob:` address, which a page's security policy can refuse. So does an `AudioWorklet`. |
| The player holds the playlist | It needs to know what comes next to play songs without a gap. |

The aim is the smallest version that works, so check before adding features or options.

## What was measured

With one stereo song of about 8 minutes, on a Mac:

| | |
|---|---|
| Preparation | 6.5 s |
| Result | 50 chunks, 9.9 MB, plus a manifest of about 6 KB. The optional waveform is about 575 KB (calculated). |
| Memory in the player | about 16 MB decoded (calculated) and 10 MB compressed |
| Jump to a part not yet downloaded, with 400 ms added to each request | 428–455 ms |
| Jump once everything is downloaded, with the network off | 15–56 ms |
| Roughness at joins between chunks, in recordings of a steady tone | 0.00016, against about 0.0002 elsewhere |
| Roughness where one song joins the next, measured later with another tone | 0.0002, against about 0.0001 elsewhere |

The jump and join figures come from Chromium, Firefox and WebKit. The browser scripts that produced them were throwaway and are not included.

The demo was also used on the iPhone and worked, with no gap noticed. Its live output has not been recorded and measured. No Android phone has been tried.

## Known limits

- **A damaged upload can become a shorter song.** ffmpeg skips what it can't read. A song of 30 s with 10% of the file overwritten or missing came out as about 27 s in most formats, and one cut off at 60% as 18 s, all with exit code 0. A cut-off MP3, Ogg or WAV gives no message either. `makeChunks` doesn't refuse files for the messages, because one with a little damage may still be worth playing.
- **Preparing has no time limit by itself.** If ffmpeg hangs, so does `makeChunks`, unless the app passes a `signal`.
- **A server that needs more than 10 seconds to start answering** never gets its files through, because that looks like a stall.
- **A file on the server that doesn't have the size in the manifest** is tried forever, because it can't be told from one that was cut off.
- **Playback stops at a missing chunk.** It doesn't skip to the next one by itself; the app has to `seek` past it.
- **Removing the current song isn't gapless.** The next one starts at once if it is decoded, and otherwise after a moment of buffering.
- **Changing the next song in the last instant** before it is heard can click or leave a very short gap, because its sound is already on its way to the speakers.
- **A very long playlist takes a while to open**, because every manifest is loaded first, four at a time. 1000 songs took half a second without network delay, and would take about 25 seconds with 100 ms per request. They also took about 50 MB of memory on top of `memoryMB`.
- **Opening a song downloads all of it, and the next one too**, as far as there is room, even if only a few seconds are played.
- **Songs stay on the device** until they expire or the app calls `Player.clearDisk()`. They are not encrypted.
- **Song files are cached for good.** `openSongFile` marks them as never changing, so if you prepare a song again, put it at a new address.
- **`npm test` uses a fake `AudioContext`.** What you hear is only tested by `npm run test:browser`, which has to be run separately. It doesn't cover Safari itself, phones, hidden tabs or bad connections.
- **On iPhones**, the silent switch mutes the player. An app can change that for its whole page with `navigator.audioSession`, as `docs/player.md` explains, but this hasn't been tried here. An interruption such as a call should make the player `suspended` until it is over, which has only been tested with the fake `AudioContext`.

## What to do next

1. **Try it on an Android phone**, and check a phone call and a locked screen on an iPhone.
2. **Publish it, if wanted.** The package is still marked `private` in `package.json`, so it can't be published by accident.

Ideas that were discussed and left for later:

- **Playlists with the manifests inside**, so that a long one opens with one request instead of one per song, and one missing manifest doesn't fail all of it. One way: `open`, `add` and `setPlaylist` also take `{ url, manifest }`, where `url` only says where the chunks are. The price is size, about 6 KB per song of 8 minutes, mostly hashes. A simpler solution is still to be found.
- **Offline use.** The chunks are on disk, but the manifests aren't, and only this song and the next are fetched ahead. Preparing a song would still need the server.
