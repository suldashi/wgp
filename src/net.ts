/** A download that gets no data for this long is given up. One that is only slow is left alone. In milliseconds, like the others. */
const STALLED = 10_000;
/** For a response that can't be followed as it arrives, which only apps make: all of it has to be there within this. */
const WHOLE = 60_000;
/** Each retry waits twice as long as the one before, up to the longest. */
const FIRST_RETRY = 1000, LAST_RETRY = 30_000;
/** However long the server asks us to stay away, we look again after this. */
const LONGEST_HOLD = 5 * 60_000;

export type Fetch = typeof globalThis.fetch;

/** The server answered, but not with the file. */
export class Refused extends Error {
  readonly status: number;
  /** For how long the server asks to be left alone. */
  readonly hold: number;

  constructor(response: Response, url: string | URL) {
    super(`${response.status} for ${url}`);
    this.status = response.status;
    const after = response.headers?.get('retry-after') ?? '', ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    this.hold = Math.min(LONGEST_HOLD, Math.max(0, ms || 0));
  }

  /** There is no such file, so there is no point in asking again soon. */
  get missing() { return this.status === 404 || this.status === 410; }
}

/** How long to wait before the next try, after this many in a row. Varies a little, so that not everyone comes back at the same moment. */
export function retryDelay(retries: number) {
  return Math.min(LAST_RETRY, FIRST_RETRY * 2 ** retries) * (.8 + .4 * Math.random());
}

/**
 * Downloads a whole file, or rejects: when it is refused, when no data arrives for too long, or when `signal` says so.
 * `fetch` is passed in, not called on an object, because the browser's own refuses that.
 */
export async function download(fetch: Fetch, url: string | URL, signal: AbortSignal, options: RequestInit = {}) {
  const request = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined, over = false, stop!: (reason: unknown) => void;
  // Doesn't count on `fetch` to listen to the signal, because the app's own may not.
  const stopped = new Promise<never>((_, reject) => { stop = reject; });
  const cancel = () => stop(signal.reason);
  const expect = (within: number) => {
    clearTimeout(timer);
    if (!over) timer = setTimeout(() => stop(new Error(`No data for ${within / 1000} seconds from ${url}`)), within);
  };

  const read = async () => {
    const response = await fetch(url, { ...options, signal: request.signal });
    if (!response.ok) throw new Refused(response, url);
    if (!response.body) {
      expect(WHOLE);
      return { file: await response.arrayBuffer(), url: response.url };
    }
    const reader = response.body.getReader(), parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      expect(STALLED);
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
    }
    const file = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { file.set(part, at); at += part.length; }
    return { file: file.buffer, url: response.url };
  };

  signal.addEventListener('abort', cancel);
  if (signal.aborted) cancel();
  try {
    expect(STALLED);
    return await Promise.race([stopped, signal.aborted ? stopped : read()]);
  } finally {
    over = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    // Lets go of the connection if there is more to come. After a whole file this does nothing.
    request.abort();
  }
}

/** Rejects as soon as `signal` says so. */
export function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}
