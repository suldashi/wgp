import { clearDisk, Disk } from './disk.ts';
import { Loader, loadManifest, type Song } from './loader.ts';
import type { Manifest } from './manifest.ts';
import { playSnippet, Run } from './output.ts';

export type { Manifest };

/**
 * - paused: standing still, also at the end of the last song
 * - playing: you can hear the song
 * - buffering: will play as soon as the chunk it needs is there
 * - winding: moving fast in either direction, until `wind(0)`
 * - failed: the chunk it needs couldn't be loaded. `play` tries again.
 */
export type State = 'paused' | 'playing' | 'buffering' | 'winding' | 'failed';

/** Where each state can go. Anything else is a bug in the player. */
const NEXT: Record<State, State[]> = {
  paused: ['playing', 'buffering', 'winding'],
  playing: ['paused', 'buffering', 'winding'],
  buffering: ['paused', 'playing', 'winding', 'failed'],
  winding: ['paused', 'playing', 'buffering'],
  failed: ['paused', 'playing', 'buffering', 'winding'],
};

export type PlayerEvents = {
  state: { from: State; to: State };
  /** Another song, by its place in `tracks`. */
  track: { from: number; to: number };
  /** Playback stopped because part of the song couldn't be loaded. Goes to console.error if nobody listens. */
  error: unknown;
};

export type PlayerOptions = {
  /** About how much memory to use for audio, in millions of bytes. 64 by default. It always needs about 8. */
  memoryMB?: number;
  /** How much to keep on the device, so it doesn't have to be downloaded again. 256 by default. 0 turns it off, and clears it. */
  diskMB?: number;
  /** How long to keep what isn't used, in days. 14 by default. It is removed when a player is opened after that. */
  diskDays?: number;
};

/** START_DELAY gives the browser time to have the first sound ready. In seconds; the others are in milliseconds. */
const START_DELAY = .02, TICK = 50, SCRUB_EVERY = 50, WIND_EVERY = 100;

/** Plays songs from their chunks, one after the other. Times are in milliseconds within the current song, and always mean what you are hearing. */
export class Player {
  /** The playlist. */
  readonly tracks: readonly Manifest[];
  private index = 0;
  private context: AudioContext;
  private loader: Loader;
  private listeners: { [K in keyof PlayerEvents]: Set<(event: PlayerEvents[K]) => void> } = { state: new Set(), track: new Set(), error: new Set() };
  private current: State = 'paused';
  private closed = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The sample we're at, or where the current run or wind began. Below 0 if the run began in an earlier song. */
  private at = 0;
  /**
   * What is playing: it began at `startedAt` on the audio clock, and is scheduled up to the sample `end`.
   * That is counted from the start of the current song, and can be in a later one.
   */
  private run: { sound: Run; startedAt: number; end: number } | null = null;
  private winding: { rate: number; since: number; resume: boolean } | null = null;
  private snippetAt = -Infinity;
  /** Scrubbed to a place that hasn't been heard yet, because it's still loading or the last snippet was too recent. */
  private snippetDue = false;
  private snippetTimer: ReturnType<typeof setTimeout> | undefined;

  /** Loads the manifest of one song, or of each song in a playlist. The chunks are expected next to it. */
  static async open(manifestUrls: string | string[], { memoryMB = 64, diskMB = 256, diskDays = 14 }: PlayerOptions = {}) {
    const songs = await Promise.all([manifestUrls].flat().map(url => loadManifest(url)));
    if (!songs.length) throw new Error('There are no songs to play.');
    return new Player(songs, memoryMB * 1e6, await Disk.openSoon(diskMB * 1e6, diskDays));
  }

  /** Removes every song kept on this device, for example when someone logs out. Close the players first, or they may store more. */
  static clearDisk() { return clearDisk(); }

  private constructor(songs: Song[], memory: number, disk: Disk | null) {
    this.tracks = songs.map(song => song.manifest);
    const { sampleRate } = this.manifest;
    if (this.tracks.some(track => track.sampleRate !== sampleRate)) throw new Error('The songs don\'t all have the same sample rate.');
    // At the songs' own rate, chunks are never resampled one by one, which would be audible where they join.
    this.context = new AudioContext({ latencyHint: 'interactive', sampleRate });
    // For example a phone call.
    this.context.onstatechange = () => { if (this.context.state !== 'running') this.pause(); };
    this.loader = new Loader(this.context, songs, memory, disk);
    this.loader.onload = chunk => this.loaded(chunk);
    this.loader.onerror = (chunk, error) => this.missing(chunk, error);
    this.loader.focus(0);
  }

  /** The place of the current song in `tracks`. */
  get track() { return this.index; }
  get manifest() { return this.tracks[this.index]!; }
  get duration() { return this.manifest.totalSamples * 1000 / this.manifest.sampleRate; }
  get state() { return this.current; }
  get position() { return this.sample() * 1000 / this.manifest.sampleRate; }

  /** Returns a function that stops listening. */
  on<K extends keyof PlayerEvents>(event: K, listener: (event: PlayerEvents[K]) => void) {
    this.listeners[event].add(listener);
    return () => { this.listeners[event].delete(listener); };
  }

  /** Browsers only allow sound after a click or tap, so call this from one the first time. */
  play() {
    if (this.closed || this.current === 'playing' || this.current === 'buffering') return;
    this.unlock();
    if (this.winding) { this.winding.resume = true; return; }
    if (this.at >= this.manifest.totalSamples) this.at = 0;
    this.start();
  }

  pause() {
    this.halt();
    this.go('paused');
  }

  /** Keeps playing if it was playing. */
  seek(ms: number) {
    if (this.closed) return;
    const resume = this.current === 'playing' || this.current === 'buffering';
    this.halt();
    this.move(ms);
    if (resume) this.start();
    else this.go('paused');
  }

  /** Goes to the start of a song in the playlist. Keeps playing if it was playing. */
  select(track: number) {
    if (this.closed || !(track in this.tracks)) return;
    this.change(track, this.wantsToPlay());
  }

  /** Does nothing at the last song. */
  next() { this.select(this.index + 1); }

  /** Does nothing at the first song. */
  previous() { this.select(this.index - 1); }

  /** Moves through the song at `rate` times normal speed, backwards if negative, with sound. 0 goes back to what it was doing. */
  wind(rate: number) {
    if (this.closed) return;
    const resume = this.wantsToPlay();
    if (!rate) {
      if (!this.winding) return;
      this.halt();
      return resume ? this.start() : this.go('paused');
    }
    this.unlock();
    this.halt();
    this.winding = { rate, since: performance.now(), resume };
    this.go('winding');
    this.tick();
  }

  /** Pauses, moves there and plays a sliver of sound, so dragging lets you hear the song go by. */
  scrub(ms: number) {
    if (this.closed) return;
    this.unlock();
    this.halt();
    this.move(ms);
    this.go('paused');
    this.snippetDue = true;
    this.snippet();
  }

  close() {
    if (this.closed) return;
    this.pause();
    this.closed = true;
    this.context.onstatechange = null;
    this.loader.close();
    void this.context.close();
  }

  // --- State

  private go(to: State) {
    const from = this.current;
    if (from === to) return;
    if (!NEXT[from].includes(to)) throw new Error(`The player can't go from ${from} to ${to}.`);
    this.current = to;
    clearInterval(this.timer);
    if (to === 'playing' || to === 'winding') this.timer = setInterval(() => this.tick(), TICK);
    this.emit('state', { from, to });
  }

  private emit<K extends keyof PlayerEvents>(event: K, detail: PlayerEvents[K]) {
    for (const listener of [...this.listeners[event]]) listener(detail);
  }

  private unlock() {
    // Rejects only when the player is being closed.
    if (this.context.state !== 'running') this.context.resume().catch(() => {});
  }

  /** Is it playing, or will it be after buffering or winding? */
  private wantsToPlay() { return this.winding?.resume ?? (this.current === 'playing' || this.current === 'buffering'); }

  // --- Playlist

  private change(to: number, play: boolean) {
    this.halt();
    const from = this.index;
    this.index = to;
    this.move(0);
    if (play) this.start();
    else this.go('paused');
    if (to !== from) this.emit('track', { from, to });
  }

  /** Catches up with what you are hearing, if that is the next song by now. */
  private follow() {
    while (this.run && this.run.end > this.manifest.totalSamples && this.heard() >= this.manifest.totalSamples) {
      const from = this.index, { totalSamples } = this.manifest;
      // The same moments, counted from the start of the next song.
      this.at -= totalSamples;
      this.run.end -= totalSamples;
      this.index++;
      this.emit('track', { from, to: this.index });
    }
  }

  /** The song is over, and the next one wasn't ready in time to follow on from it. */
  private ended() {
    if (this.index + 1 < this.tracks.length) this.change(this.index + 1, true);
    else this.pause();
  }

  // --- Position, in samples

  private sample() {
    const { totalSamples, sampleRate } = this.manifest;
    if (this.run) return Math.max(0, Math.min(totalSamples, this.heard()));
    if (this.winding) {
      const moved = (performance.now() - this.winding.since) / 1000 * this.winding.rate * sampleRate;
      return Math.min(totalSamples, Math.max(0, this.at + moved));
    }
    return this.at;
  }

  /** What you are hearing of the run. Past the end of the song if that is in the next one. */
  private heard() {
    const { startedAt, end } = this.run!;
    // Sound reaches the speakers a little after its time on the audio clock.
    const time = this.context.currentTime - (this.context.outputLatency || this.context.baseLatency || 0);
    return Math.min(end, this.at + Math.max(0, time - startedAt) * this.manifest.sampleRate);
  }

  private chunkOf(sample: number, { chunks, chunkSamples } = this.manifest) {
    return Math.min(chunks.length - 1, Math.floor(sample / chunkSamples));
  }

  /** The number the loader knows a chunk by. */
  private numberOf(chunk: number, track = this.index) { return this.loader.first[track]! + chunk; }

  /** The sample a chunk's file begins with, which is a little before the chunk itself. For the first chunk that is below 0. */
  private fileStart(chunk: number, { chunkSamples, overlapSamples } = this.manifest) {
    return chunk * chunkSamples - overlapSamples;
  }

  private move(ms: number) {
    const { totalSamples, sampleRate } = this.manifest;
    this.at = Math.min(totalSamples, Math.max(0, Math.round(ms * sampleRate / 1000)));
    this.loader.focus(this.numberOf(this.chunkOf(this.at)));
  }

  // --- Sound

  /** Silences everything and stays where it is. The caller decides which state comes next. */
  private halt() {
    this.follow();
    this.at = Math.round(this.sample());
    this.run?.sound.stop();
    this.run = this.winding = null;
    this.snippetDue = false;
    clearTimeout(this.snippetTimer);
  }

  /** Plays from where we are, or waits for the chunk that is needed. */
  private start() {
    if (this.at >= this.manifest.totalSamples) return this.ended();
    const chunk = this.numberOf(this.chunkOf(this.at)), rate = this.manifest.sampleRate;
    this.loader.need(chunk);
    if (!this.loader.get(chunk)) return this.go('buffering');
    // On a whole sample, so every chunk after it is too.
    const startedAt = Math.ceil((this.context.currentTime + START_DELAY) * rate) / rate;
    this.run = { sound: new Run(this.context, startedAt), startedAt, end: this.at };
    this.schedule();
    this.go('playing');
  }

  /** Lines up every chunk that is ready, each starting on the sample after the one before, on into the next songs. */
  private schedule() {
    const run = this.run!;
    // Where each song starts, counted from the start of the current one.
    let start = 0;
    for (let track = this.index; track < this.tracks.length; track++) {
      const song = this.tracks[track]!, { totalSamples, chunkSamples } = song;
      while (run.end < start + totalSamples) {
        const from = run.end - start, chunk = this.chunkOf(from, song), buffer = this.loader.get(this.numberOf(chunk, track));
        // Too late happens at the end of a song, while its last bit is still on its way to the speakers.
        if (!buffer || this.timeOf(run.end) < this.context.currentTime) return;
        const first = this.fileStart(chunk, song), to = Math.min(totalSamples, (chunk + 1) * chunkSamples);
        run.sound.add(buffer, this.timeOf(run.end), from - first, to - first);
        run.end = start + to;
      }
      start += totalSamples;
    }
  }

  private timeOf(sample: number) { return this.run!.startedAt + (sample - this.at) / this.manifest.sampleRate; }

  private tick() {
    this.follow();
    const { totalSamples } = this.manifest, sample = this.sample();
    this.loader.focus(this.numberOf(this.chunkOf(sample)));
    if (this.winding) {
      // At either end there is nothing more to hear.
      if (sample > 0 && sample < totalSamples && performance.now() - this.snippetAt >= WIND_EVERY - TICK / 2) this.playSnippet(sample);
    } else if (this.run) {
      if (sample >= totalSamples) this.ended();
      else if (this.ranDry()) this.stall();
    }
  }

  /** Has everything that was scheduled been played, with more of the song to come? */
  private ranDry() {
    return this.run!.end < this.manifest.totalSamples && this.context.currentTime >= this.timeOf(this.run!.end);
  }

  private stall() {
    const { end } = this.run!;
    this.halt();
    this.at = end;
    this.start();
  }

  /** `chunk` is the loader's number, here and in `missing`. */
  private loaded(chunk: number) {
    if (this.run) this.ranDry() ? this.stall() : this.schedule();
    else if (this.current === 'buffering' && chunk === this.numberOf(this.chunkOf(this.at))) this.start();
    else if (this.snippetDue) this.snippet();
  }

  private missing(chunk: number, error: unknown) {
    // Any other chunk is tried again when it's needed.
    if (this.current !== 'buffering' || chunk !== this.numberOf(this.chunkOf(this.at))) return;
    this.go('failed');
    if (this.listeners.error.size) this.emit('error', error);
    else console.error('Part of the song could not be loaded:', error);
  }

  /** Plays the snippet that is due, now or as soon as it can. */
  private snippet() {
    clearTimeout(this.snippetTimer);
    const wait = SCRUB_EVERY - (performance.now() - this.snippetAt);
    if (wait > 0) this.snippetTimer = setTimeout(() => this.snippet(), wait);
    else if (this.playSnippet(this.at)) this.snippetDue = false;
  }

  private playSnippet(sample: number) {
    const chunk = this.chunkOf(sample), buffer = this.loader.get(this.numberOf(chunk));
    if (!buffer) return false;
    const from = Math.round(sample) - this.fileStart(chunk);
    if (from < buffer.length) playSnippet(this.context, buffer, from);
    this.snippetAt = performance.now();
    return true;
  }
}
