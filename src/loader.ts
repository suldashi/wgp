import type { Disk } from './disk.ts';
import type { Chunk, Manifest } from './manifest.ts';

/** How many chunks to keep decoded: the current one, two ahead and one behind. With little memory, only the first MIN_DECODED. */
const DECODED = 4, MIN_DECODED = 2, AHEAD = 2;
/** Of how many of the next songs to have the first chunk ready. */
const NEXT_SONGS = 3;
const RETRY_AFTER = 2000;

/** The server says there is no such file, so there is no point in asking again soon. */
class NoSuchFile extends Error {}

export type Fetch = typeof globalThis.fetch;

/** `fetch` is passed in, not called on an object, because the browser's own refuses that. */
async function get(fetch: Fetch, url: string | URL, options: RequestInit = {}) {
  const response = await fetch(url, options);
  if (!response.ok) throw new (response.status === 404 || response.status === 410 ? NoSuchFile : Error)(`${response.status} for ${url}`);
  return response;
}

/** A chunk of one song in the playlist. A song that is in it twice has these twice. */
export type Piece = Chunk & { url: URL };
export type Song = { manifest: Manifest; pieces: Piece[] };

export async function loadSong(url: string, fetch: Fetch): Promise<Song> {
  const response = await get(fetch, url), manifest: Manifest = await response.json();
  if (manifest.version !== 4) throw new Error(`This player can't read version ${manifest.version} of the manifest.`);
  // The chunks are next to the manifest. A response that an app made itself has no address.
  return { manifest, pieces: manifest.chunks.map(chunk => ({ ...chunk, url: new URL(chunk.file, response.url || url) })) };
}

/**
 * Has chunks ready before they are needed, within a limit on memory, for the whole playlist.
 * There are three layers, each with a list of what it wants, the most urgent first:
 * - `near`: decoded, ready to play. Decoded audio is large, so this is only what is around the playhead.
 * - `wanted`: the files as they were downloaded, which are small and quick to decode.
 * - `stored`: files on disk, if there is one, so they don't have to be downloaded again.
 */
export class Loader {
  /** A chunk is decoded and ready to play. */
  onload: (piece: Piece) => void = () => {};
  onerror: (piece: Piece, error: unknown) => void = () => {};
  private context: BaseAudioContext;
  private songs: Song[] = [];
  private disk: Disk | null;
  private fetch: Fetch;
  private memory: number;
  /** The part of it for files. What is near is kept even if it doesn't fit. */
  private room = 0;
  private center: Piece | undefined;
  private near: Piece[] = [];
  private wanted = new Set<Piece>();
  private stored: Piece[] = [];
  /** Were given to the disk. It may not have kept them, so this stops us from downloading them for it again and again. */
  private offered = new Set<Piece>();
  private files = new Map<Piece, ArrayBuffer>();
  private downloads = new Map<Piece, AbortController>();
  private decoded = new Map<Piece, AudioBuffer>();
  private decoding = new Set<Piece>();
  /** Left alone until `retry` goes off. */
  private failures = new Set<Piece>();
  /** Failed before, and hasn't been decoded since. */
  private tried = new Set<Piece>();
  /** Missing or damaged for good. Left alone until `need` asks for it. */
  private gone = new Set<Piece>();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  /** `memory` is in bytes. */
  constructor(context: BaseAudioContext, memory: number, disk: Disk | null, fetch: Fetch) {
    this.context = context;
    this.memory = memory;
    this.disk = disk;
    this.fetch = fetch;
  }

  get(piece: Piece) { return this.decoded.get(piece); }

  /** Takes a new playlist, and forgets the songs that are no longer in it. `focus` has to follow, unless it's empty. */
  update(songs: Song[]) {
    this.songs = [...songs];
    this.center = undefined;
    this.near = [];
    this.wanted.clear();
    this.stored = [];
    const pieces = new Set(songs.flatMap(song => song.pieces));
    for (const [piece, request] of this.downloads) if (!pieces.has(piece)) { this.downloads.delete(piece); request.abort(); }
    for (const list of [this.files, this.decoded, this.failures, this.tried, this.gone, this.offered]) {
      for (const piece of list.keys()) if (!pieces.has(piece)) list.delete(piece);
    }
  }

  /** Gets this chunk ready, and what is likely to follow. Cheap to call again and again. */
  focus(piece: Piece) {
    if (piece !== this.center) {
      this.center = piece;
      this.plan(piece);
      for (const n of this.decoded.keys()) if (!this.near.includes(n)) this.decoded.delete(n);
    }
    this.work();
  }

  /** Like `focus`, but tries this chunk again right away if it has failed, even if we had given up on it. */
  need(piece: Piece) {
    for (const list of [this.failures, this.tried, this.gone]) list.delete(piece);
    this.focus(piece);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    for (const request of this.downloads.values()) request.abort();
    this.files.clear();
    this.decoded.clear();
    this.disk?.close();
  }

  /** Decides what each layer wants, now that the playhead is somewhere else or the playlist is different. */
  private plan(center: Piece) {
    const { songs } = this, song = songs.findIndex(({ pieces }) => pieces.includes(center));
    // Browsers keep decoded audio as 32-bit floats.
    const decoded = Math.max(...songs.map(({ manifest: m }) => (m.chunkSamples + 2 * m.overlapSamples) * m.channels * 4));
    const count = Math.min(DECODED, Math.max(MIN_DECODED, Math.floor(this.memory / decoded)));
    this.room = this.memory - count * decoded;

    const { pieces } = songs[song]!, at = pieces.indexOf(center), before = pieces.slice(0, at), after = pieces.slice(at);
    const next = songs.slice(song + 1).flatMap(({ pieces }) => pieces);
    this.near = [...[...after, ...next].slice(0, AHEAD + 1), ...before.slice(-1)].slice(0, count);

    // The songs you may go to next, then the rest of this one: from here to the end, and then from the start.
    const starts = [...songs.slice(song + 1, song + 1 + NEXT_SONGS), songs[song]!, ...songs.slice(Math.max(0, song - 1), song)].map(({ pieces }) => pieces[0]!);
    this.wanted = new Set(this.near);
    let room = this.room;
    for (const piece of this.near) room -= piece.bytes;
    for (const piece of [...starts, ...after, ...before]) {
      if (this.wanted.has(piece)) continue;
      room -= piece.bytes;
      if (room < 0) break;
      this.wanted.add(piece);
    }

    // The disk has room for more: all of this song, and then all of the next.
    this.stored = [];
    room = this.disk?.limit ?? 0;
    for (const piece of new Set([...this.wanted, ...after, ...before, ...songs[song + 1]?.pieces ?? []])) {
      room -= piece.bytes;
      if (room < 0) break;
      this.stored.push(piece);
    }
  }

  /** Forgets files that aren't wanted, the oldest first, but only once there is no more room. */
  private tidy() {
    let size = 0;
    for (const n of this.files.keys()) size += n.bytes;
    for (const n of this.files.keys()) {
      if (size <= this.room) return;
      if (this.wanted.has(n)) continue;
      this.files.delete(n);
      size -= n.bytes;
    }
  }

  /** Starts whatever should happen next. */
  private work() {
    if (this.closed) return;
    const idle = (n: Piece) => !this.failures.has(n) && !this.gone.has(n);
    const todo = this.near.filter(n => !this.decoded.has(n) && !this.decoding.has(n) && idle(n));
    const missing = todo.filter(n => !this.files.has(n));
    // What is needed now shouldn't have to share the connection, unless it may well fail again.
    if (missing.some(n => !this.tried.has(n))) {
      for (const [n, request] of this.downloads) if (!this.near.includes(n)) { this.downloads.delete(n); request.abort(); }
    }
    for (const n of todo) void (this.files.has(n) ? this.decode(n) : this.download(n));

    // Nothing urgent, so get the other files, one at a time.
    // If that just failed too, the connection may be gone, so wait for the retry.
    if (this.downloads.size || [...this.failures].some(n => !this.near.includes(n))) return;
    const rest = [...this.wanted].filter(n => !this.files.has(n) && idle(n));
    // Those that failed before come last, so they don't hold up the others.
    const next = rest.find(n => !this.tried.has(n)) ?? rest[0] ?? this.stored.find(n =>
      !this.files.has(n) && !this.offered.has(n) && !this.disk!.has(n.sha256) && idle(n));
    if (next !== undefined) void this.download(next);
  }

  /** From the disk if it's there, and otherwise from the server. */
  private async download(n: Piece) {
    if (this.downloads.has(n)) return;
    const request = new AbortController(), { url, sha256 } = n;
    this.downloads.set(n, request);
    // False once it was stopped to make way for something else.
    const wanted = () => this.downloads.get(n) === request && !this.closed;
    try {
      let file = this.disk?.has(sha256) ? await this.disk.get(sha256) : undefined;
      if (!wanted()) return;
      if (!file) {
        // The disk layer does the storing, so the browser shouldn't keep a copy too, which we couldn't limit or clear.
        const response = await get(this.fetch, url, { signal: request.signal, cache: this.disk ? 'no-store' : 'default' });
        file = await response.arrayBuffer();
        if (!wanted()) return;
        this.offered.add(n);
        void this.disk?.put(sha256, file);
      }
      this.files.set(n, file);
      this.tidy();
    } catch (error) {
      if (!wanted()) return;
      this.downloads.delete(n);
      return this.failed(n, error, error instanceof NoSuchFile);
    }
    this.downloads.delete(n);
    this.work();
  }

  private async decode(n: Piece) {
    this.decoding.add(n);
    try {
      // Decoding uses up what it is given, so it gets a copy.
      const buffer = await this.context.decodeAudioData(this.files.get(n)!.slice(0));
      this.decoding.delete(n);
      if (this.closed || !this.near.includes(n)) return;
      this.decoded.set(n, buffer);
      this.tried.delete(n);
    } catch (error) {
      this.decoding.delete(n);
      if (this.closed) return;
      // It may have arrived damaged. If it does so again, the file itself is.
      this.files.delete(n);
      this.disk?.delete(n.sha256);
      return this.failed(n, error, this.tried.has(n));
    }
    this.onload(n);
  }

  private failed(n: Piece, error: unknown, forGood: boolean) {
    this.tried.add(n);
    if (forGood) this.gone.add(n);
    else {
      this.failures.add(n);
      clearTimeout(this.retry);
      this.retry = setTimeout(() => { this.failures.clear(); this.work(); }, RETRY_AFTER);
    }
    this.onerror(n, error);
    this.work();
  }
}
