import type { Manifest } from './manifest.ts';

const BEHIND = 1, AHEAD = 2, RETRY_AFTER = 2000;

/** The server says there is no such file, so there is no point in asking again soon. */
class NoSuchFile extends Error {}

async function get(url: string | URL, signal?: AbortSignal) {
  const response = await fetch(url, { signal: signal ?? null });
  if (!response.ok) throw new (response.status === 404 || response.status === 410 ? NoSuchFile : Error)(`${response.status} for ${url}`);
  return response;
}

/** Also returns the manifest's full address, which the chunks are next to. */
export async function loadManifest(url: string) {
  const response = await get(url), manifest: Manifest = await response.json();
  if (manifest.version !== 2) throw new Error(`This player can't read version ${manifest.version} of the manifest.`);
  return { manifest, base: response.url };
}

/**
 * Keeps the chunks around the playhead decoded, and forgets the rest, because decoded audio is large.
 * The files themselves are small, so it downloads the whole song in the background and keeps it.
 */
export class Loader {
  /** A chunk is decoded and ready to play. */
  onload: (chunk: number) => void = () => {};
  onerror: (chunk: number, error: unknown) => void = () => {};
  private context: BaseAudioContext;
  private names: string[];
  private base: string;
  private center = 0;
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

  constructor(context: BaseAudioContext, names: string[], base: string) {
    this.context = context;
    this.names = names;
    this.base = base;
  }

  get(chunk: number) { return this.decoded.get(chunk); }

  /** Gets this chunk and its neighbours ready. Cheap to call again and again. */
  focus(chunk: number) {
    this.center = chunk;
    for (const n of this.decoded.keys()) if (!this.near(n)) this.decoded.delete(n);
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
  }

  private near(n: number) { return n >= this.center - BEHIND && n <= this.center + AHEAD; }

  /** Starts whatever should happen next. */
  private work() {
    if (this.closed) return;
    // In the order they will be needed.
    const nearby = [];
    for (let n = this.center; n <= this.center + AHEAD; n++) nearby.push(n);
    for (let n = this.center - 1; n >= this.center - BEHIND; n--) nearby.push(n);
    const todo = nearby.filter(n => n in this.names && !this.decoded.has(n) && !this.decoding.has(n) && !this.failures.has(n) && !this.gone.has(n));
    const missing = todo.filter(n => !this.files.has(n));
    // What is needed now shouldn't have to share the connection, unless it may well fail again.
    if (missing.some(n => !this.tried.has(n))) for (const [n, request] of this.downloads) if (!this.near(n)) { this.downloads.delete(n); request.abort(); }
    for (const n of todo) void (this.files.has(n) ? this.decode(n) : this.download(n));

    // Nothing urgent, so get the rest of the song, from here to the end and then from the start.
    // If that just failed too, the connection may be gone, so wait for the retry.
    if (this.downloads.size || [...this.failures].some(n => !this.near(n))) return;
    const { length } = this.names;
    const rest = this.names.map((_, i) => (this.center + i) % length).filter(n => !this.files.has(n) && !this.failures.has(n) && !this.gone.has(n));
    // Those that failed before come last, so they don't hold up the others.
    const next = rest.find(n => !this.tried.has(n)) ?? rest[0];
    if (next !== undefined) void this.download(next);
  }

  private async download(n: number) {
    if (this.downloads.has(n)) return;
    const request = new AbortController();
    this.downloads.set(n, request);
    // False once it was stopped to make way for something else.
    const wanted = () => this.downloads.get(n) === request && !this.closed;
    try {
      const file = await (await get(new URL(this.names[n]!, this.base), request.signal)).arrayBuffer();
      if (!wanted()) return;
      this.files.set(n, file);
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
      if (this.closed || !this.near(n)) return;
      this.decoded.set(n, buffer);
      this.tried.delete(n);
    } catch (error) {
      this.decoding.delete(n);
      if (this.closed) return;
      // It may have arrived damaged. If it does so again, the file itself is.
      this.files.delete(n);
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
