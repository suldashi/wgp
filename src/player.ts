import { Beat } from './beat.ts';
import { Clock } from './clock.ts';
import { clearDisk, Disk } from './disk.ts';
import { Loader, loadSongs, type Piece, type Song } from './loader.ts';
import type { Manifest } from './manifest.ts';
import type { Fetch } from './net.ts';
import { LEAD, playSnippet, Run } from './output.ts';
import { type Sound, Stretch } from './stretch.ts';

export type { Manifest };

/**
 * - paused: standing still, also at the end of the last song
 * - playing: you can hear the song
 * - buffering: will play as soon as the chunk it needs is there. Without a connection it keeps trying, for as long as it takes.
 * - winding: moving fast in either direction, until `wind(0)`
 * - scrubbing: moving to wherever you drag, with a sliver of sound at each place, until `endScrub`
 * - failed: the chunk it needs is missing on the server, or damaged. `play` tries again, and going somewhere else plays on from there.
 * - suspended: the `AudioContext` isn't running, so there can be no sound. Once it runs, the player goes on with what it was doing,
 *   or with what it was asked to do since.
 */
export type State = 'paused' | 'playing' | 'buffering' | 'winding' | 'scrubbing' | 'failed' | 'suspended';

/** Where each state can go. Anything else is a bug in the player. */
const NEXT: Record<State, State[]> = {
  paused: ['playing', 'buffering', 'winding', 'scrubbing', 'suspended'],
  playing: ['paused', 'buffering', 'winding', 'scrubbing', 'suspended'],
  buffering: ['paused', 'playing', 'winding', 'scrubbing', 'failed', 'suspended'],
  winding: ['paused', 'playing', 'buffering', 'scrubbing', 'suspended'],
  scrubbing: ['paused', 'playing', 'buffering', 'winding', 'suspended'],
  failed: ['paused', 'playing', 'buffering', 'winding', 'scrubbing', 'suspended'],
  suspended: ['paused', 'playing', 'buffering', 'winding', 'scrubbing'],
};

/** What to do once the context runs. A `rate` of 0 means it won't be winding. */
const NOTHING = { play: false, rate: 0, scrubbing: false };

export type PlayerEvents = {
  state: { from: State; to: State };
  /**
   * Another song is the current one. `from` is the place in `tracks` of the one before, `to` of this one. Not for a song that only moved.
   * -1 means none: there was no song before, it is no longer in the playlist, or the playlist is empty.
   */
  track: { from: number; to: number };
  /** `tracks` changed, and maybe the place of the current song in it. */
  playlist: void;
  /** Playback stopped because part of the song is missing or damaged, or there is nothing to play. Goes to console.error if nobody listens. */
  error: unknown;
};

export type PlayerOptions = {
  /** About how much memory to use for audio, in millions of bytes. 64 by default. It always needs room for two chunks of 5 seconds, about 5. */
  memoryMB?: number;
  /** How much to keep on the device, so it doesn't have to be downloaded again. 256 by default. 0 turns it off, and clears it. */
  diskMB?: number;
  /** How long to keep what isn't used, in days. 14 by default. It is removed when a player is opened after that. */
  diskDays?: number;
  /** Gets manifests and chunks, for example with extra headers. Pass its options on, because the player uses them to cancel downloads. The browser's own by default. */
  fetch?: Fetch;
};

/** In milliseconds. */
const TICK = 50, SCRUB_EVERY = 50, WIND_EVERY = 100;
const SLOWEST = .25, FASTEST = 4;
/**
 * At another speed than 1, sound is made in blocks of this many steps, about half a second. This many blocks at a time, and only this far
 * ahead, in seconds. Both have to be over a second, which is how often there is a chance to make more in a hidden tab.
 */
const STEPS = 25, BLOCKS = 3, MADE_AHEAD = 4;

/** A stretch of the playlist within one chunk, in samples from the start of the current song. */
type Part = { piece: Piece; chunk: number; manifest: Manifest; /** Where its song starts. */ start: number; from: number; to: number };

/** Plays songs from their chunks, one after the other. Times are in milliseconds within the current song, and always mean what you are hearing. */
export class Player {
  /**
   * All sound goes through this node, and from there to the speakers. Connect an `AnalyserNode` to it to draw the sound,
   * or disconnect it and put your own nodes in between. Its `context` is the player's.
   */
  readonly output: GainNode;
  /** The playlist. */
  private songs: Song[];
  /** All songs have the same. */
  private sampleRate: number;
  /** Changes to the playlist happen in the order they were asked for, however long their manifests take. */
  private changes: Promise<unknown> = Promise.resolve();
  private index = 0;
  /** Belongs to the app, so we never close it. */
  private context: AudioContext;
  private clock: Clock;
  /** Does what `timer` does, but less often, for when the tab is hidden and the timer is held back. */
  private beat: Beat;
  private fetch: Fetch;
  private loader: Loader;
  private listeners: { [K in keyof PlayerEvents]: Set<(event: PlayerEvents[K]) => void> } = { state: new Set(), track: new Set(), playlist: new Set(), error: new Set() };
  private current: State = 'paused';
  /** What to go on with after `suspended`. */
  private later = { ...NOTHING };
  private closed = false;
  /** Said why it is waiting, which is enough until it plays again. */
  private warned = false;
  /** Cancels the manifests that are still loading. */
  private closing = new AbortController();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The sample we're at, or where the current run or wind began. Below 0 if the run began in an earlier song. */
  private at = 0;
  /**
   * What is playing: it began at `startedAt` on the audio clock, and is scheduled up to the sample `end`.
   * That is counted from the start of the current song, and can be in a later one. It has a `stretch` if the speed isn't 1.
   */
  private run: { sound: Run; startedAt: number; end: number; stretch: Stretch | null } | null = null;
  private pace = 1;
  private winding: { rate: number; since: number; resume: boolean } | null = null;
  private scrubbing: { resume: boolean } | null = null;
  /** The last one, which may still sound. */
  private lastSnippet: Run | undefined;
  private snippetAt = -Infinity;
  /** Scrubbed to a place that hasn't been heard yet, because it's still loading, the last snippet was too recent or the context isn't running. */
  private snippetDue = false;
  private snippetTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Loads the manifest of one song, or of each song in a playlist, which can be empty. The MP3 is expected next to it.
   *
   * The context must have the sample rate the songs were prepared with, so always make it with one: `new AudioContext({ sampleRate: 48000 })`,
   * unless you gave `prepareSong` another.
   * It stays yours: `play` resumes it if needed, but only you close it, which closes the player too.
   */
  static async open(context: AudioContext, manifestUrls: string | string[] = [], { memoryMB = 64, diskMB = 256, diskDays = 14, fetch = globalThis.fetch }: PlayerOptions = {}) {
    const songs = await loadSongs([manifestUrls].flat(), fetch);
    const disk = await Disk.openSoon(diskMB * 1e6, diskDays);
    try {
      return new Player(context, songs, memoryMB * 1e6, disk, fetch);
    } catch (error) {
      disk?.close();
      throw error;
    }
  }

  /** Removes every song kept on this device, for example when someone logs out. Close the players first, or they may store more. */
  static clearDisk() { return clearDisk(); }

  private constructor(context: AudioContext, songs: Song[], memory: number, disk: Disk | null, fetch: Fetch) {
    if (context.state === 'closed') throw new Error('The AudioContext is closed.');
    this.context = context;
    this.clock = new Clock(context);
    this.beat = new Beat(context, () => this.tick());
    this.songs = songs;
    this.fetch = fetch;
    // Chunks are laid out for one rate. At any other they wouldn't start on whole samples, which would be audible where they join.
    this.sampleRate = context.sampleRate;
    this.check(songs);
    this.output = this.context.createGain();
    this.output.connect(this.context.destination);
    if (context.state !== 'running') this.current = 'suspended';
    this.context.addEventListener('statechange', this.contextChanged);
    this.loader = new Loader(this.context, memory, disk, fetch);
    this.loader.onload = piece => this.loaded(piece);
    this.loader.onerror = (piece, error) => this.missing(piece, error);
    this.loader.onretry = (piece, error) => this.waiting(piece, error);
    this.loader.update(songs);
    if (songs.length) this.loader.focus(this.piece());
  }

  /** The place of the current song in `tracks`. -1 if the playlist is empty. */
  get track() { return this.songs.length ? this.index : -1; }
  /** The manifests of the songs in the playlist. */
  get tracks(): readonly Manifest[] { return this.songs.map(song => song.manifest); }
  /** Of the current song. Undefined if the playlist is empty. */
  get manifest(): Manifest | undefined { return this.songs[this.index]?.manifest; }
  get duration() { return (this.manifest?.totalSamples ?? 0) * 1000 / this.sampleRate; }
  get state() { return this.current; }
  get position() { return this.sample() * 1000 / this.sampleRate; }

  /**
   * How fast songs play, from 0.25 to 4, at the same pitch. 1 by default, and it stays the same for every song. Anything outside that
   * becomes the nearest. `position` and `duration` are still times in the song. Doesn't change `wind` and `scrub`.
   */
  get speed() { return this.pace; }
  set speed(speed: number) {
    const pace = Math.min(FASTEST, Math.max(SLOWEST, speed));
    if (isNaN(pace) || pace === this.pace) return;
    this.contextChanged();
    this.follow(); // First, because a `track` listener can pause, or change the playlist.
    const going = this.run || this.current === 'buffering';
    if (going) this.halt(); // While the position still goes by the old one.
    this.pace = pace;
    if (going) this.start();
  }

  /** Returns a function that stops listening. */
  on<K extends keyof PlayerEvents>(event: K, listener: (event: PlayerEvents[K]) => void) {
    this.listeners[event].add(listener);
    return () => { this.listeners[event].delete(listener); };
  }

  /** Browsers only allow sound after a click or tap, so call this from one the first time. While buffering, it tries again right away. At the end of a song it goes on with the next, or starts the last one over. Ends scrubbing, but not winding. */
  play() {
    this.contextChanged();
    if (this.closed || this.current === 'playing') return;
    if (this.current === 'buffering') return this.loader.need(this.lacking() ?? this.piece());
    if (!this.songs.length) return this.report(new Error('There is nothing to play.'));
    if (this.winding) { this.winding.resume = true; return; }
    if (this.at >= this.song.totalSamples && this.index === this.songs.length - 1) this.at = 0;
    if (this.current === 'suspended') {
      this.later.play = true;
      this.later.scrubbing = false;
      return this.unlock();
    }
    this.start();
  }

  pause() {
    this.halt();
    this.stand();
  }

  /** Keeps playing if it was playing, also before winding or scrubbing, which this ends. */
  seek(ms: number) {
    if (!this.canMove() || isNaN(ms)) return;
    const resume = this.wantsToPlay();
    this.halt();
    this.goTo(ms);
    if (resume) this.start();
    else this.stand();
  }

  /** Goes to the start of a song in the playlist. Keeps playing if it was playing. */
  select(track: number) {
    this.contextChanged();
    this.follow();
    if (this.closed || !(track in this.songs)) return;
    this.change(track, this.wantsToPlay());
  }

  /** Does nothing at the last song. */
  next() { this.follow(); this.select(this.index + 1); }

  /** Does nothing at the first song. */
  previous() { this.follow(); this.select(this.index - 1); }

  /** Replaces the whole playlist, and stops. If a manifest can't be loaded, it rejects and nothing changes. */
  setPlaylist(manifestUrls: string | string[]) {
    return this.whenLoaded(manifestUrls, songs => {
      const from = this.track;
      this.halt();
      this.index = 0;
      this.edit(songs);
      this.goTo(0);
      this.stand();
      this.emit('playlist', undefined);
      if (from !== this.track || songs.length) this.emit('track', { from: -1, to: this.track });
    });
  }

  /** Adds one or more songs at the end of the playlist. If a manifest can't be loaded, it rejects and nothing changes. */
  add(manifestUrls: string | string[]) {
    return this.whenLoaded(manifestUrls, songs => {
      if (!songs.length) return;
      const from = this.track;
      this.edit([...this.songs, ...songs]);
      if (from < 0) this.goTo(0);
      this.emit('playlist', undefined);
      if (from < 0) this.emit('track', { from, to: 0 });
    });
  }

  /** If it's the current song, goes on with the next one, or with the one before if it was the last. Stops if no song is left. */
  remove(track: number) {
    this.contextChanged();
    this.follow();
    if (this.closed || !(track in this.songs)) return;
    const songs = this.songs.filter((_, n) => n !== track), from = this.index;
    if (track !== from) {
      this.edit(songs);
      return this.emit('playlist', undefined);
    }
    const play = this.wantsToPlay();
    this.halt();
    this.index = Math.max(0, Math.min(from, songs.length - 1));
    this.edit(songs);
    this.goTo(0);
    if (play && songs.length) this.start();
    else this.stand();
    this.emit('playlist', undefined);
    this.emit('track', { from: -1, to: this.track }); // Its old place is another song's now.
  }

  /** Moves a song to another place in the playlist. The current song stays the current one. */
  move(from: number, to: number) {
    this.follow();
    if (this.closed || from === to || !(from in this.songs) || !(to in this.songs)) return;
    const songs = [...this.songs];
    songs.splice(to, 0, ...songs.splice(from, 1));
    this.edit(songs);
    this.emit('playlist', undefined);
  }

  /** Moves through the song at `rate` times normal speed, backwards if negative, with sound. 0 goes back to what it was doing. */
  wind(rate: number) {
    if (!this.canMove() || !isFinite(rate)) return;
    if (this.current === 'suspended') {
      this.later.rate = rate;
      if (rate) {
        this.later.scrubbing = false;
        this.unlock();
      }
      return;
    }
    const resume = this.wantsToPlay();
    if (!rate) {
      if (!this.winding) return;
      this.halt();
      return resume ? this.start() : this.stand();
    }
    this.halt();
    this.startWinding(rate, resume);
  }

  /** Moves there, plays a sliver of sound and stays, so dragging lets you hear the song go by. Call `endScrub` when you let go. */
  scrub(ms: number) {
    if (!this.canMove() || isNaN(ms)) return;
    const resume = this.wantsToPlay();
    this.halt();
    this.goTo(ms);
    if (this.current === 'suspended') this.later = { ...NOTHING, play: resume, scrubbing: true };
    else {
      this.scrubbing = { resume };
      this.go('scrubbing');
    }
    this.snippetDue = true;
    this.unlock();
    this.snippet();
  }

  /** Goes back to what it was doing before `scrub`, from where you let go. Does nothing if it isn't scrubbing. */
  endScrub() {
    this.contextChanged();
    if (this.current === 'suspended') { this.later.scrubbing = false; return; }
    if (!this.scrubbing) return;
    const { resume } = this.scrubbing;
    this.scrubbing = null;
    // The last snippet can still be on its way, so if it stays here you hear where you stopped.
    if (resume) this.start();
    else this.stand();
  }

  /** Leaves the context open. */
  close() {
    if (this.closed) return;
    this.pause();
    this.go('paused'); // Also if it was suspended, because nothing will follow.
    this.closed = true;
    this.context.removeEventListener('statechange', this.contextChanged);
    this.closing.abort();
    this.loader.close();
  }

  // --- State

  private go(to: State) {
    const from = this.current;
    if (from === to) return;
    if (!NEXT[from].includes(to)) throw new Error(`The player can't go from ${from} to ${to}.`);
    this.current = to;
    clearInterval(this.timer);
    if (to === 'playing' || to === 'winding') this.timer = setInterval(() => this.tick(), TICK);
    if (to === 'playing' || to === 'winding' || to === 'buffering') this.beat.start();
    else this.beat.stop();
    this.emit('state', { from, to });
  }

  private emit<K extends keyof PlayerEvents>(event: K, detail: PlayerEvents[K]) {
    for (const listener of [...this.listeners[event]]) {
      // A mistake in the app shouldn't stop us halfway. It is thrown a moment later instead, so it still shows up as an error.
      try { listener(detail); } catch (error) { queueMicrotask(() => { throw error; }); }
    }
  }

  private report(error: unknown) {
    if (this.listeners.error.size) this.emit('error', error);
    else console.error('The player can\'t play:', error);
  }

  /** Follows the context, which can be stopped by the app, a phone call or the browser. Its event can be late, so some calls look first. */
  private contextChanged = () => {
    if (this.closed) return;
    const { state } = this.context;
    if (state === 'closed') this.close();
    else if (state === 'running') this.recover();
    else if (this.current !== 'suspended') {
      const later = { play: this.wantsToPlay(), rate: this.winding?.rate ?? 0, scrubbing: !!this.scrubbing };
      this.halt();
      this.later = later;
      this.go('suspended');
    }
  };

  private recover() {
    if (this.current !== 'suspended') return;
    const { play, rate, scrubbing } = this.later;
    this.later = { ...NOTHING };
    if (!this.songs.length) this.go('paused');
    else if (rate) this.startWinding(rate, play);
    else if (scrubbing) {
      this.scrubbing = { resume: play };
      this.go('scrubbing');
      this.snippet();
    }
    else if (play) this.start();
    else {
      this.go('paused');
      this.snippet();
    }
  }

  /** Stands still. While suspended, that is for later. */
  private stand() {
    if (this.current === 'suspended') this.later = { ...NOTHING };
    else this.go('paused');
  }

  private unlock() {
    // Rejects only when the context is being closed.
    if (this.context.state !== 'running') this.context.resume().catch(() => {});
  }

  /** Is there a song to move in? A `track` listener can change the playlist, so it hears about the song before we look. */
  private canMove() {
    this.contextChanged();
    this.follow();
    return !this.closed && this.songs.length > 0;
  }

  /** Is it playing, or will it be after buffering, winding, scrubbing or being suspended? Or would it be, if a chunk hadn't failed? */
  private wantsToPlay() {
    return this.current === 'suspended' ? this.later.play : (this.winding ?? this.scrubbing)?.resume ?? ['playing', 'buffering', 'failed'].includes(this.current);
  }

  // --- Playlist

  private change(to: number, play: boolean) {
    this.halt();
    const from = this.index;
    this.index = to;
    this.goTo(0);
    if (play) this.start();
    else this.stand();
    if (to !== from) this.emit('track', { from, to });
  }

  private check(songs: Song[]) {
    const other = songs.find(song => song.manifest.sampleRate !== this.sampleRate)?.manifest.sampleRate;
    if (other) throw new Error(`The song's sample rate is ${other}, but the AudioContext's is ${this.sampleRate}. Make it with new AudioContext({ sampleRate: ${other} }).`);
  }

  private whenLoaded(manifestUrls: string | string[], change: (songs: Song[]) => void) {
    const loading = loadSongs([manifestUrls].flat(), this.fetch, this.closing.signal);
    loading.catch(() => {}); // Reported below, which may be a little later.
    const done = this.changes.then(() => loading).then(songs => {
      if (this.closed) return;
      this.check(songs);
      this.follow();
      change(songs);
    }).catch(error => { if (!this.closed) throw error; });
    this.changes = done.catch(() => {});
    return done;
  }

  /** Takes a new playlist. If the current song is in it, that plays on, and what was lined up after it is put right. */
  private edit(songs: Song[]) {
    const old = this.songs, before = this.index, now = songs.indexOf(old[before]!);
    this.songs = songs;
    this.loader.update(songs);
    if (now < 0) return;
    this.index = now;
    if (this.run) {
      // Songs that still follow in the same order can stay. A stretch has looked a little further than it has come.
      const reached = this.run.end + (this.run.stretch ? Stretch.reach(this.sampleRate) : 0);
      let end = this.song.totalSamples, n = 1;
      for (; end < reached && songs[now + n] && songs[now + n] === old[before + n]; n++) end += songs[now + n]!.manifest.totalSamples;
      if (this.run.stretch) {
        // The end of one song is already mixed with the start of the next, so that can't be taken back by itself.
        if (end < reached && songs[now + n] !== old[before + n]) { this.halt(); return this.start(); }
      } else if (end < this.run.end) {
        this.run.sound.cut(this.timeOf(end));
        this.run.end = end;
      }
    }
    this.loader.focus(this.piece(this.chunkOf(this.sample())));
    if (this.run) this.schedule();
    else if (this.current === 'buffering') this.start(); // It may have been waiting for a song that is no longer next.
  }

  /** Catches up with what you are hearing, if that is the next song by now. */
  private follow() {
    while (this.run && this.run.end > this.song.totalSamples && this.heard() >= this.song.totalSamples) {
      const from = this.index, { totalSamples } = this.song;
      // The same moments, counted from the start of the next song.
      this.at -= totalSamples;
      this.run.end -= totalSamples;
      this.index++;
      this.emit('track', { from, to: this.index });
    }
  }

  /** The song is over, and the next one wasn't ready in time to follow on from it. */
  private ended() {
    if (this.index + 1 < this.songs.length) this.change(this.index + 1, true);
    else this.pause();
  }

  // --- Position, in samples

  /** The current song. Only for when there is one. */
  private get song() { return this.songs[this.index]!.manifest; }

  private sample() {
    if (!this.songs.length) return 0;
    const { totalSamples, sampleRate } = this.song;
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
    return Math.min(end, this.at + Math.max(0, this.clock.now() - startedAt) * this.song.sampleRate * this.pace);
  }

  private chunkOf(sample: number, { chunks, chunkSamples } = this.song) {
    return Math.min(chunks.length - 1, Math.floor(sample / chunkSamples));
  }

  private piece(chunk = this.chunkOf(this.at), track = this.index) { return this.songs[track]!.pieces[chunk]!; }

  /** Every chunk between two places, on into the next songs. */
  private *parts(from: number, to = Infinity): Generator<Part> {
    let start = 0;
    for (let track = this.index; track < this.songs.length && from < to; track++) {
      const { manifest } = this.songs[track]!, end = start + manifest.totalSamples;
      while (from < end && from < to) {
        const chunk = this.chunkOf(from - start, manifest), until = Math.min(to, end, start + (chunk + 1) * manifest.chunkSamples);
        yield { piece: this.piece(chunk, track), chunk, manifest, start, from, to: until };
        from = until;
      }
      start = end;
    }
  }

  /** The chunks it takes to start from here. At another speed than 1, the next one too if it is very close. */
  private needed() { return [...this.parts(this.at, this.at + (this.pace === 1 ? 1 : Stretch.reach(this.sampleRate)))].map(({ piece }) => piece); }

  /** The first of those that isn't ready. */
  private lacking() { return this.needed().find(piece => !this.loader.get(piece)); }

  /** The sample of the song that a decoded chunk begins with, which is a little before the chunk itself. For the first chunk that is below 0. */
  private bufferStart(chunk: number, { chunks, sampleRate, fileRate } = this.song) {
    const { time, skip } = chunks[chunk]!;
    return time * sampleRate - skip + Math.round(this.loader.skipped! * sampleRate / fileRate);
  }

  private goTo(ms: number) {
    if (!this.songs.length) { this.at = 0; return; }
    const { totalSamples, sampleRate } = this.song;
    this.at = Math.min(totalSamples, Math.max(0, Math.round(ms * sampleRate / 1000)));
    this.loader.focus(this.piece());
  }

  // --- Sound

  /** Silences everything and stays where it is. The caller decides which state comes next. */
  private halt() {
    this.follow();
    this.at = Math.round(this.sample());
    this.run?.sound.stop();
    this.run = this.winding = this.scrubbing = null;
    this.snippetDue = false;
    clearTimeout(this.snippetTimer);
  }

  /** Plays from where we are, or waits for the chunk that is needed. */
  private start() {
    if (this.current === 'suspended' && this.context.state !== 'running') { this.later = { ...NOTHING, play: true }; return; }
    if (this.at >= this.song.totalSamples) return this.ended();
    this.snippetDue = false;
    const lacking = this.lacking(), rate = this.song.sampleRate;
    this.loader.need(lacking ?? this.piece());
    if (lacking) return this.go('buffering');
    const stretch = this.pace === 1 ? null : new Stretch(this.sampleRate), block = stretch && this.makeBlock(stretch, this.at);
    this.lastSnippet?.stop();
    // On a whole sample, so every chunk after it is too.
    const startedAt = Math.ceil((this.context.currentTime + LEAD) * rate) / rate;
    this.run = { sound: new Run(this.output, startedAt), startedAt, end: this.at, stretch };
    if (block) this.addBlock(block);
    // Firefox only passes on what starts and stops when we are done, so making more now could make that late. The next tick does it,
    // but in a hidden tab that takes too long.
    if (!block || globalThis.document?.hidden) this.schedule();
    this.warned = false;
    this.go('playing');
  }

  private startWinding(rate: number, resume: boolean) {
    this.winding = { rate, since: performance.now(), resume };
    this.go('winding');
    this.tick();
  }

  /** Lines up every chunk that is ready, each starting on the sample after the one before, on into the next songs. */
  private schedule() {
    const run = this.run!;
    if (run.stretch) return this.scheduleStretched(run.stretch);
    for (const { piece, chunk, manifest, start, from, to } of this.parts(run.end)) {
      const buffer = this.loader.get(piece);
      // Too late happens at the end of a song, while its last bit is still on its way to the speakers.
      if (!buffer || this.timeOf(from) < this.context.currentTime) return;
      const first = start + this.bufferStart(chunk, manifest);
      run.sound.add(buffer, this.timeOf(from), from - first, to - first);
      run.end = to;
    }
  }

  /** The same for another speed, but only for the next few seconds, because making the sound takes work and memory. */
  private scheduleStretched(stretch: Stretch) {
    // Not all at once, so a slow phone doesn't stand still. The next tick makes more.
    for (let n = 0; n < BLOCKS && this.timeOf(this.run!.end) < this.context.currentTime + MADE_AHEAD; n++) {
      const block = this.makeBlock(stretch, this.run!.end);
      if (!block || !this.addBlock(block)) return;
    }
  }

  /** Makes the next bit of sound at this speed, from the sample `from`. Shorter if the rest isn't ready, and nothing at the end of the playlist. */
  private makeBlock(stretch: Stretch, from: number) {
    const total = this.songs.slice(this.index).reduce((sum, { manifest }) => sum + manifest.totalSamples, 0), steps: Sound[] = [];
    let end = from;
    while (steps.length < STEPS && end < total) {
      const step = stretch.step(Math.round(end), Math.max(0, this.at), (from, to) => this.read(from, to));
      if (!step) break;
      steps.push(step);
      end = Math.min(total, end + stretch.hop * this.pace);
    }
    if (!steps.length) return;
    const buffer = this.context.createBuffer(2, steps.length * stretch.hop, this.sampleRate);
    steps.forEach((step, n) => step.forEach((channel, c) => buffer.copyToChannel(channel as Float32Array<ArrayBuffer>, c, n * stretch.hop)));
    return { buffer, end };
  }

  /** False if it is too late for that. */
  private addBlock({ buffer, end }: { buffer: AudioBuffer; end: number }) {
    // Every block is a whole number of samples, but adding up speeds leaves tiny errors.
    const run = this.run!, at = Math.round(this.timeOf(run.end) * this.sampleRate) / this.sampleRate;
    if (at < this.context.currentTime) return false;
    run.sound.add(buffer, at, 0, buffer.length);
    run.end = end;
    return true;
  }

  /** A part of what is decoded, on into the next songs, and silence after the last. Undefined if any of it isn't ready. */
  private read(from: number, to: number): Sound | undefined {
    const sound = [new Float32Array(to - from), new Float32Array(to - from)] as const;
    for (const part of this.parts(from, to)) {
      const buffer = this.loader.get(part.piece);
      if (!buffer) return;
      const first = part.start + this.bufferStart(part.chunk, part.manifest);
      // Mono is the same on both sides.
      sound.forEach((channel, c) => buffer.copyFromChannel(channel.subarray(part.from - from, part.to - from), Math.min(c, buffer.numberOfChannels - 1), part.from - first));
    }
    return [...sound];
  }

  private timeOf(sample: number) { return this.run!.startedAt + (sample - this.at) / this.song.sampleRate / this.pace; }

  private tick() {
    if (!this.canMove()) return;
    const { totalSamples } = this.song, sample = this.sample();
    this.loader.focus(this.piece(this.chunkOf(sample)));
    if (this.winding) {
      // At either end there is nothing more to hear.
      if (sample > 0 && sample < totalSamples && performance.now() - this.snippetAt >= WIND_EVERY - TICK / 2) this.playSnippet(sample);
    } else if (this.run) {
      if (sample >= totalSamples) this.ended();
      else if (this.ranDry()) this.stall();
      else if (this.run.stretch) this.schedule();
    }
  }

  /** Has everything that was scheduled been played, with more of the song to come? */
  private ranDry() {
    return this.run!.end < this.song.totalSamples && this.context.currentTime >= this.timeOf(this.run!.end);
  }

  private stall() {
    const { end } = this.run!;
    this.halt();
    this.at = Math.round(end);
    this.start();
  }

  private loaded(piece: Piece) {
    if (this.run) this.ranDry() ? this.stall() : this.schedule();
    else if (this.current === 'buffering' && this.needed().includes(piece)) this.start();
    else this.snippet();
  }

  private missing(piece: Piece, error: unknown) {
    // Any other chunk is asked for again when it's needed.
    if (this.current !== 'buffering' || piece !== this.lacking()) return;
    this.go('failed');
    this.report(error);
  }

  /** Nothing is wrong with the player, but a mistake in the app's `fetch` or an expired login would otherwise look like a slow connection. */
  private waiting(piece: Piece, error: unknown) {
    if (this.warned || this.current !== 'buffering' || piece !== this.lacking()) return;
    this.warned = true;
    console.warn('The player is waiting for a part of the song, and keeps trying:', error);
  }

  /** Plays the snippet that is due, if there is one, now or as soon as it can. */
  private snippet() {
    clearTimeout(this.snippetTimer);
    if (!this.snippetDue) return;
    const wait = SCRUB_EVERY - (performance.now() - this.snippetAt);
    if (wait > 0) this.snippetTimer = setTimeout(() => this.snippet(), wait);
    else if (this.playSnippet(this.at)) this.snippetDue = false;
  }

  private playSnippet(sample: number) {
    // Its clock stands still, so every snippet would start at the same moment, all at once when it runs again.
    if (this.context.state !== 'running') return false;
    const chunk = this.chunkOf(sample), buffer = this.loader.get(this.piece(chunk));
    if (!buffer) return false;
    const from = Math.round(sample) - this.bufferStart(chunk);
    this.lastSnippet?.stop();
    if (from < buffer.length) this.lastSnippet = playSnippet(this.output, buffer, from);
    this.snippetAt = performance.now();
    return true;
  }
}
