import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { clearDisk, Disk } from '../src/disk.ts';
import { Loader, type Song } from '../src/loader.ts';

const DAY = 24 * 60 * 60 * 1000;
/** A file of 1000 bytes that says what it is. */
const file = (name: string) => new TextEncoder().encode(name.padEnd(1000)).buffer as ArrayBuffer;
const hash = (name: string) => createHash('sha256').update(new Uint8Array(file(name))).digest('hex');
const name = (data?: ArrayBuffer) => data && new TextDecoder().decode(data).trim();

let asked: string[], damaged: Set<string>, disks: Disk[];
beforeEach(() => {
  asked = []; damaged = new Set(); disks = [];
  Object.assign(globalThis, { indexedDB: new IDBFactory() });
  mock.method(globalThis, 'fetch', async (url: URL) => {
    const name = url.pathname.split('/').at(-1)!;
    asked.push(name);
    return { ok: true, arrayBuffer: async () => file(damaged.has(name) ? 'damaged' : name) };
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
    const chunks = Array.from({ length: count }, (_, c) => 'abc'[n]! + c).map(id => ({ file: id, bytes: 1000, sha256: hash(id) }));
    return { pieces: chunks.map(chunk => ({ ...chunk, url: new URL(`http://x/${n}/${chunk.file}`) })), manifest: { version: 4, sampleRate: 1000, channels: 1, totalSamples: count * 10_000, chunkSamples: 10_000, overlapSamples: 100, chunks } };
  });
}

/** Without any memory for files, so that everything beyond the current chunk and the next has to come from the disk. */
function load(disk: Disk | null, list: Song[]) {
  const decoded: string[] = [], context = { decodeAudioData: async (data: ArrayBuffer) => {
    if (name(data) === 'damaged') throw new Error('damaged');
    decoded.push(name(data)!);
    return {};
  } };
  const loader = new Loader(context as unknown as BaseAudioContext, 0, disk, fetch), pieces = list.flatMap(song => song.pieces);
  loader.update(list);
  loader.focus(pieces[0]!);
  return { loader, decoded, pieces };
}

test('keeps files between visits, and only if they are what their hash says', async () => {
  const disk = await open();
  await disk.put(hash('one'), file('one'));
  await disk.put(hash('two'), file('something else'));
  assert.deepEqual([disk.has(hash('one')), disk.has(hash('two'))], [true, false]);
  assert.equal(name(await disk.get(hash('one'))), 'one');
  disk.close();
  const later = await open();
  assert.equal(name(await later.get(hash('one'))), 'one');
  assert.equal(await later.get(hash('two')), undefined);
});

test('makes room by forgetting what was unused for longest', async () => {
  const clock = mock.method(Date, 'now', () => 1), disk = await open(3000);
  let now = 1;
  clock.mock.mockImplementation(() => now++);
  for (const id of ['one', 'two', 'three']) await disk.put(hash(id), file(id));
  await disk.get(hash('one'));
  await disk.put(hash('four'), file('four'));
  const kept = (disk: Disk) => ['one', 'two', 'three', 'four'].filter(id => disk.has(hash(id)));
  assert.deepEqual(kept(disk), ['one', 'three', 'four']);
  await disk.get(hash('one'));
  disk.close();
  assert.deepEqual(kept(await open(1000)), ['one'], 'also when the limit is lower next time');
});

test('files from when the clock was ahead don\'t stay for good', async () => {
  const start = Date.now(), clock = mock.method(Date, 'now', () => start + 1000 * DAY);
  const disk = await open(2000);
  for (const id of ['one', 'two']) await disk.put(hash(id), file(id));
  disk.close();
  clock.mock.mockImplementation(() => start);
  const later = await open(2000);
  clock.mock.mockImplementation(() => start + 1);
  await later.put(hash('new'), file('new'));
  assert.equal(later.has(hash('new')), true);
  assert.equal(['one', 'two'].filter(id => later.has(hash(id))).length, 1, 'one made room');
});

test('forgets what wasn\'t used for two weeks', async () => {
  const start = Date.now(), clock = mock.method(Date, 'now', () => start);
  const later = async (days: number) => { clock.mock.mockImplementation(() => start + days * DAY); disks.at(-1)?.close(); return open(); };
  let disk = await open();
  for (const id of ['played', 'forgotten']) await disk.put(hash(id), file(id));
  disk = await later(13);
  assert.equal(name(await disk.get(hash('played'))), 'played');
  disk = await later(15);
  assert.deepEqual([disk.has(hash('played')), disk.has(hash('forgotten'))], [true, false]);
  disk = await later(28);
  assert.equal(disk.has(hash('played')), false);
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
    await disk.put(hash('one'), file('one'));
    await clear();
    assert.equal(await disk.get(hash('one')), undefined, 'even for a player that is still open');
    disk.close();
    assert.equal((await open()).has(hash('one')), false);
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
  await until(() => all.every(id => disks[0]!.has(hash(id))));
  await sleep(30);
  assert.deepEqual(asked, all, 'each once, and nothing of the third song');
  first.loader.close();

  asked = [];
  // The same songs, now at another address.
  const again = load(await open(), songs(5, 3, 3).map(song => ({ ...song, pieces: song.pieces.map(piece => ({ ...piece, url: new URL(piece.file, 'http://elsewhere/') })) })));
  for (const chunk of [3, 6]) {
    again.loader.focus(again.pieces[chunk]!);
    await until(() => !!again.loader.get(again.pieces[chunk]!) && !!again.loader.get(again.pieces[chunk + 1]!));
  }
  await until(() => asked.includes('c2'));
  assert.deepEqual(asked, ['c0', 'c1', 'c2'], 'only what is new');
  assert.ok(['a3', 'a4', 'b1', 'b2'].every(id => again.decoded.includes(id)));
  again.loader.close();
});

test('a disk that is too small, or a file that isn\'t what it should be, isn\'t downloaded again and again', async () => {
  damaged.add('a4');
  const { loader } = load(await open(3000), songs(5, 3));
  await sleep(100);
  assert.deepEqual(asked, ['a0', 'a1', 'a2'], 'no more than fits');
  loader.close();
  asked = [];
  const larger = load(await open(), songs(5));
  await sleep(100);
  assert.deepEqual(asked, ['a3', 'a4']);
  assert.equal(disks[1]!.has(hash('a4')), false);
  larger.loader.close();
});

test('a disk that stops answering doesn\'t hold up playing', async () => {
  const disk = await open(), [song] = songs(1);
  await disk.put(hash('a0'), file('a0'));
  const silent = () => ({}), store = { get: silent, put: silent, delete: silent };
  Object.assign(disk, { db: { transaction: () => ({ objectStore: () => store }), close() {} } });
  const { loader, pieces } = load(disk, [song!]);
  await sleep(2100);
  await until(() => !!loader.get(pieces[0]!));
  assert.deepEqual(asked, ['a0']);
  loader.close();
});
