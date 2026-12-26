import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { Manifest } from '../src/manifest.ts';
import { Player } from '../src/player.ts';

const RATE = 1000, CHUNK = 10_000, OVERLAP = 100, TOTAL = 45_000;
const manifest: Manifest = {
  version: 1, sampleRate: RATE, channels: 1, totalSamples: TOTAL, chunkSamples: CHUNK, overlapSamples: OVERLAP,
  chunks: ['0.mp3', '1.mp3', '2.mp3', '3.mp3', '4.mp3'], waveform: { samplesPerPoint: 256, data: '' },
};

type Started = { chunk: number; at: number; offset: number; stopped?: number };
let started: Started[], context: FakeContext, broken: Set<string>, absent: Set<string>, damaged: Set<number>, held: Map<string, () => void>, asked: string[];

class FakeContext {
  state = 'suspended'; baseLatency = 0; destination = {}; onstatechange: (() => void) | null = null;
  constructor() { context = this; }
  get currentTime() { return performance.now() / 1000; }
  async resume() { this.state = 'running'; this.onstatechange?.(); }
  async close() { this.state = 'closed'; }
  async decodeAudioData(data: { chunk: number }) {
    if (damaged.has(data.chunk)) throw new Error('damaged');
    const start = Math.max(0, data.chunk * CHUNK - OVERLAP);
    return { chunk: data.chunk, sampleRate: RATE, length: Math.min(TOTAL, (data.chunk + 1) * CHUNK + OVERLAP) - start };
  }
  createGain() {
    const none = () => {};
    return { gain: { value: 1, setValueAtTime: none, linearRampToValueAtTime: none, cancelScheduledValues: none }, connect: none };
  }
  createBufferSource() {
    let entry: Started;
    return {
      buffer: null as unknown as { chunk: number }, connect() {}, disconnect() {},
      start(at: number, offset: number) { 
        // Counted from the start of the chunk, which is not where its file starts.
        started.push(entry = { chunk: this.buffer.chunk, at, offset: Math.round(offset * RATE - (this.buffer.chunk ? OVERLAP : 0)) / RATE });
       },
      stop(at: number) { entry.stopped = at; },
    };
  }
}

/** Lets time pass in small steps, with everything that was waiting. */
async function pass(ms: number) {
  for (let done = 0; done < ms; done += 25) {
    mock.timers.tick(25);
    now += 25;
    await new Promise(resolve => setImmediate(resolve));
  }
}
let now = 0;

beforeEach(() => {
  started = []; broken = new Set(); absent = new Set(); damaged = new Set(); held = new Map(); asked = []; now = 0;
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  mock.method(performance, 'now', () => now);
  Object.assign(globalThis, { AudioContext: FakeContext });
  mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = new URL(input, 'http://x/song/'), name = url.pathname.split('/').at(-1)!;
    asked.push(name);
    if (held.has(name)) await new Promise<void>(resolve => held.set(name, resolve));
    return { ok: !broken.has(name) && !absent.has(name), status: absent.has(name) ? 404 : 500, url: url.href, json: async () => manifest, arrayBuffer: async () => ({ chunk: parseInt(name), slice() { return this; } }) };
  });
});
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

async function open() {
  const player = await Player.open('manifest.json'), states: string[] = [];
  player.on('state', ({ to }) => states.push(to));
  return { player, states };
}

test('plays every chunk exactly after the one before, then pauses at the end', async () => {
  const { player, states } = await open();
  await pass(100);
  player.play();
  await pass(46_000);
  assert.deepEqual(started.map(s => s.chunk), [0, 1, 2, 3, 4]);
  started.forEach((s, n) => assert.ok(Math.abs(s.at - started[0]!.at - n * 10) < 1e-9, `chunk ${n} at ${s.at}`));
  assert.deepEqual(states, ['playing', 'paused']);
  assert.equal(player.position, player.duration);
  player.play();
  await pass(100);
  assert.ok(player.position < 200, 'starts over from the end');
});

test('waits for a chunk that is late, and carries on from the same place', async () => {
  held.set('3.mp3', () => {});
  const { player, states } = await open();
  await pass(100);
  player.play();
  await pass(32_000);
  assert.deepEqual(states, ['playing', 'buffering']);
  assert.equal(player.position, 30_000);
  held.get('3.mp3')!();
  await pass(100);
  assert.deepEqual(states, ['playing', 'buffering', 'playing']);
  // 4 had already arrived, so it follows right away.
  assert.deepEqual(started.slice(-2).map(s => [s.chunk, s.offset]), [[3, 0], [4, 0]]);
});

test('seeking keeps playing, or stays paused', async () => {
  const { player, states } = await open();
  await pass(100);
  player.seek(12_345);
  assert.equal(player.position, 12_345);
  assert.deepEqual(states, []);
  player.play();
  player.seek(41_000); // too far ahead to be decoded
  assert.deepEqual(states, ['playing', 'buffering']);
  await pass(100);
  assert.equal(player.state, 'playing');
  assert.deepEqual([started.at(-1)!.chunk, started.at(-1)!.offset], [4, 1]);
});

test('winding moves fast with sound, then goes back to what it was doing', async () => {
  const { player, states } = await open();
  await pass(100);
  player.play();
  await pass(5000);
  const from = player.position;
  player.wind(4);
  await pass(1000);
  assert.ok(Math.abs(player.position - from - 4000) < 1);
  assert.ok(started.length > 8, 'snippets were played');
  player.wind(-4);
  await pass(10_000);
  assert.equal(player.position, 0, 'stops at the start');
  player.wind(0);
  assert.deepEqual(states, ['playing', 'winding', 'playing']);
  player.pause();
  player.wind(4);
  player.wind(0);
  assert.equal(player.state, 'paused');
});

test('a chunk that can\'t be loaded fails, and play tries again', async () => {
  broken.add('4.mp3');
  const { player, states } = await open(), errors: unknown[] = [];
  player.on('error', error => errors.push(error));
  await pass(100);
  player.seek(42_000);
  player.play();
  await pass(100);
  assert.deepEqual(states, ['buffering', 'failed']);
  assert.equal(errors.length, 1);
  broken.clear();
  player.play();
  await pass(100);
  assert.deepEqual(states, ['buffering', 'failed', 'buffering', 'playing']);
  assert.ok(player.position >= 42_000 && player.position < 42_200);
});

test('scrubbing pauses, and always sounds the place where you stop', async () => {
  const { player } = await open();
  await pass(100);
  player.play();
  await pass(100);
  started = [];
  for (const ms of [1000, 2000, 3000]) player.scrub(ms); // faster than snippets can follow
  await pass(100);
  assert.equal(player.state, 'paused');
  assert.equal(started.at(-1)!.offset, 3);
  player.scrub(44_000); // not loaded yet
  await pass(200);
  assert.deepEqual([started.at(-1)!.chunk, started.at(-1)!.offset], [4, 4]);
});

test('an interruption pauses, and nothing happens after closing', async () => {
  const { player } = await open();
  await pass(100);
  player.play();
  await pass(100);
  context.state = 'interrupted';
  context.onstatechange!();
  assert.equal(player.state, 'paused');
  player.play();
  player.close();
  player.play(); player.seek(5); player.wind(4); player.scrub(5);
  assert.equal(player.state, 'paused');
});

test('downloads the whole song from the playhead on, but what is needed now goes first', async () => {
  held.set('3.mp3', () => {});
  const { player } = await open();
  await pass(100);
  assert.deepEqual(asked, ['manifest.json', '0.mp3', '1.mp3', '2.mp3', '3.mp3'], 'waits for 3 before getting 4');
  held.get('3.mp3')!();
  await pass(100);
  assert.deepEqual(asked.slice(5), ['4.mp3']);
  broken = new Set(manifest.chunks); // the connection is gone, and nothing needs it any more
  player.play();
  player.seek(0);
  await pass(46_000);
  assert.equal(player.position, player.duration);
  assert.equal(asked.length, 6);
});

test('after a failed download it tries again by itself', async () => {
  broken.add('4.mp3');
  const { player } = await open();
  await pass(1000);
  broken.clear();
  await pass(2000);
  assert.equal(asked.filter(name => name === '4.mp3').length, 2);
  player.seek(42_000);
  player.play();
  await pass(100);
  assert.equal(player.state, 'playing');
});

const times = (name: string) => asked.filter(other => other === name).length;

test('a chunk that doesn\'t exist is asked for once, and the rest of the song still downloads', async () => {
  absent.add('1.mp3');
  const { player, states } = await open(), errors: unknown[] = [];
  player.on('error', error => errors.push(error));
  await pass(10_000);
  assert.deepEqual(['1.mp3', '3.mp3', '4.mp3'].map(times), [1, 1, 1]);
  assert.equal(errors.length, 0, 'not a problem until it is needed');

  player.seek(9000);
  player.play();
  await pass(5000);
  assert.deepEqual(states, ['playing', 'buffering', 'failed']);
  assert.equal(player.position, 10_000);
  assert.equal(errors.length, 1);
  assert.equal(times('1.mp3'), 2, 'once more, because it was needed');

  player.seek(20_000);
  player.play();
  await pass(1000);
  assert.equal(player.state, 'playing', 'the song goes on after it');
  absent.clear();
  player.seek(10_000);
  await pass(100);
  assert.equal(player.state, 'playing', 'it was put back');
});

test('a chunk that keeps failing doesn\'t hold up the rest', async () => {
  for (const name of ['1.mp3', '3.mp3']) { // near the playhead, and in the background
    asked = [];
    broken = new Set([name]);
    const { player } = await open();
    await pass(5000);
    assert.equal(times('4.mp3'), 1, `4 arrives without ${name}`);
    assert.ok(times(name) >= 2, 'and it is still tried again');
    player.close();
  }
});

test('a slow background download is left alone while a chunk near the playhead is tried again', async () => {
  broken.add('1.mp3');
  held.set('3.mp3', () => {});
  await open();
  await pass(9000);
  assert.ok(times('1.mp3') > 3);
  assert.equal(times('3.mp3'), 1);
});

test('without a connection it asks for little, and carries on once it is back', async () => {
  broken = new Set(manifest.chunks);
  const { player } = await open();
  await pass(1000);
  assert.deepEqual(asked.slice(1).sort(), ['0.mp3', '1.mp3', '2.mp3', '3.mp3'], 'what is nearby, and one more to see if it works');
  broken.clear();
  await pass(5000);
  assert.equal(times('4.mp3'), 1);
  player.seek(42_000);
  player.play();
  await pass(100);
  assert.equal(player.state, 'playing');
});

test('a damaged file is downloaded once more, then left alone', async () => {
  damaged.add(1);
  const { player } = await open();
  await pass(10_000);
  assert.deepEqual(['1.mp3', '4.mp3'].map(times), [2, 1]);
  damaged.clear();
  player.seek(10_000);
  player.play();
  await pass(100);
  assert.equal(player.state, 'playing');
});

test('errors go to the callback, or to the console if there is none', async () => {
  const logged = mock.method(console, 'error', () => {}).mock;
  absent.add('4.mp3');
  const { player } = await open(), errors: unknown[] = [];
  await pass(1000);
  assert.equal(logged.callCount(), 0, 'not needed yet');
  player.seek(42_000);
  player.play();
  await pass(100);
  assert.equal(player.state, 'failed');
  assert.equal(logged.callCount(), 1);
  assert.match(String(logged.calls[0]!.arguments[1]), /404 for .*4\.mp3/);

  const stop = player.on('error', error => errors.push(error));
  player.play();
  await pass(100);
  assert.deepEqual([errors.length, logged.callCount()], [1, 1], 'only to the callback');
  stop();
  player.play();
  await pass(100);
  assert.deepEqual([errors.length, logged.callCount()], [1, 2], 'back to the console');
});
