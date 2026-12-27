# How wgp works inside

wgp plays long songs in the browser without decoding them whole. A Node.js server cuts each song into short MP3 files and writes a manifest. The browser player downloads those files and plays them as one unbroken song.

For contributors and coding agents: the design, the rules to keep, and why. For the API, read [Using the player](player.md) and [Preparing and serving songs](server.md).

## Commands

Needs Node.js 22.18 or newer, and ffmpeg with libmp3lame and ffprobe on the `PATH`.

```sh
npm install                       # also builds dist/
npm test                          # fake AudioContext, no sound
npm run typecheck
npm run test:browser              # real browsers, silent, about 35 seconds
npm run example                   # after changing src/: updates examples/static/player/, commit the result
npm run convert -- "/path/to/song.mp3"   # one song per folder
```

`test:browser` first needs `npx playwright install chromium firefox webkit`, once.

## Files

| Path | Runs in | Job |
|---|---|---|
| `src/transcode.ts` | Node.js | `makeChunks`: song in, chunks and manifest out |
| `src/serve.ts` | Node.js | `openSongFile`: headers and stream for one file |
| `src/manifest.ts` | both | The manifest type (version 4), all that the two sides share |
| `src/player.ts` | browser | The public `Player`: states, position, scheduling, playlist |
| `src/loader.ts` | browser | Decides what to have ready, downloads and decodes it |
| `src/net.ts` | browser | Downloads one file, notices stalls, sets the wait before a retry |
| `src/disk.ts` | browser | Keeps files between visits, in IndexedDB |
| `src/output.ts` | browser | Plays pieces of sound at exact times, with short fades |
| `src/clock.ts` | browser | A steady position from the jittery audio clock |
| `src/beat.ts` | browser | Keeps timers going in a hidden tab |
| `src/controls.ts` | browser | Optional, its own import. `MediaControls`: lock screen, car and media keys, through a silent `<audio>` |
| `scripts/convert.ts` | Node.js | Prepares one song from the command line |
| `examples/static/` | browser | Page with four songs and a compiled copy of the player, published on GitHub Pages |
| `examples/server/` | Node.js | Takes uploads, prepares and serves them. No packages of its own: it finds `@suldashi/wgp` in this one, so it needs `dist/` |
| `examples/vue/` | browser | Vue app for that server. Own `package.json` and `typecheck`, uses `dist/` through a link |

The host app handles accounts, uploads, storage and who may hear a song.

## Rules

Breaking one of these causes bugs that are hard to notice.

**Scope**
- No npm dependencies at runtime. Keep it small, and agree on new features or options first.
- Never ship ffmpeg to users, because of its licence. That includes `ffmpeg-static` and Docker images.

**Sound**
- Keep the 100 ms of overlap on both sides of every file, and skip it when playing.
- Place chunks by sample number on the `AudioContext` clock. Never wait for an `ended` event to start the next one.
- The `AudioContext` must run at the manifest's sample rate, or every chunk is resampled separately and the joins can be heard.
- Plan every start and stop 20 ms ahead (`LEAD`), with an 8 ms fade (`FADE`). Starts and stops need the same lead, or old and new sound add up.
- Don't read `gain.value` to see how far a fade is. Firefox leaves automation out of it. `Run` works it out from the times.
- Schedule with `currentTime`. Use `Clock` only for the position.
- Decode one chunk at a time, the most urgent first. Decoding can't be cancelled.

**States**
- The `NEXT` table in `player.ts` lists every allowed move. Any other move throws, because it is a bug in the player.
- The app owns the `AudioContext`. The player may resume it, but never closes it.

**Preparing**
- Don't trust ffmpeg's exit code alone. There is none when it is killed, and with a full disk it is 0 without `-xerror`.
- Write the manifest last. If it exists, the song is complete.
- Only accept the containers in `FORMATS`, and pass the one ffprobe found to ffmpeg explicitly. Others, such as playlists, can open other files.

**Tests**
- Tests must be silent. Disconnect `player.output` from the speakers before playing.
- Don't record with an `AudioWorklet`. Headless Chromium drops blocks of 128 samples, which looks like clicks.

## How it works

### Preparing

`probe` asks ffprobe for the format, channels and length, whatever the file is called. `makeChunks` decodes to 48 kHz (or 44.1), mono or stereo, and encodes `0.mp3`, `1.mp3` and so on at 160 kbit/s, four at a time. Chunks are 10 seconds by default, rounded to a whole number of waveform points. The overlap is real sound from the neighbouring chunks. At the start and end of a song, `continuation` makes it up by turning the song around that point.

If it fails, the caller removes the folder. `UnreadableAudio` means the file is the problem, and any other error means the server is.

### Playing

- **Scheduling:** `schedule` lines up every decoded chunk, on into the next songs. `follow` changes the current song once it is heard, up to 50 ms late.
- **Position:** `Clock` follows `performance.now()` and averages its difference with the audio clock over half a second. It starts again if they differ by more than 50 ms.
- **Safari** leaves the MP3 encoder's delay in, so chunks are 576 samples late. `bufferStart` sees that from the length and skips it.
- **Suspended:** this state comes before all others while the context isn't running. `later` keeps what to do afterwards. The context reports changes late, so calls check `context.state` first, through `contextChanged`.
- **Hidden tabs:** browsers hold timers back there. `Beat` plays a silent sound of one second again and again, and its `ended` event does the timer's work. It can't help while the page is frozen or the context is suspended.

- **Lock screen:** the player knows nothing about it. `MediaControls` only uses its public API. For Web Audio alone, WebKit shows next and previous but drops them, and handles play and pause itself by stopping the context, so the page never hears of it. If an audio element plays too, WebKit prefers that and sends every button to the page. Of the two, the one that is playing gets the buttons, or the one that started last. So the element starts after the context, and plays on during a pause: iOS puts a page without sound to sleep after about 10 seconds. iOS then takes the page for playing, so the position is sent with a rate of almost 0. Tried on an iPhone with iOS 18.3.2:
  - Pausing the element loses the play button, with the context running, suspended or cut off.
  - Whenever any audio element seeks, also to start over, WebKit replaces the position with that element's own. So the silence is long, an MP3 made in the page to keep it small, and `onseeked` sends the position again. A second, short element made the time flicker.
  - Timers fire only every 1 to 2 seconds on a locked phone, and sending the position again and again flickers too.
  - iOS doesn't notice a pause in the page, and shows the wrong button until the next press. `playAfterAll` puts that right.

### Loading

`Loader` keeps three lists for the whole playlist, the most urgent first. They are made again when the playhead reaches another chunk or the playlist changes.

1. **Decoded**, about 3.9 MB per stereo chunk: the current chunk, the next 20 seconds and one chunk behind.
2. **Compressed**, about 0.2 MB each: those, then the first chunk of the next three songs, this one and the previous one, then the rest of this song.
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

Files are found by the hash in the manifest, whatever their address, and checked against it before storing where the browser allows that (https and localhost). The disk never holds up playing: without IndexedDB, or if it is slow, the player works without it. Chunks are fetched with `no-store`, so the browser doesn't keep a second copy.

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

Two clicks are unexplained. Chromium once had one of 0.055 that didn't come back in about 80 tries. WebKit once had one of 0.071 while seeking, in the middle of a block, when ffmpeg and a dev server were busy on the same computer. It didn't come back in two runs with nothing else going on. If one does, look at the place in the message: right between two blocks it can be the recorder, anywhere else it is the player.

## Decisions

| Decision | Reason |
|---|---|
| MP3 | iOS 18.3.2 couldn't decode Ogg, and WebKit cut samples off Ogg Vorbis. MP3 has the exact length everywhere, apart from Safari's fixed delay. |
| Separate files, not byte ranges | Simpler to serve and cache. |
| Waveform optional, in its own file | It was 748 of 749 KB of the manifest, and the player doesn't use it. |
| Size and hash for every chunk | For planning memory, and for finding chunks on disk. |
| IndexedDB, not the Cache API | The Cache API only works on https and localhost. |
| ffprobe, not an npm package | It normally comes with ffmpeg and agrees with it, and apps don't have to work out the format. |
| Songs are only gapless if the originals are | Trimming or smoothing by guesswork could change the music. |
| Sample rate set on both sides | The app makes the `AudioContext`, so the player can't choose. |
| Only `fetch` can be injected | Apps need it for headers. The rest is the same everywhere. |
| One `output` node | Apps build their own effects behind it with plain Web Audio. |
| Temporary errors never stop playing | Nobody should have to reload the page. Apps can watch how long it is `buffering`. |
| A silent sound as timer | A worker or `AudioWorklet` needs its own file or a `blob:` address, which a security policy can refuse. |

## Measured

A stereo song of about 8 minutes, on a Mac: prepared in 6.5 s, into 50 chunks of 9.9 MB together and a manifest of 6 KB. The player holds about 16 MB decoded, where the whole song would take about 190 MB. A jump takes 15 to 56 ms once downloaded, and 428 to 455 ms if not, with 400 ms of delay added to each request.

## Known limits

- A damaged upload can become a shorter song without an error. `reportedSeconds` can show it, but not for every format.
- `makeChunks` has no time limit unless the app passes a `signal`.
- A server that needs more than 10 seconds to start answering counts as stalled, every time.
- A file whose size differs from the manifest is tried forever.
- Playback stops at a missing chunk. The app has to `seek` past it.
- Removing the current song isn't gapless, and changing the next one in the last instant can click.
- Long playlists open slowly: about 25 seconds for 1000 songs at 100 ms per request.
- Opening a song downloads all of it and the next one, as far as there is room.
- Songs on the device aren't encrypted. They stay until they expire or the app calls `Player.clearDisk()`.
- Song files are cached for good, so a song that is prepared again needs a new address.
- The iPhone's silent switch mutes the player, unless the page sets `navigator.audioSession`.
- The tests don't cover Safari itself, phones, hidden tabs or bad connections. On Android it was tried by hand, without problems.

## Open work

- Try `MediaControls` on an iPhone and in a car, also after a long pause with the screen locked. Not confirmed there yet.
- Try it on an iPhone with a phone call.
- Open long playlists faster, without one request per manifest. Undecided.
- Offline use. Chunks are on disk, but manifests aren't.
