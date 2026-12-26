import type { Disk } from './disk.ts';
import type { Manifest } from './manifest.ts';

/** How many chunks to keep decoded: the current one, two ahead and one behind. With little memory, only the first MIN_DECODED. */
const DECODED = 4, MIN_DECODED = 2, AHEAD = 2;
/** Of how many of the next songs to have the first chunk ready. */
const NEXT_SONGS = 3;
const RETRY_AFTER = 2000;

/** The server says there is no such file, so there is no point in asking again soon. */
class NoSuchFile extends Error {}

async function get(url: string | URL, options: RequestInit = {}) {
  const response = await fetch(url, options);
  if (!response.ok) throw new (response.status === 404 || response.status === 410 ? NoSuchFile : Error)(`${response.status} for ${url}`);
  return response;
}

/** Also returns the manifest's full address, which the chunks are next to. */
export async function loadManifest(url: string) {
  const response = await get(url), manifest: Manifest = await response.json();
  if (manifest.version !== 4) throw new Error(`This player can't read version ${manifest.version} of the manifest.`);
  return { manifest, base: response.url };
}

export type Song = Awaited<ReturnType<typeof loadManifest>>;

/**
 * Has chunks ready before they are needed, within a limit on memory. Chunks are numbered through the whole playlist.
 * There are three layers, each with a list of what it wants, the most urgent first:
 * - `near`: decoded, ready to play. Decoded audio is large, so this is only what is around the playhead.
 * - `wanted`: the files as they were downloaded, which are small and quick to decode.
 * - `stored`: files on disk, if there is one, so they don't have to be downloaded again.
 */
export class Loader {
  /** A chunk is decoded and ready to play. */
  onload: (chunk: number) => void = () => {};
  onerror: (chunk: number, error: unknown) => void = () => {};
  private context: BaseAudioContext;
  /** For each song, the number of its first chunk. */
  readonly first: number[] = [];
  private chunks: { url: URL; bytes: number; sha256: string; song: number }[] = [];
  private disk: Disk | null;
  private decodedCount: number;
  /** For files, in bytes. What is near is kept even if it doesn't fit. */
  private room: number;
  private center = -1;
  private near: number[] = [];
  private wanted = new Set<number>();
  private stored: number[] = [];
  /** Were given to the disk. It may not have kept them, so this stops us from downloading them for it again and again. */
  private offered = new Set<number>();
  private files = new Map<number, ArrayBuffer>();
  private downloads = new Map<number, AbortController>();
  private decoded = new Map<number, AudioBuffer>();
  private decoding = new Set<number>();
  /** Left alone until `retry` goes off. */
  private failures = new Set<number>();
  /** Failed before, and hasn't been decoded since. */
  private tried = new Set<number>();
  /** Missing or damaged for good. Left alone until `need` asks for it. */
  private gone = new Set<number>();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(context: BaseAudioContext, songs: Song[], memory: number, disk: Disk | null) {
    this.context = context;
    this.disk = disk;
    songs.forEach(({ manifest, base }, song) => {
      this.first.push(this.chunks.length);
      for (const { file, bytes, sha256 } of manifest.chunks) this.chunks.push({ url: new URL(file, base), bytes, sha256, song });
    });
    // Browsers keep decoded audio as 32-bit floats.
    const decoded = Math.max(...songs.map(({ manifest: m }) => (m.chunkSamples + 2 * m.overlapSamples) * m.channels * 4));
    this.decodedCount = Math.min(DECODED, Math.max(MIN_DECODED, Math.floor(memory / decoded)));
    this.room = memory - this.decodedCount * decoded;
  }

  get(chunk: number) { return this.decoded.get(chunk); }

  /** Gets this chunk ready, and what is likely to follow. Cheap to call again and again. */
  focus(chunk: number) {
    if (chunk !== this.center) {
      this.center = chunk;
      this.plan();
      for (const n of this.decoded.keys()) if (!this.near.includes(n)) this.decoded.delete(n);
    }
    this.work();
  }

  /** Like `focus`, but tries this chunk again right away if it has failed, even if we had given up on it. */
  need(chunk: number) {
    for (const list of [this.failures, this.tried, this.gone]) list.delete(chunk);
    this.focus(chunk);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    for (const request of this.downloads.values()) request.abort();
    this.files.clear();
    this.decoded.clear();
    this.disk?.close();
  }

  /** Decides what each layer wants, now that the playhead is somewhere else. */
  private plan() {
    const { center, chunks, first } = this, { song } = chunks[center]!, start = first[song]!, end = first[song + 1] ?? chunks.length;
    const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
    const near = range(center, Math.min(chunks.length, center + AHEAD + 1));
    if (center > start) near.push(center - 1);
    this.near = near.slice(0, this.decodedCount);

    // The songs you may go to next, then the rest of this one: from here to the end, and then from the start.
    const starts = [...first.slice(song + 1, song + 1 + NEXT_SONGS), start, ...first.slice(Math.max(0, song - 1), song)];
    this.wanted = new Set(this.near);
    let room = this.room;
    for (const n of this.near) room -= chunks[n]!.bytes;
    for (const n of [...starts, ...range(center, end), ...range(start, center)]) {
      if (this.wanted.has(n)) continue;
      room -= chunks[n]!.bytes;
      if (room < 0) break;
      this.wanted.add(n);
    }

    // The disk has room for more: all of this song, and then all of the next.
    this.stored = [];
    room = this.disk?.limit ?? 0;
    for (const n of new Set([...this.wanted, ...range(center, end), ...range(start, center), ...range(end, first[song + 2] ?? chunks.length)])) {
      room -= chunks[n]!.bytes;
      if (room < 0) break;
      this.stored.push(n);
    }
  }

  /** Forgets files that aren't wanted, the oldest first, but only once there is no more room. */
  private tidy() {
    let size = 0;
    for (const n of this.files.keys()) size += this.chunks[n]!.bytes;
    for (const n of this.files.keys()) {
      if (size <= this.room) return;
      if (this.wanted.has(n)) continue;
      this.files.delete(n);
      size -= this.chunks[n]!.bytes;
    }
  }

  /** Starts whatever should happen next. */
  private work() {
    if (this.closed) return;
    const idle = (n: number) => !this.failures.has(n) && !this.gone.has(n);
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
      !this.files.has(n) && !this.offered.has(n) && !this.disk!.has(this.chunks[n]!.sha256) && idle(n));
    if (next !== undefined) void this.download(next);
  }

  /** From the disk if it's there, and otherwise from the server. */
  private async download(n: number) {
    if (this.downloads.has(n)) return;
    const request = new AbortController(), { url, sha256 } = this.chunks[n]!;
    this.downloads.set(n, request);
    // False once it was stopped to make way for something else.
    const wanted = () => this.downloads.get(n) === request && !this.closed;
    try {
      let file = this.disk?.has(sha256) ? await this.disk.get(sha256) : undefined;
      if (!wanted()) return;
      if (!file) {
        // The disk layer does the storing, so the browser shouldn't keep a copy too, which we couldn't limit or clear.
        const response = await get(url, { signal: request.signal, cache: this.disk ? 'no-store' : 'default' });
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

  private async decode(n: number) {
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
      this.disk?.delete(this.chunks[n]!.sha256);
      return this.failed(n, error, this.tried.has(n));
    }
    this.onload(n);
  }

  private failed(n: number, error: unknown, forGood: boolean) {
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
