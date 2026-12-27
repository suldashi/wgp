import type { Manifest, Player } from './player.ts';

export type MediaControlsOptions = {
  /** Describes a song, by its place in `tracks`: `title`, `artist`, `album` and `artwork`, all optional. Called when it becomes the current one, and by `update`. */
  metadata?: (track: number, manifest: Manifest) => MediaMetadataInit;
  /**
   * What the buttons do, by their Media Session names, in place of the defaults for `play`, `pause`, `previoustrack`, `nexttrack` and `seekto`.
   * Null removes a button. Others, such as `seekforward`, can be added.
   */
  actions?: Partial<Record<MediaSessionAction, MediaSessionActionHandler | null>>;
};

/** How long the play button of a locked iPhone keeps working after a pause, in milliseconds. */
const REST = 30 * 60_000;

/** How long the element stops to put an iPhone right, in milliseconds. */
const PUT_RIGHT = 200;

/** Browsers refuse 0. An iPhone goes by this, and not by `playbackState`, because the silent element plays on. */
const STANDING_STILL = 1e-6;

/**
 * An MP3 file of 10 minutes without sound, of 0.6 MB. It is that long because every time it starts over,
 * an iPhone shows its time in place of the song's for a moment.
 */
function silentFile() {
  // Each frame is 576 samples at 16 kHz, mono, 8 kbit/s: 36 bytes, all zero after the header.
  const size = 36, frames = Math.round(600 * 16_000 / 576), file = new Uint8Array(size * frames);
  for (let n = 0; n < frames; n++) file.set([0xff, 0xf3, 0x18, 0xc0], n * size);
  return new Blob([file], { type: 'audio/mpeg' });
}

/** Only in Safari, and on an iPhone in every browser. */
const audioSession = () => (navigator as { audioSession?: { type: string } }).audioSession;

/**
 * Shows the song on the lock screen, in a car and on media keys, and lets their buttons control the player. Make one for a page.
 * Browsers only pass those buttons on while an audio element plays, so this plays a silent one next to the player.
 *
 * An iPhone gives the buttons to the element or to the `AudioContext`: to whichever is playing, and of two to the one that started last.
 * The context has no use for them. So the element always starts after it, and plays on while the player is paused.
 */
export class MediaControls {
  private player: Player;
  private options: MediaControlsOptions;
  private silence: HTMLAudioElement;
  private actions: MediaSessionAction[] = [];
  private stops: (() => void)[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  /** The element started before the context ran, so it has to start again. */
  private early = false;

  constructor(player: Player, options: MediaControlsOptions = {}) {
    this.player = player;
    this.options = options;
    this.silence = new Audio(URL.createObjectURL(silentFile()));
    this.silence.loop = true;
    this.silence.onseeked = () => this.showPosition(); // when it starts over
    const actions: MediaControlsOptions['actions'] = {
      play: () => this.play(),
      pause: () => { if (player.state === 'paused' && !this.silence.paused) this.playAfterAll(); else player.pause(); },
      previoustrack: () => player.previous(),
      nexttrack: () => player.next(),
      seekto: ({ seekTime }) => player.seek((seekTime ?? NaN) * 1000),
      ...options.actions,
    };
    for (const [action, act] of Object.entries(actions) as [MediaSessionAction, MediaSessionActionHandler | null][]) {
      if (act) this.handle(action, details => { act(details); this.showPosition(); });
    }
    const timer = setInterval(() => { if (player.state === 'playing') this.showPosition(); }, 1000); // a seek isn't always another state
    this.stops.push(() => clearInterval(timer), player.on('track', () => this.update()), player.on('state', () => this.follow()));
    this.update();
  }

  /** Plays, like `player.play`. Call this one from the first click or tap, because browsers only let the silent element start from one. */
  play() {
    if (this.closed) return;
    // Otherwise an iPhone on silent mutes the player, and may stop it when the screen is locked.
    const session = audioSession();
    if (session) session.type = 'playback';
    this.player.play();
    if (this.player.state === 'paused' || this.player.state === 'failed') return;
    // Not later, because the first time it has to be in the click.
    if (this.context.state !== 'running') this.early = true;
    this.start();
  }

  /**
   * For a pause button that is pressed while the player is paused, which happens as long as the element plays on: when the app paused
   * the player, an iPhone still shows pause, and a button for both, as on headphones, always means pause.
   */
  private playAfterAll() {
    this.play();
    // The phone now takes it for paused. Really stopping and starting puts that right.
    this.silence.pause();
    setTimeout(() => { if (this.player.state === 'playing' || this.player.state === 'buffering') this.start(); }, PUT_RIGHT);
  }

  /** Asks `metadata` about the current song again, for example once its title has been loaded. */
  update() {
    const { track, manifest } = this.player, { mediaSession } = navigator;
    if (this.closed || !mediaSession) return;
    mediaSession.metadata = manifest && this.options.metadata ? new MediaMetadata(this.options.metadata(track, manifest)) : null;
    this.showPosition();
  }

  /** Takes everything back. The player plays on. */
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.stops) stop();
    clearTimeout(this.timer);
    this.silence.pause();
    URL.revokeObjectURL(this.silence.src);
    if (!navigator.mediaSession) return;
    for (const action of this.actions) navigator.mediaSession.setActionHandler(action, null);
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
    navigator.mediaSession.setPositionState?.();
  }

  private handle(action: MediaSessionAction, act: MediaSessionActionHandler) {
    if (!navigator.mediaSession) return;
    try {
      navigator.mediaSession.setActionHandler(action, act);
      this.actions.push(action);
    } catch {} // Browsers refuse the ones they don't know.
  }

  private start() {
    if (this.silence.paused && !this.closed) this.silence.play().catch(() => {}); // Not from a click, so there are no buttons yet.
  }

  private get context() { return this.player.output.context as AudioContext; }

  private follow() {
    const { state } = this.player;
    clearTimeout(this.timer);
    if (state === 'suspended') this.silence.pause();
    else if (state === 'paused' || state === 'failed') this.rest();
    else {
      if (this.early) this.silence.pause();
      this.early = false;
      this.start();
    }
    this.showPosition();
  }

  /**
   * Nothing to hear for now. An iPhone puts the page to sleep about 10 seconds after the last sound, and then the play button does nothing
   * until it is unlocked. So there the element plays on, but not for ever, because that keeps the phone awake.
   */
  private rest() {
    if (!audioSession()) return this.silence.pause();
    this.timer = setTimeout(() => this.silence.pause(), REST);
  }

  private showPosition() {
    const { state, position, duration } = this.player, { mediaSession } = navigator;
    if (this.closed || !mediaSession) return;
    // Winding and scrubbing go back to what it was before, so leave the button as it is.
    if (state !== 'winding' && state !== 'scrubbing') mediaSession.playbackState = state === 'playing' || state === 'buffering' ? 'playing' : 'paused';
    if (duration) mediaSession.setPositionState?.({ duration: duration / 1000, position: Math.min(position, duration) / 1000, playbackRate: state === 'playing' ? 1 : STANDING_STILL });
    else mediaSession.setPositionState?.();
  }
}
