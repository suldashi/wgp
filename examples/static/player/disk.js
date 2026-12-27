import { after } from "./beat.js";
const DAY = 24 * 60 * 60 * 1000;
/** Browsers sometimes never answer. Playing shouldn't wait for that. */
const OPEN_WITHIN = 1000, READ_WITHIN = 2000;
function connect() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('wgp', 2);
        request.onupgradeneeded = () => {
            // What version 1 of this kept is of no use any more.
            for (const name of [...request.result.objectStoreNames])
                request.result.deleteObjectStore(name);
            request.result.createObjectStore('files');
            request.result.createObjectStore('entries', { keyPath: 'key' });
        };
        request.onsuccess = () => {
            // Another tab may have a newer version of this code.
            request.result.onversionchange = () => request.result.close();
            resolve(request.result);
        };
        request.onerror = () => reject(request.error);
    });
}
/** Runs one transaction, and returns the result of the request made in it once everything is stored. */
function transact(db, mode, act) {
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(['files', 'entries'], mode);
        const request = act(transaction.objectStore('files'), transaction.objectStore('entries'));
        transaction.oncomplete = () => resolve(request?.result);
        transaction.onabort = () => reject(transaction.error);
    });
}
/** Null if it takes too long. */
function within(ms, promise) {
    let stop;
    const timeout = new Promise(resolve => { stop = after(ms, () => resolve(null)); });
    return Promise.race([promise, timeout]).finally(() => stop());
}
/** Forgets every file that any player on this site has stored. */
export async function clearDisk() {
    if (!globalThis.indexedDB)
        return;
    const db = await connect();
    try {
        await transact(db, 'readwrite', (files, entries) => { files.clear(); entries.clear(); });
    }
    finally {
        db.close();
    }
}
/**
 * Files kept between visits, found by a key. Nothing here ever fails: without a file, the player asks the server.
 * When there is no more room, the files unused for longest go first.
 */
export class Disk {
    limit;
    db;
    entries;
    closed = false;
    /** Null if it is turned off or the browser won't let us. `limit` is in bytes. */
    static async open(limit, days) {
        try {
            if (!globalThis.indexedDB)
                return null;
            if (limit <= 0) {
                await clearDisk();
                return null;
            }
            const db = await connect(), entries = await transact(db, 'readonly', (_, all) => all.getAll()) ?? [];
            // Stored while the device's clock was ahead. They would stay for good, and new files would go before them.
            for (const entry of entries)
                entry.used = Math.min(entry.used, Date.now());
            const disk = new Disk(db, limit, entries);
            disk.remove(entries.filter(entry => entry.used < Date.now() - days * DAY));
            disk.tidy();
            return disk;
        }
        catch {
            return null;
        }
    }
    /** Like `open`, but gives up if it takes too long. */
    static openSoon(limit, days) {
        const opening = Disk.open(limit, days);
        return within(OPEN_WITHIN, opening).then(disk => {
            if (!disk)
                void opening.then(late => late?.close());
            return disk;
        });
    }
    constructor(db, limit, entries) {
        this.db = db;
        this.limit = limit;
        this.entries = new Map(entries.map(entry => [entry.key, entry]));
    }
    /** Also looks at the size, in case another version of wgp divided the same MP3 differently. */
    has(key, bytes) { return this.entries.get(key)?.bytes === bytes; }
    async get(key, bytes) {
        const entry = this.entries.get(key);
        if (entry?.bytes !== bytes || this.closed)
            return;
        const file = await within(READ_WITHIN, transact(this.db, 'readonly', files => files.get(key)).catch(() => undefined));
        if (file === null)
            return;
        if (file?.byteLength !== entry.bytes)
            return void this.remove([entry]);
        entry.used = Date.now();
        this.change((_, entries) => { entries.put(entry); });
        return file;
    }
    /** Stores a file, in place of one with the same key. */
    put(key, file) {
        if (this.closed || file.byteLength > this.limit)
            return;
        const entry = { key, bytes: file.byteLength, used: Date.now() };
        this.entries.set(key, entry);
        this.tidy();
        this.change((files, entries) => { files.put(file, key); entries.put(entry); }, () => { this.entries.delete(key); });
    }
    delete(key) {
        const entry = this.entries.get(key);
        if (entry)
            this.remove([entry]);
    }
    close() {
        this.closed = true;
        this.db.close();
    }
    tidy() {
        const entries = [...this.entries.values()].sort((a, b) => a.used - b.used);
        let size = entries.reduce((sum, entry) => sum + entry.bytes, 0);
        const old = [];
        for (const entry of entries) {
            if (size <= this.limit)
                break;
            old.push(entry);
            size -= entry.bytes;
        }
        this.remove(old);
    }
    remove(old) {
        if (!old.length)
            return;
        for (const { key } of old)
            this.entries.delete(key);
        this.change((files, entries) => { for (const { key } of old) {
            files.delete(key);
            entries.delete(key);
        } });
    }
    change(act, failed = () => { }) {
        if (!this.closed)
            transact(this.db, 'readwrite', act).catch(failed);
    }
}
