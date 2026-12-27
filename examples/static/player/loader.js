import { after } from "./beat.js";
import { decoderSkip } from "./delay.js";
import { decodeManifest, OtherVersion } from "./manifest.js";
import { download, Refused, retryDelay, sleep } from "./net.js";
/**
 * What to keep decoded: the current chunk, as many after it as make up AHEAD seconds, and one behind.
 * With little memory only the first of those, but at least MIN_DECODED chunks.
 */
const AHEAD = 20, MIN_DECODED = 2;
/** Of how many of the next songs to have the first chunk ready. */
const NEXT_SONGS = 3;
/** Playback can ask for a chunk that just failed right away, but only this often, because seeking can ask many times a second. */
const HURRY_EVERY = 1000;
/** How often to ask for a manifest before giving up, and how many to get at once, so that none has to wait for a free connection. */
const MANIFEST_TRIES = 4, MANIFESTS_AT_ONCE = 4;
/** If the server asks to be left alone for longer than this, in milliseconds, a manifest isn't waited for. */
const STAY = 10_000;
async function loadManifest(url, fetch, signal) {
    for (let tries = 1;; tries++) {
        try {
            const response = await download(fetch, url, signal);
            // A response that an app made itself has no address. Then it's the one we asked for, relative to the page.
            return { manifest: decodeManifest(new TextDecoder().decode(response.file)), url: new URL(response.url || url, globalThis.document?.baseURI) };
        }
        catch (error) {
            const status = error instanceof Refused ? error.status : 0, hold = error instanceof Refused ? error.hold : 0, wait = retryDelay(tries - 1);
            // The app is waiting, so it hears at once if asking again won't help, or not soon.
            const pointless = error instanceof OtherVersion || status >= 400 && status < 500 && status !== 408 && status !== 429;
            if (signal.aborted || pointless || hold > STAY || tries === MANIFEST_TRIES)
                throw error;
            await sleep(Math.max(wait, hold), signal);
        }
    }
}
async function loadSong(address, fetch, signal) {
    const { manifest, url } = await loadManifest(address, fetch, signal);
    // The name in the manifest is relative to where it came from, also after a redirect.
    const file = new URL(manifest.file, url), { sha256, sampleRate } = manifest;
    return { manifest, pieces: manifest.chunks.map(chunk => ({ ...chunk, url: file, key: `${sha256}:${sampleRate}:${chunk.time}` })) };
}
/** Loads every manifest, or rejects if one can't be loaded, or when `signal` says so. */
export async function loadSongs(urls, fetch, signal) {
    const request = new AbortController(), stop = () => request.abort(signal?.reason), songs = [], queue = urls.entries();
    signal?.addEventListener('abort', stop);
    if (signal?.aborted)
        stop();
    const work = async () => { for (const [n, url] of queue)
        songs[n] = await loadSong(url, fetch, request.signal); };
    try {
        await Promise.all(Array.from({ length: MANIFESTS_AT_ONCE }, work));
        return songs;
    }
    finally {
        signal?.removeEventListener('abort', stop);
        request.abort(); // The others, if one failed.
    }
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
    onload = () => { };
    /** A chunk is missing or damaged, and won't be tried again until `need` asks for it. Anything else is tried again for as long as it takes. */
    onerror = () => { };
    /** A chunk couldn't be loaded for now, and will be tried again. */
    onretry = () => { };
    /** What this browser leaves out at the start of a part of an MP3. Known once a chunk is decoded. */
    skipped;
    context;
    songs = [];
    disk;
    fetch;
    memory;
    /** The part of it for files. What is near is kept even if it doesn't fit. */
    room = 0;
    center;
    near = [];
    wanted = new Set();
    stored = [];
    /** Were given to the disk. It may not have kept them, so this stops us from downloading them for it again and again. */
    offered = new Set();
    files = new Map();
    downloads = new Map();
    decoded = new Map();
    decoding = new Set();
    /** Left alone until `retry` goes off, the browser is back online or the tab is shown again. */
    failures = new Set();
    /** Failed before, and hasn't been decoded since. */
    tried = new Set();
    /** Arrived, but couldn't be decoded. If that happens again, the file itself is damaged. */
    damaged = new Set();
    /** What arrived wasn't right, so the browser shouldn't give us its own copy of that again. */
    suspect = new Set();
    /** Missing or damaged for good. Left alone until `need` asks for it. */
    gone = new Set();
    /** Cancels the next try, if there is one. */
    retry;
    retryAt = 0;
    /** In a row, since something was downloaded. */
    retries = 0;
    /** The server asked to be left alone until then. */
    holdUntil = 0;
    hurriedAt = -Infinity;
    closed = false;
    /** `memory` is in bytes. */
    constructor(context, memory, disk, fetch) {
        this.context = context;
        this.memory = memory;
        this.disk = disk;
        this.fetch = fetch;
        // Only exists in browsers.
        globalThis.addEventListener?.('online', this.hurry);
        globalThis.document?.addEventListener('visibilitychange', this.shown);
    }
    get(piece) { return this.decoded.get(piece); }
    /** Takes a new playlist, and forgets the songs that are no longer in it. `focus` has to follow, unless it's empty. */
    update(songs) {
        this.songs = [...songs];
        this.center = undefined;
        this.near = [];
        this.wanted.clear();
        this.stored = [];
        const pieces = new Set(songs.flatMap(song => song.pieces));
        for (const [piece, request] of this.downloads)
            if (!pieces.has(piece)) {
                this.downloads.delete(piece);
                request.abort();
            }
        for (const list of [this.files, this.decoded, this.failures, this.tried, this.damaged, this.suspect, this.gone, this.offered]) {
            for (const piece of list.keys())
                if (!pieces.has(piece))
                    list.delete(piece);
        }
    }
    /** Gets this chunk ready, and what is likely to follow. Cheap to call again and again. */
    focus(piece) {
        if (piece !== this.center) {
            this.center = piece;
            this.plan(piece);
            for (const n of this.decoded.keys())
                if (!this.near.includes(n))
                    this.decoded.delete(n);
        }
        this.work();
    }
    /** Like `focus`, but tries this chunk again right away if it has failed, even if we had given up on it. */
    need(piece) {
        this.gone.delete(piece);
        this.damaged.delete(piece);
        if (this.failures.has(piece)) {
            this.retries = 0;
            const now = performance.now();
            if (now - this.hurriedAt >= HURRY_EVERY) {
                this.hurriedAt = now;
                this.failures.delete(piece);
            }
            this.schedule();
        }
        if (!this.failures.has(piece))
            this.tried.delete(piece);
        this.focus(piece);
    }
    close() {
        this.closed = true;
        this.retry?.();
        globalThis.removeEventListener?.('online', this.hurry);
        globalThis.document?.removeEventListener('visibilitychange', this.shown);
        for (const request of this.downloads.values())
            request.abort();
        this.files.clear();
        this.decoded.clear();
        this.disk?.close();
    }
    /** Decides what each layer wants, now that the playhead is somewhere else or the playlist is different. */
    plan(center) {
        const { songs } = this, song = songs.findIndex(({ pieces }) => pieces.includes(center));
        const { pieces } = songs[song], at = pieces.indexOf(center), before = pieces.slice(0, at), after = pieces.slice(at);
        // Songs can have chunks of different lengths.
        const around = [];
        let ahead = 0;
        fill: for (let n = song; n < songs.length; n++) {
            const { manifest, pieces } = songs[n];
            for (const piece of n === song ? after : pieces) {
                if (ahead >= AHEAD)
                    break fill;
                around.push([piece, manifest]);
                if (piece !== center)
                    ahead += manifest.chunkSamples / manifest.sampleRate;
            }
        }
        // At the start of a song there is none, but its room is kept, or files would be downloaded into it and soon be thrown out.
        around.push([before.at(-1), songs[song].manifest]);
        this.near = [];
        this.room = this.memory;
        for (const [piece, { channels }] of around) {
            // Browsers keep decoded audio as 32-bit floats.
            const decoded = (piece ?? center).samples * channels * 4;
            if (this.near.length >= MIN_DECODED && decoded > this.room)
                break;
            if (piece)
                this.near.push(piece);
            this.room -= decoded;
        }
        // The songs you may go to next, then the rest of this one: from here to the end, and then from the start.
        const starts = [...songs.slice(song + 1, song + 1 + NEXT_SONGS), songs[song], ...songs.slice(Math.max(0, song - 1), song)].map(({ pieces }) => pieces[0]);
        this.wanted = new Set(this.near);
        let room = this.room;
        for (const piece of this.near)
            room -= piece.bytes;
        for (const piece of [...starts, ...after, ...before]) {
            if (this.wanted.has(piece))
                continue;
            room -= piece.bytes;
            if (room < 0)
                break;
            this.wanted.add(piece);
        }
        // The disk has room for more: all of this song, and then all of the next.
        this.stored = [];
        room = this.disk?.limit ?? 0;
        for (const piece of new Set([...this.wanted, ...after, ...before, ...songs[song + 1]?.pieces ?? []])) {
            room -= piece.bytes;
            if (room < 0)
                break;
            this.stored.push(piece);
        }
    }
    /** Forgets files that aren't wanted, the oldest first, but only once there is no more room. */
    tidy() {
        let size = 0;
        for (const n of this.files.keys())
            size += n.bytes;
        for (const n of this.files.keys()) {
            if (size <= this.room)
                return;
            if (this.wanted.has(n))
                continue;
            this.files.delete(n);
            size -= n.bytes;
        }
    }
    /** Starts whatever should happen next. */
    work() {
        if (this.closed)
            return;
        const idle = (n) => !this.failures.has(n) && !this.gone.has(n);
        const todo = this.near.filter(n => !this.decoded.has(n) && !this.decoding.has(n) && idle(n));
        // One at a time, the most urgent first. Decoding can't be cancelled, so after dragging through a song
        // the chunk where you stop would have to wait for all those you passed.
        const ready = this.decoding.size ? undefined : todo.find(n => this.files.has(n));
        if (ready)
            void this.decode(ready);
        // While the server wants to be left alone, only what is needed now is worth asking for.
        const held = performance.now() < this.holdUntil;
        // One at a time, the most urgent first.
        const urgent = todo.find(n => !this.files.has(n) && (!held || n === this.center || this.disk?.has(n.key, n.bytes)));
        if (urgent) {
            // What is needed now shouldn't have to share the connection, unless it may well fail again.
            if (!this.tried.has(urgent)) {
                for (const [n, request] of this.downloads) {
                    if (n !== urgent && (urgent === this.center || !this.near.includes(n))) {
                        this.downloads.delete(n);
                        request.abort();
                    }
                }
            }
            void this.download(urgent);
        }
        // Nothing urgent, so get the other files, one at a time.
        // If that just failed too, the connection may be gone, so wait for the retry.
        if (held || this.downloads.size || [...this.failures].some(n => !this.near.includes(n)))
            return;
        const rest = [...this.wanted].filter(n => !this.files.has(n) && idle(n));
        // Those that failed before come last, so they don't hold up the others.
        const next = rest.find(n => !this.tried.has(n)) ?? rest[0] ?? this.stored.find(n => !this.files.has(n) && !this.offered.has(n) && !this.disk.has(n.key, n.bytes) && idle(n));
        if (next !== undefined)
            void this.download(next);
    }
    /** From the disk if it's there, and otherwise from the server. */
    async download(n) {
        if (this.downloads.has(n))
            return;
        const request = new AbortController(), { url, key, from, bytes } = n;
        this.downloads.set(n, request);
        // False once it was stopped to make way for something else.
        const wanted = () => this.downloads.get(n) === request && !this.closed;
        try {
            let file = this.disk?.has(key, bytes) ? await this.disk.get(key, bytes) : undefined;
            if (!wanted())
                return;
            if (!file) {
                // The disk layer does the storing, so the browser shouldn't keep a copy too, which we couldn't limit or clear.
                const cache = this.disk ? 'no-store' : this.suspect.has(n) ? 'reload' : 'default';
                ({ file } = await download(this.fetch, url, request.signal, { cache }, { from, bytes }));
                if (!wanted())
                    return;
                // It was cut off, or is something else, such as the login page of a Wi-Fi network.
                if (file.byteLength !== n.bytes) {
                    this.suspect.add(n);
                    throw new Error(`${file.byteLength} bytes instead of ${n.bytes} for ${url}`);
                }
                this.retries = this.holdUntil = 0;
                if (this.failures.size)
                    this.schedule();
                this.offered.add(n);
                void this.disk?.put(key, file);
            }
            this.files.set(n, file);
            this.tidy();
        }
        catch (error) {
            if (!wanted())
                return;
            this.downloads.delete(n);
            return this.failed(n, error, error instanceof Refused && error.missing);
        }
        this.downloads.delete(n);
        this.work();
    }
    async decode(n) {
        this.decoding.add(n);
        try {
            this.skipped ??= await decoderSkip(this.context);
            // Decoding uses up what it is given, so it gets a copy.
            const buffer = await this.context.decodeAudioData(this.files.get(n).slice(0));
            this.decoding.delete(n);
            if (this.closed)
                return;
            if (!this.near.includes(n))
                return this.work();
            this.decoded.set(n, buffer);
            for (const list of [this.tried, this.damaged, this.suspect])
                list.delete(n);
        }
        catch (error) {
            this.decoding.delete(n);
            if (this.closed)
                return;
            // It may have arrived damaged. If it does so again, the file itself is.
            this.files.delete(n);
            this.disk?.delete(n.key);
            const again = this.damaged.has(n);
            this.damaged.add(n);
            this.suspect.add(n);
            return this.failed(n, error, again);
        }
        this.work();
        this.onload(n);
    }
    failed(n, error, forGood) {
        this.tried.add(n);
        if (forGood) {
            this.gone.add(n);
            this.onerror(n, error);
        }
        else {
            this.failures.add(n);
            if (error instanceof Refused && error.hold)
                this.holdUntil = Math.max(this.holdUntil, performance.now() + error.hold);
            this.schedule();
            this.onretry(n, error);
        }
        this.work();
    }
    /** Makes sure there is a next try for what failed. One that is already coming can only be moved forward. */
    schedule(wait = retryDelay(this.retries)) {
        const now = performance.now(), at = Math.max(this.holdUntil, now + wait);
        if (this.retry && this.retryAt <= at)
            return;
        this.retry?.();
        this.retryAt = at;
        this.retry = after(at - now, () => { this.retries++; this.again(); });
    }
    again() {
        this.retry?.();
        this.retry = undefined;
        if (performance.now() < this.holdUntil)
            return this.schedule(0);
        this.failures.clear();
        this.work();
    }
    /** This is a good moment to try again. */
    hurry = () => {
        this.retries = 0;
        if (this.failures.size)
            this.again();
    };
    shown = () => { if (!document.hidden)
        this.hurry(); };
}
