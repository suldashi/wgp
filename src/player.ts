import { Loader, loadManifest } from './loader.ts';
import type { Manifest } from './manifest.ts';
import { playSnippet, Run } from './output.ts';

export type { Manifest };

/**
 * - paused: standing still, also at the end of the song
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
  /** Playback stopped because part of the song couldn't be loaded. Goes to console.error if nobody listens. */
  error: unknown;
};

/** START_DELAY gives the browser time to have the first sound ready. In seconds; the others are in milliseconds. */
const START_DELAY = .02, TICK = 50, SCRUB_EVERY = 50, WIND_EVERY = 100;

/** Plays one song from its chunks. Times are in milliseconds, and always mean what you are hearing. */
export class Player {
  readonly manifest: Manifest;
  readonly duration: number;
  private context: AudioContext;
  private loader: Loader;
  private listeners: { [K in keyof PlayerEvents]: Set<(event: PlayerEvents[K]) => void> } = { state: new Set(), error: new Set() };
  private current: State = 'paused';
  private closed = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The sample we're at, or where the current run or wind began. */
  private at = 0;
  /** What is playing: it began at `startedAt` on the audio clock, and is scheduled up to the sample `end`. */
  private run: { sound: Run; startedAt: number; end: number } | null = null;
  private winding: { rate: number; since: number; resume: boolean } | null = null;
  private snippetAt = -Infinity;
  /** Scrubbed to a place that hasn't been heard yet, because it's still loading or the last snippet was too recent. */
  private snippetDue = false;
  private snippetTimer: ReturnType<typeof setTimeout> | undefined;

  /** Loads the manifest. The chunks are expected next to it. */
  static async open(manifestUrl: string) {
    const { manifest, base } = await loadManifest(manifestUrl);
    return new Player(manifest, base);
  }

  private constructor(manifest: Manifest, base: string) {
    this.manifest = manifest;
    this.duration = manifest.totalSamples * 1000 / manifest.sampleRate;
    // At the song's own rate, chunks are never resampled one by one, which would be audible where they join.
    this.context = new AudioContext({ latencyHint: 'interactive', sampleRate: manifest.sampleRate });
    // For example a phone call.
    this.context.onstatechange = () => { if (this.context.state !== 'running') this.pause(); };
    this.loader = new Loader(this.context, manifest.chunks, base);
    this.loader.onload = chunk => this.loaded(chunk);
    this.loader.onerror = (chunk, error) => this.missing(chunk, error);
    this.loader.focus(0);
  }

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

  /** Moves through the song at `rate` times normal speed, backwards if negative, with sound. 0 goes back to what it was doing. */
  wind(rate: number) {
    if (this.closed) return;
    const resume = this.winding?.resume ?? (this.current === 'playing' || this.current === 'buffering');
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

  // --- Position, in samples

  private sample() {
    const { totalSamples, sampleRate } = this.manifest;
    if (this.run) {
      // Sound reaches the speakers a little after its time on the audio clock.
      const heard = this.context.currentTime - (this.context.outputLatency || this.context.baseLatency || 0);
      return Math.min(this.run.end, this.at + Math.max(0, heard - this.run.startedAt) * sampleRate);
    }
    if (this.winding) {
      const moved = (performance.now() - this.winding.since) / 1000 * this.winding.rate * sampleRate;
      return Math.min(totalSamples, Math.max(0, this.at + moved));
    }
    return this.at;
  }

  private chunkOf(sample: number) {
    return Math.min(this.manifest.chunks.length - 1, Math.floor(sample / this.manifest.chunkSamples));
  }

  /** The sample a chunk's file begins with, which is a little before the chunk itself. */
  private fileStart(chunk: number) {
    return Math.max(0, chunk * this.manifest.chunkSamples - this.manifest.overlapSamples);
  }

  private move(ms: number) {
    const { totalSamples, sampleRate } = this.manifest;
    this.at = Math.min(totalSamples, Math.max(0, Math.round(ms * sampleRate / 1000)));
    this.loader.focus(this.chunkOf(this.at));
  }

  // --- Sound

  /** Silences everything and stays where it is. The caller decides which state comes next. */
  private halt() {
    this.at = Math.round(this.sample());
    this.run?.sound.stop();
    this.run = this.winding = null;
    this.snippetDue = false;
    clearTimeout(this.snippetTimer);
  }

  /** Plays from where we are, or waits for the chunk that is needed. */
  private start() {
    if (this.at >= this.manifest.totalSamples) return this.go('paused');
    const chunk = this.chunkOf(this.at), rate = this.manifest.sampleRate;
    this.loader.need(chunk);
    if (!this.loader.get(chunk)) return this.go('buffering');
    // On a whole sample, so every chunk after it is too.
    const startedAt = Math.ceil((this.context.currentTime + START_DELAY) * rate) / rate;
    this.run = { sound: new Run(this.context, startedAt), startedAt, end: this.at };
    this.schedule();
    this.go('playing');
  }

  /** Lines up every chunk that is ready, each starting on the sample after the one before. */
  private schedule() {
    const run = this.run!, { totalSamples, chunkSamples, sampleRate } = this.manifest;
    while (run.end < totalSamples) {
      const chunk = this.chunkOf(run.end), buffer = this.loader.get(chunk), first = this.fileStart(chunk);
      if (!buffer) return;
      const end = Math.min(totalSamples, (chunk + 1) * chunkSamples);
      run.sound.add(buffer, this.timeOf(run.end), run.end - first, end - first);
      run.end = end;
    }
  }

  private timeOf(sample: number) { return this.run!.startedAt + (sample - this.at) / this.manifest.sampleRate; }

  private tick() {
    const { totalSamples } = this.manifest, sample = this.sample();
    this.loader.focus(this.chunkOf(sample));
    if (this.winding) {
      // At either end there is nothing more to hear.
      if (sample > 0 && sample < totalSamples && performance.now() - this.snippetAt >= WIND_EVERY - TICK / 2) this.playSnippet(sample);
    } else if (this.run) {
      if (sample >= totalSamples) this.pause();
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

  private loaded(chunk: number) {
    if (this.run) this.ranDry() ? this.stall() : this.schedule();
    else if (this.current === 'buffering' && chunk === this.chunkOf(this.at)) this.start();
    else if (this.snippetDue) this.snippet();
  }

  private missing(chunk: number, error: unknown) {
    // Any other chunk is tried again when it's needed.
    if (this.current !== 'buffering' || chunk !== this.chunkOf(this.at)) return;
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
    const chunk = this.chunkOf(sample), buffer = this.loader.get(chunk);
    if (!buffer) return false;
    const from = Math.round(sample) - this.fileStart(chunk);
    if (from < buffer.length) playSnippet(this.context, buffer, from);
    this.snippetAt = performance.now();
    return true;
  }
}
