# Using the player

The browser side of wgp. Start with the [README](../README.md) for a first page that plays.

- [At a glance](#at-a-glance)
- [Playlists](#playlists)
- [Scrubbing and winding](#scrubbing-and-winding)
- [The AudioContext](#the-audiocontext)
- [States and errors](#states-and-errors)
- [Lock screen and car](#lock-screen-and-car)
- [Memory and disk](#memory-and-disk)
- [Your own fetch](#your-own-fetch)
- [Visualisations and effects](#visualisations-and-effects)

## At a glance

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

## Playlists

Give `Player.open` one manifest address or a list. The first song is the current one:

```ts
const player = await Player.open(context, ['/songs/123/manifest.json', '/songs/456/manifest.json']);
player.on('track', ({ from, to }) => {}); // another song is the current one

player.next();
player.previous();
player.select(0);

player.track;       // the place of the current song in the list
player.tracks;      // every song's manifest
```

The playlist can be changed at any time:

```ts
await player.add('/songs/789/manifest.json'); // at the end, one song or a list
player.move(2, 0);                            // from one place to another
player.remove(1);
await player.setPlaylist([/* manifests */]);  // replaces all of it, and stops

player.on('playlist', () => {}); // `tracks` changed, and maybe `track`
```

Only `setPlaylist` stops the sound. If you remove the current song, the next one starts, or the one before it if it was the last. If a manifest can't be loaded, `add` and `setPlaylist` reject and the playlist stays as it was.

To keep only what is still to come, remove each song once it has played. In the `track` event, `from` is the place of the song before in `tracks`, or -1 if it is no longer there:

```ts
player.on('track', ({ from }) => { if (from >= 0) player.remove(from); });
```

A single address is a playlist of one song. A playlist can also be empty, after `Player.open(context)` without songs, or when you remove the last one. `track` is then -1 and `manifest` is undefined, and `play` gives an error, because there is nothing to play.

`position`, `duration`, `manifest` and `seek` are about the current song. Songs follow each other without a gap, if the files you prepared them from do. For an album whose songs run into each other, use lossless files such as FLAC.

## Scrubbing and winding

Both move through the song with sound, and then go back to playing or standing still, whichever it was before:

```ts
bar.oninput = () => player.scrub(bar.value * player.duration); // a range from 0 to 1
bar.onchange = bar.onpointerup = bar.onpointercancel = () => player.endScrub();

forward.onpointerdown = event => { forward.setPointerCapture(event.pointerId); player.wind(4); };
forward.onlostpointercapture = () => player.wind(0);
```

- **Always end a scrub.** The player can't know when you let go, and stays in the state `scrubbing` until then. Calling `endScrub` too often does no harm. `change` alone isn't enough, because browsers leave it out if you let go exactly where you started.
- **A play button** should keep showing what it did while the state is `scrubbing` or `winding`, because that is what the player goes back to.
- **Other calls, such as `play`, `pause`, `seek` and `next`,** end the scrub too. The next `scrub` starts a new one.

## The AudioContext

You make the `AudioContext`, and it stays yours. You can share it between players and with the app's other sounds.

- Make it with the [sample rate of the songs](server.md#sample-rate).
- While it isn't running, the player is `suspended`: before the first click, after you suspend it, or during a phone call. Once it runs again, the player goes on with what it was doing.
- Only `play`, `wind` and `scrub` try to resume it, so nothing else undoes it when you suspend it.
- **Resume it at the start of the click**, not after loading something, because browsers may only allow it for a short time:

  ```ts
  button.onclick = async () => {
    void context.resume();
    const player = await Player.open(context, songs);
    player.play();
  };
  ```
- To stay paused after an interruption, for example to count down first, call `player.pause()` when the state becomes `suspended`.
- `player.close()` leaves it open. Call `context.close()` once nothing needs it any more. That closes its players too, for good: a closed context can't be opened again, so you need a new one and a new player.

### The iPhone's silent switch

An iPhone on silent mutes the player, as it does all Web Audio by default. The player can't tell: everything looks as if it plays. If sound is the point of your page, you can ask Safari to treat it like a music app, from about iOS 17:

```ts
if ('audioSession' in navigator) navigator.audioSession.type = 'playback';
```

This is for the whole page, so the player leaves it to you. It also pauses music from other apps. Some versions of iOS had bugs with it, so try it on a real phone.

## States and errors

| State | |
|---|---|
| `paused` | Standing still, also at the end of the last song. |
| `playing` | You can hear the song. |
| `buffering` | Plays as soon as the part it needs is there. |
| `winding` | Moving fast in either direction, until `wind(0)`. |
| `scrubbing` | Moving to wherever you drag, until `endScrub()`. |
| `failed` | The part it needs is missing on the server, or damaged. |
| `suspended` | The `AudioContext` isn't running, so there can be no sound. |

`suspended` means the `AudioContext` isn't running, so there can be no sound. You can still call everything, and the player does what you last asked once the context runs. A button that calls `play` is enough to fix it:

```ts
player.on('state', ({ to }) => { tapToPlay.hidden = to !== 'suspended'; });
tapToPlay.onclick = () => player.play();
if (player.state === 'suspended') tapToPlay.hidden = false; // no event for the state it starts in
```

If an `on` callback of yours throws, the player carries on, and the error shows up as an uncaught one.

If playback needs a part of the song that is missing on the server (404 or 410) or damaged, it stops there: the state becomes `failed` and `error` fires. If the playlist is empty, `play` only fires `error`. Show this to the listener. With no `error` callback, the player logs it with `console.error` instead. `play` tries again. Going somewhere else, with `seek`, `next` or by removing the song, plays on from there.

### In the background

Songs play on in a hidden tab, one after the other, even at volume 0. Browsers hold back timers there, so while it isn't standing still the player also plays a silent sound every second, straight to the context's `destination`, and does its work when that ends. This can't help when the browser stops the page or the `AudioContext`, as phones may do.

### A bad connection

The player deals with this by itself, so nobody has to reload the page. If the connection is slow, stalls or goes away, or the server has trouble, the state is `buffering` for as long as it takes. The player keeps trying, and then goes on from the same place.

- **Pace:** it tries again after about 1 second, then 2, 4, 8 and 16, and then every 30. If the server sends `Retry-After`, it waits that long, but at most 5 minutes. From another origin, the player only sees that header if the server lists it in `Access-Control-Expose-Headers`.
- **Right away:** when the browser is back online, the tab is shown again, or when you call `play` or `seek` while it is `buffering`.
- **No `error`:** that only fires when playback stops. The console gets one warning with the reason, once per interruption, which helps to find a mistake in your own `fetch` or an expired login. To tell the listener about the connection, wait until it has been `buffering` for a while:

  ```ts
  let timer;
  player.on('state', ({ to }) => {
    clearTimeout(timer);
    trouble.hidden = true;
    if (to === 'buffering') timer = setTimeout(() => { trouble.hidden = false; }, 5000);
  });
  ```

An expired login (401 or 403) is tried again in the same way, so a `fetch` of your own can send a new token the next time.

If a manifest can't be loaded there is no player yet, so `Player.open` rejects instead. Like `add` and `setPlaylist`, it first tries up to 4 times, which can take about 50 seconds for each manifest if the server never answers. It rejects at once if the server refuses. You can simply call it again. One function can handle both:

```ts
const showError = error => {}; // tell the listener

try {
  const player = await Player.open(context, '/songs/123/manifest.json');
  player.on('error', showError);
} catch (error) {
  showError(error);
}
```

## Lock screen and car

`MediaControls` shows the song on the lock screen, in a car and next to media keys, and lets their buttons control the player. It is a separate import, so it costs nothing if you don't use it:

```ts
import { MediaControls } from '@suldashi/wgp/controls';

const controls = new MediaControls(player, {
  metadata: track => ({ title: songs[track].title, artist: songs[track].artist }),
});

playButton.onclick = () => controls.play(); // instead of player.play()
```

- **Start with `controls.play()`** from a click or tap. Browsers only pass the buttons on while an `<audio>` element plays, so it also starts a silent one, which then follows the player by itself.
- **`metadata`** is called for every song that becomes the current one. It returns what [`MediaMetadata`](https://developer.mozilla.org/en-US/docs/Web/API/MediaMetadata/MediaMetadata) takes: `title`, `artist`, `album` and `artwork`. If you only know them later, call `controls.update()` then.
- **`actions`** changes what the buttons do, by their [Media Session names](https://developer.mozilla.org/en-US/docs/Web/API/MediaSession/setActionHandler). `play`, `pause`, `previoustrack`, `nexttrack` and `seekto` work without it. Null removes one:

  ```ts
  new MediaControls(player, {
    actions: {
      previoustrack: () => player.position > 3000 ? player.seek(0) : player.previous(),
      seekto: null,
    },
  });
  ```
- **`controls.close()`** takes everything back, and the player plays on. Call it before `player.close()`.
- **Make one for a page**, because the page has only one lock screen.
- **It makes the page a music app** on an iPhone, as [above](#the-iphones-silent-switch): it plays on silent, and pauses music from other apps.
- **On an iPhone the silence plays on during a pause**, for up to 30 minutes. Otherwise the phone would put the page to sleep after about 10 seconds, and its play button would do nothing until you unlock it. Two things follow from that:
  - After a pause in the page itself, the lock screen still shows the pause button. Pressing it plays.
  - A pause command while already paused plays too, because headphones with one button for both send that. To change it, give your own `pause` in `actions`.
- **With a Content Security Policy**, allow `media-src blob:`, which is where the silence comes from.

The system decides which buttons and details it shows.

## Memory and disk

```ts
await Player.open(context, songs, {
  memoryMB: 64,  // about how much memory to use for audio, at least room for two parts of 5 seconds, about 5
  diskMB: 256,   // how much to keep on the device, 0 for nothing
  diskDays: 14,  // how long to keep what isn't played
});

await Player.clearDisk(); // for example when someone logs out, after closing the player
```

These are the defaults. The player keeps songs on the device by itself, so they don't have to be downloaded again. It downloads the current song and the next one ahead of time.

Songs that weren't played for `diskDays` are removed the next time a player is opened, because a page can't do anything while it is closed. They can be played by anyone who uses the same browser and can get their manifest, so clear them when that matters.

## Your own fetch

The player uses the browser's by default. You can pass your own, for example to send a token:

```ts
await Player.open(context, songs, {
  fetch: (url, options) => {
    const headers = new Headers(options?.headers);
    // Only for your own server, see below.
    if (new URL(String(url), location.href).origin === location.origin) headers.set('Authorization', `Bearer ${token}`);
    return fetch(url, { ...options, headers });
  },
});
```

- **Check the address before you add a secret.** The MP3 is downloaded from next to the manifest. If your server redirects the manifest to another one, such as a CDN, or the manifest names an MP3 elsewhere, the player asks for it there, with whatever your `fetch` adds. If your songs are on another server than the page, compare with that server's origin instead.
- **Pass the `options` on**, with their headers, because the player uses them to cancel downloads and to ask for a part of an MP3.
- **It is called again for every retry**, so it can use a new token each time. If it throws, that counts as a bad connection: the player waits and tries again.

## Visualisations and effects

All sound goes through `player.output`, a `GainNode` that is connected to the speakers. Connect an analyser to draw a live waveform or spectrum:

```ts
const { output } = player;

const analyser = context.createAnalyser();
output.connect(analyser);

const spectrum = new Uint8Array(analyser.frequencyBinCount);
analyser.getByteFrequencyData(spectrum);         // the FFT, on every animation frame

const wave = new Float32Array(analyser.fftSize);
analyser.getFloatTimeDomainData(wave);           // the waveform
```

To change the sound, put your own nodes between the output and the speakers. You can then listen in before and after them:

```ts
const effect = context.createBiquadFilter(), before = context.createAnalyser(), after = context.createAnalyser();

output.disconnect();
output.connect(before);
output.connect(effect).connect(context.destination);
effect.connect(after);
```

`output.gain.value` is the volume. Analysers come after it, so they see the change too.
