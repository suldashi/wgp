import { after } from "./beat.js";
/** A download that gets no data for this long is given up. One that is only slow is left alone. In milliseconds, like the others. */
const STALLED = 10_000;
/** How long to look for the reason of a failure. */
const LOOKING = 2000;
/** For a response that can't be followed as it arrives, which only apps make: all of it has to be there within this. */
const WHOLE = 60_000;
/** Each retry waits twice as long as the one before, up to the longest. */
const FIRST_RETRY = 1000, LAST_RETRY = 30_000;
/** However long the server asks us to stay away, we look again after this. */
const LONGEST_HOLD = 5 * 60_000;
/** The server answered, but not with the file. */
export class Refused extends Error {
    status;
    /** For how long the server asks to be left alone. */
    hold;
    constructor(response, url) {
        super(`${response.status} for ${url}`);
        this.status = response.status;
        const after = response.headers?.get('retry-after') ?? '', ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
        this.hold = Math.min(LONGEST_HOLD, Math.max(0, ms || 0));
    }
    /** There is no such file, so there is no point in asking again soon. */
    get missing() { return this.status === 404 || this.status === 410; }
}
/**
 * Browsers don't tell a page that another origin's server didn't allow it to read the file (CORS): it looks like a lost connection.
 * So this asks again in a way that is always allowed, but only tells whether another origin answered.
 */
async function explain(error, url) {
    if (!(error instanceof TypeError))
        return error;
    const answer = await globalThis.fetch(url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(LOOKING) }).catch(() => null);
    if (answer?.type !== 'opaque')
        return error;
    // Not certain: the connection may have been gone for just a moment, or the app's own fetch has a mistake in it.
    return new Error(`Can't read ${url}, although its server answers. Most likely the browser blocks it because of CORS: a server on another origin has to send `
        + `the header "Access-Control-Allow-Origin: ${globalThis.location?.origin}", also with errors. `
        + `If your own fetch adds headers or cookies, it has to allow those too. The browser only said: ${error.message}`, { cause: error });
}
/** How long to wait before the next try, after this many in a row. Varies a little, so that not everyone comes back at the same moment. */
export function retryDelay(retries) {
    return Math.min(LAST_RETRY, FIRST_RETRY * 2 ** retries) * (.8 + .4 * Math.random());
}
/**
 * Downloads a whole file, or a part of it, or rejects: when it is refused, when no data arrives for too long, or when `signal` says so.
 * `fetch` is passed in, not called on an object, because the browser's own refuses that.
 */
export async function download(fetch, url, signal, options = {}, part) {
    const request = new AbortController();
    let relax = () => { }, over = false, stop;
    // Doesn't count on `fetch` to listen to the signal, because the app's own may not.
    const stopped = new Promise((_, reject) => { stop = reject; });
    const cancel = () => stop(signal.reason);
    const expect = (within) => {
        relax();
        if (!over)
            relax = after(within, () => stop(new Error(`No data for ${within / 1000} seconds from ${url}`)));
    };
    const headers = part && { headers: { range: `bytes=${part.from}-${part.from + part.bytes - 1}` } };
    const read = async () => {
        let response;
        // Not with `catch(async ...)`, as a precaution: Firefox once reported cancelled downloads as errors nobody handled, and this stopped it.
        try {
            response = await fetch(url, { ...options, ...headers, signal: request.signal });
        }
        catch (error) {
            throw request.signal.aborted ? error : await explain(error, url);
        }
        if (!response.ok)
            throw new Refused(response, url);
        // Not worth reading: it is the whole song, or something else, such as the login page of a Wi-Fi network.
        if (part && response.status !== 206) {
            throw new Error(`${url} was answered with ${response.status} and not with the part that was asked for (206). `
                + 'The server has to support the Range header, and a fetch of your own has to pass it on.');
        }
        if (!response.body) {
            expect(WHOLE);
            return { file: await response.arrayBuffer(), url: response.url };
        }
        const reader = response.body.getReader(), parts = [];
        let size = 0;
        for (;;) {
            expect(STALLED);
            const { done, value } = await reader.read();
            if (done)
                break;
            parts.push(value);
            size += value.length;
        }
        const file = new Uint8Array(size);
        let at = 0;
        for (const part of parts) {
            file.set(part, at);
            at += part.length;
        }
        return { file: file.buffer, url: response.url };
    };
    signal.addEventListener('abort', cancel);
    if (signal.aborted)
        cancel();
    try {
        expect(STALLED);
        return await Promise.race([stopped, signal.aborted ? stopped : read()]);
    }
    finally {
        over = true;
        relax();
        signal.removeEventListener('abort', cancel);
        // Lets go of the connection if there is more to come. After a whole file this does nothing.
        request.abort();
    }
}
/** Rejects as soon as `signal` says so. */
export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const stop = after(ms, () => { signal.removeEventListener('abort', cancel); resolve(); });
        const cancel = () => { stop(); reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted)
            cancel();
    });
}
