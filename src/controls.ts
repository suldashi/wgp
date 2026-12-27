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

/** In milliseconds. Long enough for the last bit of sound to fade out. */
const SUSPEND_AFTER = 300;

/** A WAV file of 10 seconds without sound. Browsers show no controls for a very short one. */
function silentFile() {
  const rate = 8000, size = rate * 10, file = new DataView(new ArrayBuffer(44 + size));
  const text = (at: number, letters: string) => { for (let n = 0; n < letters.length; n++) file.setUint8(at + n, letters.charCodeAt(n)); };
  text(0, 'RIFF'); file.setUint32(4, 36 + size, true); text(8, 'WAVEfmt '); file.setUint32(16, 16, true);
  file.setUint16(20, 1, true); file.setUint16(22, 1, true); file.setUint32(24, rate, true); file.setUint32(28, rate, true);
  file.setUint16(32, 1, true); file.setUint16(34, 8, true); text(36, 'data'); file.setUint32(40, size, true);
  new Uint8Array(file.buffer, 44).fill(128); // the middle, so no sound
  return new Blob([file], { type: 'audio/wav' });
}

/** Only in Safari, and on an iPhone in every browser. */
const audioSession = () => (navigator as { audioSession?: { type: string } }).audioSession;

/**
 * Shows the song on the lock screen, in a car and on media keys, and lets their buttons control the player. Make one for a page.
 * Browsers only pass those buttons on while an audio element plays, so this plays a silent one next to the player.
 *
 * An iPhone gives the buttons to the element or to the `AudioContext`: to whichever is playing, and of two to the one that started last.
 * The context has no use for them. So the element always starts after it, and when the player pauses, the context is suspended first.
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
  private suspending = false;

  constructor(player: Player, options: MediaControlsOptions = {}) {
    this.player = player;
    this.options = options;
    this.silence = new Audio(URL.createObjectURL(silentFile()));
    this.silence.loop = true;
    const actions: MediaControlsOptions['actions'] = {
      play: () => this.play(),
      pause: () => player.pause(),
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
    if (this.silence.paused) this.silence.play().catch(() => {}); // Not from a click, so there are no buttons yet.
  }

  private get context() { return this.player.output.context as AudioContext; }

  private follow() {
    const { state } = this.player;
    if (state === 'suspended') this.silence.pause();
    else if (state === 'paused' || state === 'failed') this.rest();
    else {
      if (this.early) this.silence.pause();
      this.early = false;
      this.start();
    }
    this.showPosition();
  }

  /** Nothing to hear for now. Only an iPhone, and Safari, need the context to stop too. */
  private rest() {
    if (!audioSession()) return this.silence.pause();
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      const resting = () => this.player.state === 'paused' || this.player.state === 'failed';
      if (this.closed || this.suspending || !resting()) return;
      this.suspending = true;
      // The player notices, which pauses the element. If it was asked to play meanwhile, it goes on.
      let play = false;
      const stop = this.player.on('state', ({ to }) => { play ||= to === 'playing' || to === 'buffering'; });
      await this.context.suspend().catch(() => {});
      stop();
      this.suspending = false;
      if (play) this.play();
      else if (resting()) this.silence.pause();
    }, SUSPEND_AFTER);
  }

  private showPosition() {
    const { state, position, duration } = this.player, { mediaSession } = navigator;
    if (this.closed || !mediaSession) return;
    // Winding and scrubbing go back to what it was before, so leave the button as it is.
    if (state !== 'winding' && state !== 'scrubbing') mediaSession.playbackState = state === 'playing' || state === 'buffering' ? 'playing' : 'paused';
    if (duration) mediaSession.setPositionState?.({ duration: duration / 1000, position: Math.min(position, duration) / 1000 });
    else mediaSession.setPositionState?.();
  }
}
