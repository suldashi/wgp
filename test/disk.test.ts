import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { clearDisk, Disk } from '../src/disk.ts';
import { encodeManifest } from '../src/manifest.ts';
import { Loader, loadSongs, type Song } from '../src/loader.ts';

const DAY = 24 * 60 * 60 * 1000;
/** A file of 1000 bytes that says what it is. */
const file = (name: string) => new TextEncoder().encode(name.padEnd(1000)).buffer as ArrayBuffer;
const key = (name: string) => `song:${name}`;
const name = (data?: ArrayBuffer) => data && new TextDecoder().decode(data).trim();

let asked: string[], disks: Disk[];
beforeEach(() => {
  asked = []; disks = [];
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    // Every song is one file. Its parts are 1000 bytes each.
    const name = url.pathname.at(-1)! + parseInt(new Headers(init.headers).get('range')!.slice(6)) / 1000;
    asked.push(name);
    return { ok: true, status: 206, arrayBuffer: async () => file(name) };
  });
});
afterEach(() => { for (const disk of disks) disk.close(); mock.restoreAll(); Reflect.deleteProperty(globalThis, 'indexedDB'); });

async function open(limit = 100_000, days = 14) {
  const disk = (await Disk.open(limit, days))!;
  disks.push(disk);
  return disk;
}

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await sleep(5);
  assert.ok(done(), `gave up waiting for ${done}`);
}

/** Songs `a`, `b` and so on, with this many chunks each. */
function songs(...counts: number[]): Song[] {
  return counts.map((count, n) => {
    const file = 'abc'[n]!, chunks = Array.from({ length: count }, (_, c) => ({ time: c * 10, from: c * 1000, bytes: 1000, skip: 100, samples: 10_200 }));
    return { pieces: chunks.map(chunk => ({ ...chunk, url: new URL(file, 'http://x/'), key: key(file + chunk.time / 10) })), manifest: { version: 5, sampleRate: 1000, fileRate: 1000, channels: 1, totalSamples: count * 10_000, chunkSamples: 10_000, file, sha256: '', chunks } };
  });
}

/** Without any memory for files, so that everything beyond the current chunk and the next has to come from the disk. */
function load(disk: Disk | null, list: Song[]) {
  const decoded: string[] = [], context = { decodeAudioData: async (data: ArrayBuffer) => {
    // The MP3 that the player has in itself, to find out what the browser leaves out.
    if (data.byteLength === 576) return { sampleRate: 48000, getChannelData: () => new Float32Array(1) };
    if (name(data) === 'damaged') throw new Error('damaged');
    decoded.push(name(data)!);
    return {};
  } };
  const loader = new Loader(context as unknown as BaseAudioContext, 0, disk, fetch), pieces = list.flatMap(song => song.pieces);
  loader.update(list);
  loader.focus(pieces[0]!);
  return { loader, decoded, pieces };
}

test('keeps files between visits, and only gives them for the size they have', async () => {
  const disk = await open();
  disk.put(key('one'), file('one'));
  disk.put(key('two'), new ArrayBuffer(900));
  assert.deepEqual([disk.has(key('one'), 1000), disk.has(key('two'), 1000), disk.has(key('two'), 900)], [true, false, true]);
  assert.equal(name(await disk.get(key('one'), 1000)), 'one');
  disk.close();
  const later = await open();
  assert.equal(name(await later.get(key('one'), 1000)), 'one');
  assert.equal(await later.get(key('two'), 1000), undefined);
  later.put(key('two'), file('two'));
  assert.equal(name(await later.get(key('two'), 1000)), 'two', 'takes the place of the other one');
});

test('makes room by forgetting what was unused for longest', async () => {
  const clock = mock.method(Date, 'now', () => 1), disk = await open(3000);
  let now = 1;
  clock.mock.mockImplementation(() => now++);
  for (const id of ['one', 'two', 'three']) disk.put(key(id), file(id));
  await disk.get(key('one'), 1000);
  disk.put(key('four'), file('four'));
  const kept = (disk: Disk) => ['one', 'two', 'three', 'four'].filter(id => disk.has(key(id), 1000));
  assert.deepEqual(kept(disk), ['one', 'three', 'four']);
  await disk.get(key('one'), 1000);
  disk.close();
  assert.deepEqual(kept(await open(1000)), ['one'], 'also when the limit is lower next time');
});

test('files from when the clock was ahead don\'t stay for good', async () => {
  const start = Date.now(), clock = mock.method(Date, 'now', () => start + 1000 * DAY);
  const disk = await open(2000);
  for (const id of ['one', 'two']) disk.put(key(id), file(id));
  disk.close();
  clock.mock.mockImplementation(() => start);
  const later = await open(2000);
  clock.mock.mockImplementation(() => start + 1);
  later.put(key('new'), file('new'));
  assert.equal(later.has(key('new'), 1000), true);
  assert.equal(['one', 'two'].filter(id => later.has(key(id), 1000)).length, 1, 'one made room');
});

test('forgets what wasn\'t used for two weeks', async () => {
  const start = Date.now(), clock = mock.method(Date, 'now', () => start);
  const later = async (days: number) => { clock.mock.mockImplementation(() => start + days * DAY); disks.at(-1)?.close(); return open(); };
  let disk = await open();
  for (const id of ['played', 'forgotten']) disk.put(key(id), file(id));
  disk = await later(13);
  assert.equal(name(await disk.get(key('played'), 1000)), 'played');
  disk = await later(15);
  assert.deepEqual([disk.has(key('played'), 1000), disk.has(key('forgotten'), 1000)], [true, false]);
  disk = await later(28);
  assert.equal(disk.has(key('played'), 1000), false);
  // The files themselves went too, not only the record of them.
  const count = await new Promise(resolve => {
    const request = indexedDB.open('wgp');
    request.onsuccess = () => { const all = request.result.transaction('files').objectStore('files').count(); all.onsuccess = () => { resolve(all.result); request.result.close(); }; };
  });
  assert.equal(count, 0);
});

test('clearing removes everything, and so does turning it off', async () => {
  for (const clear of [clearDisk, () => Disk.open(0, 14)]) {
    const disk = await open();
    disk.put(key('one'), file('one'));
    await clear();
    assert.equal(await disk.get(key('one'), 1000), undefined, 'even for a player that is still open');
    disk.close();
    assert.equal((await open()).has(key('one'), 1000), false);
  }
});

test('the player does without it if the browser has none, refuses, or never answers', async () => {
  Object.assign(globalThis, { indexedDB: { open() { throw new Error('refused'); } } });
  assert.equal(await Disk.openSoon(1000, 14), null);
  Object.assign(globalThis, { indexedDB: { open: () => ({}) } });
  assert.equal(await Disk.openSoon(1000, 14), null);
  Reflect.deleteProperty(globalThis, 'indexedDB');
  assert.equal(await Disk.openSoon(1000, 14), null);
  await clearDisk();
});

test('a song is downloaded once, along with the next, and then comes from the disk', async () => {
  const list = songs(5, 3, 3), all = ['a0', 'a1', 'a2', 'a3', 'a4', 'b0', 'b1', 'b2'];
  const first = load(await open(), list);
  await until(() => all.every(id => disks[0]!.has(key(id), 1000)));
  await sleep(30);
  assert.deepEqual(asked, all, 'each once, and nothing of the third song');
  first.loader.close();

  asked = [];
  // The same songs, now at another address.
  const again = load(await open(), songs(5, 3, 3).map(song => ({ ...song, pieces: song.pieces.map(piece => ({ ...piece, url: new URL(piece.url.pathname, 'http://elsewhere/') })) })));
  for (const chunk of [3, 6]) {
    again.loader.focus(again.pieces[chunk]!);
    await until(() => !!again.loader.get(again.pieces[chunk]!) && !!again.loader.get(again.pieces[chunk + 1]!));
  }
  await until(() => asked.includes('c2'));
  assert.deepEqual(asked, ['c0', 'c1', 'c2'], 'only what is new');
  assert.ok(['a3', 'a4', 'b1', 'b2'].every(id => again.decoded.includes(id)));
  again.loader.close();
});

test('a disk that is too small isn\'t downloaded for again and again', async () => {
  const { loader } = load(await open(3000), songs(5, 3));
  await sleep(100);
  assert.deepEqual(asked, ['a0', 'a1', 'a2'], 'no more than fits');
  loader.close();
});

test('a part that can\'t be decoded doesn\'t stay on disk', async () => {
  const disk = await open(), [song] = songs(1);
  disk.put(key('a0'), file('damaged'));
  const { loader, pieces } = load(disk, [song!]);
  await sleep(50);
  loader.need(pieces[0]!);
  await until(() => !!loader.get(pieces[0]!));
  assert.deepEqual(asked, ['a0'], 'downloaded instead');
  assert.equal(name(await disk.get(key('a0'), 1000)), 'a0');
  loader.close();
});

test('what an older version kept is removed', async () => {
  await new Promise<void>(resolve => {
    const request = indexedDB.open('wgp', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('files').put(file('old'), 'old'); request.result.createObjectStore('entries', { keyPath: 'sha256' }).put({ sha256: 'old', bytes: 1000, used: Date.now() }); };
    request.onsuccess = () => { request.result.close(); resolve(); };
  });
  const disk = await open();
  assert.equal(disk.has('old', 1000), false);
  disk.put(key('new'), file('new'));
  assert.equal(name(await disk.get(key('new'), 1000)), 'new');
});

test('a disk that stops answering doesn\'t hold up playing', async () => {
  const disk = await open(), [song] = songs(1);
  disk.put(key('a0'), file('a0'));
  const silent = () => ({}), store = { get: silent, put: silent, delete: silent };
  Object.assign(disk, { db: { transaction: () => ({ objectStore: () => store }), close() {} } });
  const { loader, pieces } = load(disk, [song!]);
  await sleep(2100);
  await until(() => !!loader.get(pieces[0]!));
  assert.deepEqual(asked, ['a0']);
  loader.close();
});

test('the same MP3 has other keys at another sample rate, and the same at another address', async () => {
  const [{ manifest }] = songs(2) as [Song], keys = async (url: string, sampleRate: number) => {
    const own = (async () => Response.json(encodeManifest({ ...manifest, sha256: 'abc', sampleRate, chunkSamples: sampleRate * 5, totalSamples: sampleRate * 10 }))) as typeof fetch;
    return (await loadSongs([url], own))[0]!.pieces.map(piece => piece.key);
  };
  assert.deepEqual(await keys('http://x/manifest.json', 48000), ['abc:48000:0', 'abc:48000:5']);
  assert.deepEqual(await keys('http://y/manifest.json', 48000), ['abc:48000:0', 'abc:48000:5']);
  assert.deepEqual(await keys('http://x/manifest.json', 44100), ['abc:44100:0', 'abc:44100:5']);
});
