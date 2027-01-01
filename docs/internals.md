# How wgp works inside

wgp plays long songs in the browser without decoding them whole. A Node.js server makes one MP3 of each song, and a manifest that maps times to places in it. The browser player downloads the MP3 a chunk at a time, with `Range`, and plays the chunks as one unbroken song. A chunk is 5 seconds of the song, and the bytes to get for it. It is only an entry in the manifest: the MP3 isn't divided, and the bytes of neighbouring chunks overlap.

For contributors and coding agents: the design, the rules to keep, and why. For the API, read [Using the player](player.md) and [Preparing songs](preparing.md).

## Commands

Needs Node.js 22.18 or newer, and ffmpeg with libmp3lame and ffprobe on the `PATH`.

```sh
npm install                       # also builds dist/
npm test                          # fake AudioContext, no sound
npm run typecheck
npm run test:browser              # real browsers, silent, about 2 minutes
npm run example                   # after changing src/: updates examples/static/player/, commit the result
npm run convert -- "/path/to/original.mp3"   # one song per folder, and not called song.mp3
```

`test:browser` first needs `npx playwright install chromium firefox webkit`, once.

## Files

| Path | Runs in | Job |
|---|---|---|
| `src/transcode.ts` | Node.js | `prepareSong`: song in, MP3 written and manifest returned |
| `src/mp3.ts` | Node.js | Finds the frames of an MP3, and maps times to them |
| `src/manifest.ts` | both | The manifest (version 5): its type, and `encodeManifest` and `decodeManifest`. All that the two sides share |
| `src/player.ts` | browser | The public `Player`: states, position, scheduling, playlist |
| `src/loader.ts` | browser | Decides what to have ready, downloads and decodes it |
| `src/net.ts` | browser | Downloads a file or a part of one, notices stalls, sets the wait before a retry |
| `src/delay.ts` | browser | Finds out how many samples this browser leaves out of a part of an MP3 |
| `src/disk.ts` | browser | Keeps files between visits, in IndexedDB |
| `src/output.ts` | browser | Plays pieces of sound at exact times, with short fades |
| `src/stretch.ts` | browser | Makes sound faster or slower at the same pitch |
| `src/clock.ts` | browser | A steady position from the jittery audio clock |
| `src/beat.ts` | browser | Keeps timers going in a hidden tab |
| `scripts/convert.ts` | Node.js | Prepares one song from the command line |
| `examples/static/` | browser | Page with four songs and a compiled copy of the player, published on GitHub Pages |
| `examples/server/` | Node.js | Takes uploads, prepares and serves them. Its `serve.ts` answers `Range`, and the tests use that too. No packages of its own: it finds `@suldashi/wgp` in this one, so it needs `dist/` |
| `examples/vue/` | browser | Vue app for that server. Own `package.json` and `typecheck`, uses `dist/` through a link |

The host app handles accounts, uploads, storage and who may hear a song.

## Rules

Breaking one of these causes bugs that are hard to notice.

**Scope**
- No npm dependencies at runtime. Keep it small, and agree on new features or options first.
- Never ship ffmpeg to users, because of its licence. That includes `ffmpeg-static` and Docker images.

**Sound**
- Start the bytes of a chunk at least 12 frames early (`RUN_IN`), and skip those when playing. MP3 frames use data from the ones before.
- Start them on a whole sample at the player's rate, or the chunk is a fraction of a sample away from the one before. From 44.1 to 48 kHz that is every 49 frames, or 1.28 seconds.
- Don't work out a browser's delay from the length of what it decodes. That is the same everywhere, but WebKit starts 529 samples later. `decoderSkip` tries it with a click.
- Place chunks by sample number on the `AudioContext` clock. Never wait for an `ended` event to start the next one.
- The `AudioContext` must run at the manifest's sample rate, or chunks don't start on whole samples and the joins can be heard.
- Plan every start and stop 20 ms ahead (`LEAD`), with an 8 ms fade (`FADE`). Starts and stops need the same lead, or old and new sound add up.
- Don't read `gain.value` to see how far a fade is. Firefox leaves automation out of it. `Run` works it out from the times.
- Don't work long in the task that starts or stops sound. Firefox only passes that on when the task ends, so after more than `LEAD` it is late and clicks.
- Schedule with `currentTime`. Use `Clock` only for the position.
- Decode one chunk at a time, the most urgent first. Decoding can't be cancelled.

**States**
- The `NEXT` table in `player.ts` lists every allowed move. Any other move throws, because it is a bug in the player.
- The app owns the `AudioContext`. The player may resume it, but never closes it.

**Preparing**
- Don't trust ffmpeg's exit code alone. There is none when it is killed, and with a full disk it is 0 without `-xerror`.
- Move `song.mp3` into its place last. If it exists, it is complete.
- Never change the original.
- Only accept the containers in `FORMATS`, and pass the one ffprobe found to ffmpeg explicitly. Others, such as playlists, can open other files.

**Tests**
- Tests must be silent. Disconnect `player.output` from the speakers before playing.
- Don't record with an `AudioWorklet`. Headless Chromium drops blocks of 128 samples, which looks like clicks.

## How it works

### Preparing

`probe` asks ffprobe for the format, channels and length, whatever the file is called. Then `prepareSong` makes one MP3:

- **An MP3** is served as it is, unless `forceReencode` is set. `findFrames` reads the header of every frame, and gives up on whatever it isn't sure of: anything but MPEG-1 Layer III, a file that changes its rate or channels, and anything between two frames. `mapSong` adds where the frames start in the file.
- **Anything else** is decoded to 48 kHz (or 44.1), mono or stereo, and encoded by a second ffmpeg. It gets 0.1 seconds of made-up sound at both ends, where `continuation` turns the song around that point.

An encoded MP3 ends up with only its frames. The one that describes the file goes, after `findFrames` has read from it how much padding the encoder added. Then `check` decodes the result from start to end, and measures the waveform on the way. If a copied MP3 fails that, it is encoded instead.

`mapSong` finds the bytes for every 5 seconds: at least 12 frames before and 6 after. `skip` is the distance from the first of those to the time on the map, and for the first chunk that is all the padding: what the encoder added, the 529 samples of the decoder, and the made-up sound.

Everything is made in a folder of its own inside the song's folder, and moved when it is done. `UnreadableAudio` means the file is the problem, and any other error means the server is.

### Playing

- **Scheduling:** `schedule` lines up every decoded chunk, on into the next songs. `follow` changes the current song once it is heard, up to 50 ms late.
- **Speed:** at 1, chunks are played as they are. At any other speed, `Stretch` makes new sound from them, in steps of 20 ms. Each step begins up to 15 ms from where it should, where the waves fit best on the step before, and is faded into it (WSOLA). It reads across chunks and songs, so joins need nothing special. `scheduleStretched` makes blocks of half a second, up to 4 seconds ahead: one when it starts, and more with every tick. It needs 55 ms of the song beyond where it is, so close to the end of a chunk it waits for the next one too (`needed`).
- **Position:** `Clock` follows `performance.now()` and averages its difference with the audio clock over half a second. It starts again if they differ by more than 50 ms.
- **WebKit** leaves out the first 529 samples of every part, and other browsers don't. `decoderSkip` finds out once, and `bufferStart` takes it into account.
- **Suspended:** this state comes before all others while the context isn't running. `later` keeps what to do afterwards. The context reports changes late, so calls check `context.state` first, through `contextChanged`.
- **Hidden tabs:** browsers hold timers back there. `Beat` plays a silent sound of one second again and again, and its `ended` event does the timer's work. It can't help while the page is frozen or the context is suspended.

### Loading

`Loader` keeps three lists for the whole playlist, the most urgent first. They are made again when the playhead reaches another chunk or the playlist changes.

1. **Decoded**, about 2.1 MB per stereo chunk: the current chunk, the next 20 seconds of the song and one chunk behind. At another speed that is still counted in the song, so at 4 it lasts 5 seconds.
2. **Compressed**, about 0.1 MB each: those, then the first chunk of the next three songs, this one and the previous one, then the rest of this song.
3. **On disk:** all of those, then the rest of this song and all of the next.

`memoryMB` limits the first two together, approximately. The current and next chunk are always kept.

Chunks are downloaded one at a time. One that is needed now cancels the others, and only a retry runs next to another download.

| Problem | What happens |
|---|---|
| Most failures, also a file of the wrong size | Tried again after about 1, 2, 4, 8 and 16 seconds, then every 30, without end |
| No data for 10 seconds | Counts as a failure. A slow download that keeps moving is left alone |
| `Retry-After` | Respected, up to 5 minutes, except for a chunk that playback needs |
| 404, 410, or undecodable twice | Given up. The state becomes `failed` when playback gets there |
| Back online, tab shown, or `play` or `seek` while buffering | Tried again right away |
| A manifest fails | Up to 4 tries, then `open`, `add` or `setPlaylist` rejects. Most 4xx answers reject at once |

While waiting, the state is `buffering` with one `console.warn` and no `error` event.

### Disk

A chunk is found by `hash:sampleRate:time`, whatever its address: the hash of its MP3, the rate it was prepared for, because the same MP3 is divided differently for another one, and its time in seconds. Its size has to be right too, in case another version of wgp divided it differently. The hash is of the whole MP3, so it can't tell whether a single part arrived undamaged. One that can't be decoded is removed again. The disk never holds up playing: without IndexedDB, or if it is slow, the player works without it. Chunks are fetched with `no-store`, so the browser doesn't keep a second copy.

If the browser runs out of room, new files aren't kept until old ones expire. Don't remove old files to make room: Chromium often doesn't give it back, so every try removes more.

### Playlist

All manifests are loaded first, so every length is known. Every change goes through `edit`, and changes that load manifests happen in the order they were asked for. If a song that is already lined up is no longer next, `cut` in `output.ts` takes it back. The playlist can be empty: `track` is then -1.

### Browser test

It plays a 440 Hz tone and checks every sample that leaves `player.output`.

| Check | Good | Bad |
|---|---|---|
| Click: a sharp bend between three samples | under 0.003, limit 0.004 | 0.07 to 0.14 without fades |
| Peak: sounds that add up | 0.34 | 0.67 |
| Join: difference from the tone | 0.0004 | 0.021 if one sample off |

Three clicks are unexplained. Chromium once had one of 0.055 that didn't come back in about 80 tries. WebKit once had one of 0.071 while seeking, in the middle of a block, when ffmpeg and a dev server were busy on the same computer. It didn't come back in two runs with nothing else going on. Chromium once had one of 0.342 while scrubbing, which is the full height of the tone, on a multiple of 128 samples. That is where the browser hands over sound, so a sound may have started too late, after its fade. It didn't come back in 12 tries. If one does, look at the place in the message: right between two blocks it can be the recorder, anywhere else it is the player.

## Decisions

| Decision | Reason |
|---|---|
| MP3 | iOS 18.3.2 couldn't decode Ogg, and WebKit cut samples off Ogg Vorbis. MP3 has the exact length everywhere, apart from Safari's fixed delay. |
| One MP3 and byte ranges, not separate files | Much less to make and keep track of, and an MP3 can keep its sound. It needs a server with `Range`, which nearly all have. |
| MP3s are copied as they are | Fast, and nothing is lost. `forceReencode` is for uploads that may hold more than sound. |
| The manifest is returned, not written | It often belongs in a database, and a second copy in a file could be out of date. It is returned packed, so what the app stores is what the player reads. |
| A manifest in JSON, with packed positions | It fits in a database, any tool can read and change the rest, and the positions would otherwise be most of it. |
| One stream for encoding | Encoding in pieces would use more cores, but the pieces have to be joined between frames that depend on each other. |
| Waveform optional, in its own file | It was 748 of 749 KB of the manifest, and the player doesn't use it. |
| No API for serving files | Nearly every web server, bucket and framework supports `Range`. The example server shows how to do it in plain Node.js. |
| One hash for the song, not one for every chunk | Hashes were three quarters of the manifest. All it costs is that a part can't be checked before it is kept. |
| IndexedDB, not the Cache API | The Cache API only works on https and localhost. |
| ffprobe, not an npm package | It normally comes with ffmpeg and agrees with it, and apps don't have to work out the format. |
| Songs are only gapless if the originals are | Trimming or smoothing by guesswork could change the music. |
| Speed keeps the pitch | It is what people expect from a player. `playbackRate` would be much simpler, but works like a tape. |
| Stretching on the main thread | It takes about 4 ms for every second on a Mac. An `AudioWorklet` needs its own file or a `blob:` address, and a clock of its own. |
| No lock screen controls | Tried as `MediaControls`, with a silent `<audio>` and Media Session. It was unreliable, mostly on iPhones, and apps can do it themselves. |
| Sample rate set on both sides | The app makes the `AudioContext`, so the player can't choose. |
| Only `fetch` can be injected | Apps need it for headers. The rest is the same everywhere. |
| One `output` node | Apps build their own effects behind it with plain Web Audio. |
| Temporary errors never stop playing | Nobody should have to reload the page. Apps can watch how long it is `buffering`. |
| A silent sound as timer | A worker or `AudioWorklet` needs its own file or a `blob:` address, which a security policy can refuse. |

## Measured

A stereo song of about 8 minutes, on a Mac: prepared in 0.7 s if it is an MP3, and in 19 s if it is encoded. At 192 kbit/s that makes an MP3 of 11.5 MB and a manifest of 1.6 KB for 97 chunks. The player holds about 13 MB decoded, where the whole song would take about 190 MB.

Chunks have some bytes in common, so listeners download 1.09 times the size of the MP3, or 1.17 times if its rate isn't that of the player.

## Known limits

- A damaged upload can become a shorter song without an error. `reportedSeconds` can show it, but not for every format.
- A part that arrives with the right size but the wrong bytes, and still decodes, is played and kept.
- `prepareSong` has no time limit unless the app passes a `signal`.
- A server that needs more than 10 seconds to start answering counts as stalled, every time.
- A part whose size differs from the manifest is tried forever, and so is a server without `Range`.
- A copied MP3 that ends in the middle of a sound is off by up to 0.03 in its last 1000 samples, whatever decodes it. The browser test allows that where two of them join, but nowhere else.
- An MP3 that doesn't say how much silence its encoder added starts 529 samples later when it is encoded than when it is copied, because ffmpeg then leaves the decoder's delay in. Copied, it is closer to the original, and the same as in Apple's decoders.
- Playback stops at a missing chunk. The app has to `seek` past it.
- Changing the speed repeats what was on its way to the speakers, usually a few hundredths of a second, but more with Bluetooth.
- At another speed than 1, changing the next song in the last 4 seconds starts the sound again from the same place.
- Far from speed 1, sharp sounds such as drums are heard twice or left out, because a step is 20 ms whatever the speed.
- Removing the current song isn't gapless, and changing the next one in the last instant can click.
- Long playlists open slowly: about 25 seconds for 1000 songs at 100 ms per request.
- Opening a song downloads all of it and the next one, as far as there is room.
- Songs on the device aren't encrypted. They stay until they expire or the app calls `Player.clearDisk()`.
- A song that is prepared again needs a new address, or an old manifest from a cache can end up with the new MP3.
- The iPhone's silent switch mutes the player, unless the page sets `navigator.audioSession`.
- The tests don't cover Safari itself, phones, hidden tabs or bad connections. Safari and an iPhone were tried by hand with byte ranges, without problems. So was Android, but only before that, with separate files.

## Open work

- Try it with many MP3s from different encoders, and on Android again.
- Encode faster, if that turns out to matter.
- Try it on an iPhone with a phone call.
- Try other speeds on a phone.
- Open long playlists faster, without one request per manifest. Undecided.
- Offline use. Chunks are on disk, but manifests aren't.
