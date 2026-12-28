import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { Disk } from '../src/disk.ts';
import { decodeManifest, encodeManifest, type Manifest } from '../src/manifest.ts';
import { Player, type PlayerOptions, type State } from '../src/player.ts';

const RATE = 1000, CHUNK = 10_000, OVERLAP = 100, TOTAL = 45_000;
/** Parts of 1000 bytes. Decoded, one is 40,800. */
const chunks = (count: number, seconds = 10) => Array.from({ length: count }, (_, n) => ({ time: n * seconds, from: n * 1000, bytes: 1000, skip: OVERLAP, samples: seconds * RATE + 2 * OVERLAP }));
const manifest: Manifest = {
  version: 5, sampleRate: RATE, fileRate: RATE, channels: 1, totalSamples: TOTAL, chunkSamples: CHUNK, file: 'song.mp3', sha256: '',
  chunks: chunks(5),
};

/** A second, shorter song, in the folder `b`. */
const short: Manifest = { ...manifest, totalSamples: 15_000, chunks: chunks(2) };

/** Has chunks of a second, in the folder `tiny`. */
const tiny: Manifest = { ...manifest, totalSamples: 30_000, chunkSamples: 1000, chunks: chunks(30, 1) };
/** Has chunks of 30 seconds, in the folder `long`. */
const long: Manifest = { ...manifest, totalSamples: 90_000, chunkSamples: 30_000, chunks: chunks(3, 30) };

type Started = { song: string; chunk: number; at: number; offset: number; /** In seconds. */ length: number; stopped?: number };
let started: Started[], context: FakeContext, broken: Set<string>, absent: Set<string>, damaged: Set<number>, held: Map<string, () => void>, asked: string[], files: string[];

/** Notes every part that is read, by a stretch. */
const decoded = ({ song, chunk }: { song: string; chunk: number }, length: number) => ({
  song, chunk, length, sampleRate: RATE, numberOfChannels: 1,
  copyFromChannel(to: Float32Array, channel: number, from: number) {
    assert.ok(channel === 0 && from >= 0 && from + to.length <= length, `read ${from} to ${from + to.length} of ${length}`);
    reads.push(`${song}${chunk}`);
  },
});
let reads: string[] = [];

class FakeContext extends EventTarget {
  state = 'running'; baseLatency = 0; destination = {};
  sampleRate: number;
  constructor({ sampleRate }: { sampleRate: number }) { super(); context = this; this.sampleRate = sampleRate; }
  get currentTime() { return performance.now() / 1000; }
  async resume() { this.state = 'running'; this.dispatchEvent(new Event('statechange')); }
  /** Stops by itself, or because of someone else. */
  stop(state = 'suspended') { this.state = state; this.dispatchEvent(new Event('statechange')); }
  /** Like a browser before the first click. Returns what allows it. */
  block() { const resume = this.resume.bind(this); this.resume = async () => {}; this.stop(); return () => { this.resume = resume; }; }
  async close() { this.state = 'closed'; this.dispatchEvent(new Event('statechange')); }
  async decodeAudioData(data: { song: string; chunk: number } | ArrayBuffer) {
    // The MP3 that the player has in itself, to find out what the browser leaves out.
    if (data instanceof ArrayBuffer) return { sampleRate: 48000, getChannelData: () => Float32Array.from({ length: 6912 }, (_, i) => i === 4105 ? -.2 : .01) };
    decodes.push(data.chunk);
    if (decodeTime) await (decoder = decoder.then(() => new Promise(resolve => setTimeout(resolve, decodeTime))));
    if (damaged.has(data.chunk)) throw new Error('damaged');
    if (data.song === 'tiny') return decoded(data, 1000 + 2 * OVERLAP);
    if (data.song === 'long') return decoded(data, 30_000 + 2 * OVERLAP);
    const start = data.chunk * CHUNK;
    return decoded(data, Math.min(data.song === 'b' ? 15_000 : TOTAL, start + CHUNK) - start + 2 * OVERLAP);
  }
  /** What a stretch makes. */
  createBuffer(_: number, length: number, sampleRate: number) { return { song: 'stretched', chunk: -1, length, sampleRate, copyToChannel() {} }; }
  createGain() {
    const none = () => {};
    return { context: this, gain: { value: 1, setValueAtTime: none, linearRampToValueAtTime: none, cancelScheduledValues: none }, connect(to: unknown) { links.push([this, to]); } };
  }
  /** Only used for the beat, which has to be silent. */
  createConstantSource() {
    const source = { offset: { value: 1 }, onended: null as (() => void) | null, connect(to: unknown) { assert.deepEqual([to, source.offset.value], [context.destination, 0]); }, disconnect() {}, start() {}, stop(at: number) { beats.push({ at, source }); } };
    return source;
  }
  createBufferSource() {
    let entry: Started;
    return {
      buffer: null as unknown as { song: string; chunk: number; length: number }, connect(to: unknown) { links.push([this, to]); }, disconnect() {},
      start(at: number, offset: number) { 
        // Counted from the start of the chunk, which is not where its file starts.
        started.push(entry = { song: this.buffer.song, chunk: this.buffer.chunk, at, offset: Math.round(offset * RATE - OVERLAP) / RATE, length: this.buffer.length / RATE });
       },
      stop(at = 0) { entry.stopped = at; },
    };
  }
}

/** Lets time pass in small steps, with everything that was waiting. */
async function pass(ms: number) {
  for (let done = 0; done < ms; done += 25) {
    if (!asleep) mock.timers.tick(25);
    now += 25;
    if (context?.state === 'running') for (const beat of beats.filter(({ at }) => at <= now / 1000)) { beats.splice(beats.indexOf(beat), 1); beat.source.onended?.(); }
    await new Promise(resolve => setImmediate(resolve));
  }
}
/** How long decoding takes. Like most browsers, it does one at a time, in the order they were asked for. */
let decodeTime = 0, decoder: Promise<void> = Promise.resolve();
/** Every chunk that was decoded. */
let decodes: number[] = [];
/** Files that arrive cut off. */
let cut = new Set<string>();
/** What the server says along with an error. */
let retryAfter = '';
/** Of every request, next to `asked`. */
let askedAt: number[] = [], caches: unknown[] = [];
/** Timers don't go off at all, which is worse than in any hidden tab. */
let asleep = false;
let beats: { at: number; source: { onended: (() => void) | null } }[] = [];
const players: Player[] = [];
/** Every connection between two nodes. */
let links: [unknown, unknown][] = [];
let now = 0;
/** Of every manifest. */
let rate = RATE;

beforeEach(() => {
  asleep = false; beats = []; reads = []; decodeTime = 0; decoder = Promise.resolve(); decodes = [];
  started = []; links = []; cut = new Set(); retryAfter = ''; askedAt = []; caches = []; broken = new Set(); absent = new Set(); damaged = new Set(); held = new Map(); asked = []; files = []; now = 0;
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  mock.method(performance, 'now', () => now);
  mock.method(console, 'warn', () => {});
  mock.method(Math, 'random', () => .5); // retries after exactly 1, 2, 4... seconds
  rate = RATE;
  mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input, 'http://x/song/'), [song, file] = url.pathname.split('/').slice(-2) as [string, string];
    // Parts are called 0.mp3 and so on here, although they are all in one file.
    const range = new Headers(init?.headers).get('range'), name = range ? `${parseInt(range.slice(6)) / 1000}.mp3` : file;
    asked.push(name); askedAt.push(now); caches.push(init?.cache);
    if (name.endsWith('.mp3')) files.push(song + parseInt(name));
    const key = held.has(name) ? name : `${song}/${name}`;
    if (held.has(key)) await new Promise<void>(resolve => held.set(key, resolve));
    return { ok: !broken.has(name) && !absent.has(name), status: absent.has(name) ? 404 : broken.has(name) ? 500 : range ? 206 : 200, headers: new Headers(retryAfter ? { 'retry-after': retryAfter } : {}), url: url.href, arrayBuffer: async () => name.endsWith('.json')
      ? new TextEncoder().encode(JSON.stringify(encodeManifest({ ...song === 'b' ? short : song === 'tiny' ? tiny : song === 'long' ? long : manifest, sampleRate: rate }))).buffer
      : { song, chunk: parseInt(name), byteLength: cut.has(name) ? 600 : 1000, slice() { return this; } } };
  });
});
afterEach(() => {
  // Or a later test would wake them up.
  for (const player of players.splice(0)) player.close();
  mock.timers.reset(); mock.restoreAll(); });

const newContext = (sampleRate = RATE) => new FakeContext({ sampleRate }) as unknown as AudioContext;

async function open(urls: string | string[] = 'manifest.json', options?: PlayerOptions) {
  const player = await Player.open(newContext(), urls, options), states: string[] = [];
  players.push(player);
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

test('seeking while winding ends that, and keeps playing if it was playing before', async () => {
  const { player } = await open();
  await pass(100);
  player.play();
  player.wind(4);
  player.seek(5000);
  assert.deepEqual([player.state, player.position], ['playing', 5000]);
  player.wind(0); // letting go of the button
  assert.equal(player.state, 'playing');
  player.pause();
  player.wind(4);
  player.seek(5000);
  assert.equal(player.state, 'paused');
});

test('after dragging through the song, where you stop doesn\'t wait for all you passed', async () => {
  const { player } = await open();
  await pass(1000);
  decodeTime = 300;
  decodes = [];
  for (const ms of [40_000, 0, 20_000, 40_000, 0, 20_000, 40_000, 0]) { player.scrub(ms); await pass(25); }
  player.seek(42_000);
  player.play();
  await pass(650); // what was being decoded, and then this
  assert.equal(player.state, 'playing');
  assert.ok(decodes.length <= 3, `${decodes}`);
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

test('a chunk that doesn\'t exist fails, and play tries again', async () => {
  absent.add('4.mp3');
  const { player, states } = await open(), errors: unknown[] = [];
  player.on('error', error => errors.push(error));
  await pass(100);
  player.seek(42_000);
  player.play();
  await pass(100);
  assert.deepEqual(states, ['buffering', 'failed']);
  assert.equal(errors.length, 1);
  absent.clear();
  player.play();
  await pass(100);
  assert.deepEqual(states, ['buffering', 'failed', 'buffering', 'playing']);
  assert.ok(player.position >= 42_000 && player.position < 42_200);
});

test('going somewhere else after a chunk has failed plays on from there', async () => {
  absent.add('4.mp3');
  const ways: [(p: Player) => unknown, number, number][] = [
    [p => p.seek(5000), 0, 5000], [p => p.next(), 1, 0], [p => p.remove(0), 0, 0],
    [async p => { p.wind(-4); await pass(200); p.wind(0); }, 0, 39_000],
  ];
  for (const [go, track, from] of ways) {
    const { player } = await open(['a/manifest.json', 'b/manifest.json']);
    player.on('error', () => {});
    await pass(500);
    player.seek(39_500);
    player.play();
    await pass(1000);
    assert.equal(player.state, 'failed');
    await go(player);
    await pass(100);
    assert.deepEqual([player.state, player.track], ['playing', track]);
    assert.ok(player.position >= from && player.position < from + 500, `${player.position}`);
  }
  const { player } = await open();
  player.on('error', () => {});
  player.seek(42_000);
  player.play();
  await pass(100);
  assert.equal(player.state, 'failed');
  player.pause();
  player.seek(5000);
  assert.equal(player.state, 'paused', 'not after pausing');
});

test('play goes on with a song that was added after the end', async () => {
  for (const suspended of [false, true]) {
    const { player } = await open('b/manifest.json');
    await pass(300);
    player.seek(14_900);
    player.play();
    await pass(500);
    assert.deepEqual([player.state, player.position], ['paused', player.duration]);
    void player.add('a/manifest.json');
    await pass(500);
    assert.deepEqual([player.state, player.track], ['paused', 0], 'waits for play');
    if (suspended) context.stop();
    player.play();
    await pass(200);
    assert.deepEqual([player.state, player.track], ['playing', 1]);
    assert.ok(player.position < 300);
  }
});

test('scrubbing always sounds the place where you stop, and then goes back to what it was doing', async () => {
  const { player, states } = await open();
  await pass(100);
  player.play();
  await pass(100);
  started = [];
  for (const ms of [1000, 2000, 3000]) player.scrub(ms); // faster than snippets can follow
  await pass(100);
  assert.deepEqual([player.state, player.position], ['scrubbing', 3000]);
  assert.equal(started.at(-1)!.offset, 3);
  player.scrub(44_000); // not loaded yet
  await pass(200);
  assert.deepEqual([started.at(-1)!.chunk, started.at(-1)!.offset], [4, 4]);
  player.endScrub();
  await pass(500);
  assert.ok(Math.abs(player.position - 44_500) < 100, `${player.position}`);
  player.endScrub(); // no longer scrubbing
  assert.deepEqual(states, ['playing', 'scrubbing', 'playing']);

  player.pause();
  started = [];
  player.scrub(1000);
  player.scrub(2000);
  player.endScrub(); // before it is decoded, so nothing was heard yet
  await pass(200);
  assert.deepEqual([player.state, player.position, started.map(s => s.offset)], ['paused', 2000, [2]]);
});

test('other calls end scrubbing, and know whether it was playing', async () => {
  const cases: [string, (p: Player) => void, [State, number]][] = [
    ['play', p => p.play(), ['playing', 0]],
    ['pause', p => p.pause(), ['paused', 0]],
    ['pause, and dragging on', p => { p.pause(); p.scrub(4000); p.endScrub(); }, ['paused', 0]],
    ['play, and dragging on', p => { p.pause(); p.play(); p.scrub(4000); p.endScrub(); }, ['playing', 0]],
    ['seek', p => p.seek(3000), ['playing', 0]],
    ['next', p => p.next(), ['playing', 1]],
    ['remove', p => p.remove(0), ['playing', 0]],
    ['remove all', p => { p.remove(0); p.remove(0); }, ['paused', -1]],
    ['wind and let go', p => { p.wind(4); p.wind(0); }, ['playing', 0]],
    ['the end of a song', p => { p.scrub(p.duration); p.endScrub(); }, ['playing', 1]],
  ];
  for (const [name, act, [state, track]] of cases) {
    const { player } = await open(['b/manifest.json', 'c/manifest.json']);
    await pass(1000);
    player.play();
    await pass(100);
    player.scrub(2000);
    await pass(100);
    act(player);
    player.endScrub();
    await pass(100);
    assert.deepEqual([player.state, player.track], [state, track], name);
    player.close();
  }
});

test('scrubbing and winding before the browser allows sound don\'t pile up', async () => {
  const { player } = await open(), allow = context.block();
  await pass(100);
  player.wind(4);
  await pass(1000);
  for (let ms = 0; ms <= 2000; ms += 100) { player.scrub(ms); await pass(50); }
  assert.equal(started.length, 0);
  allow();
  await context.resume();
  await pass(100);
  assert.deepEqual(started.map(s => s.offset), [2], 'only the place where you stopped');
});

test('is suspended with the context, and then goes on with what it was doing', async () => {
  const { player, states } = await open();
  await pass(100);
  player.play();
  await pass(5000);
  context.stop('interrupted');
  const { position } = player;
  assert.ok(started.every(s => s.stopped !== undefined), 'silent');
  await pass(60_000);
  assert.deepEqual([player.state, player.position], ['suspended', position]);
  await context.resume();
  await pass(1000);
  assert.ok(Math.abs(player.position - position - 1000) < 100, `${player.position}`);
  player.wind(4);
  context.stop();
  await pass(1000);
  await context.resume();
  assert.equal(player.state, 'winding');
  player.wind(0);
  player.pause();
  context.stop();
  await context.resume();
  assert.deepEqual(states, ['playing', 'suspended', 'playing', 'winding', 'suspended', 'winding', 'playing', 'paused', 'suspended', 'paused']);
});

test('while suspended it remembers what it is asked, and does that later', async () => {
  const cases: [string, (p: Player) => void, [State, number, number]][] = [
    ['pause', p => p.pause(), ['paused', 0, 2000]],
    ['pause and play', p => { p.pause(); p.seek(7000); p.play(); }, ['playing', 0, 7000]],
    ['seek', p => p.seek(9000), ['playing', 0, 9000]],
    ['next', p => p.next(), ['playing', 1, 0]],
    ['remove', p => p.remove(0), ['playing', 0, 0]],
    ['remove all', p => { p.remove(0); p.remove(0); }, ['paused', -1, 0]],
    ['wind', p => { p.pause(); p.wind(4); }, ['winding', 0, 2000]],
    ['wind and let go', p => { p.wind(4); p.wind(0); }, ['playing', 0, 2000]],
    ['scrub', p => p.scrub(3000), ['scrubbing', 0, 3000]],
    ['scrub and let go', p => { p.scrub(3000); p.endScrub(); }, ['playing', 0, 3000]],
    ['scrub, let go and pause', p => { p.scrub(3000); p.endScrub(); p.pause(); }, ['paused', 0, 3000]],
    ['scrub and wind', p => { p.scrub(3000); p.wind(4); p.wind(0); }, ['playing', 0, 3000]],
  ];
  for (const [name, act, [state, track, position]] of cases) {
    const { player, states } = await open(['b/manifest.json', 'c/manifest.json']);
    await pass(1000);
    player.seek(2000);
    player.play();
    const allow = context.block();
    states.length = 0;
    act(player);
    await pass(500);
    assert.deepEqual([player.state, states], ['suspended', []], name);
    allow();
    await context.resume();
    assert.deepEqual([player.state, player.track, states], [state, track, [state]], name);
    assert.ok(Math.abs(player.position - position) < 100, `${name}: ${player.position}`);
    player.close();
  }
});

test('before the first click it is suspended, and only play, wind and scrub try to change that', async () => {
  const blocked = new FakeContext({ sampleRate: RATE }), allow = blocked.block();
  const player = await Player.open(blocked as unknown as AudioContext, 'manifest.json');
  await pass(100);
  assert.equal(player.state, 'suspended');
  player.play(); // too early, so the browser does nothing
  await pass(1000);
  allow();
  player.seek(1000); player.select(0); player.pause();
  assert.equal(player.state, 'suspended');
  player.play();
  assert.equal(player.state, 'playing');
  blocked.stop();
  player.scrub(1000);
  assert.equal(player.state, 'scrubbing');
  blocked.stop(); // a call comes in halfway through a drag
  await blocked.resume();
  assert.equal(player.state, 'scrubbing');
  player.endScrub();
  assert.equal(player.state, 'playing', 'as before it');
  blocked.stop();
  player.wind(4);
  assert.equal(player.state, 'winding');
  player.close();
});

test('looks at the context itself, because its event can be late', async () => {
  const { player } = await open(), own = context, resume = own.resume.bind(own), tell = () => own.dispatchEvent(new Event('statechange'));
  await pass(100);
  player.play();
  await pass(1000);
  own.resume = async () => {}; // takes a moment
  own.state = 'suspended';
  player.play();
  assert.equal(player.state, 'suspended');
  tell();
  await resume();
  assert.equal(player.state, 'playing');
  own.stop();
  own.state = 'running';
  player.pause();
  player.play();
  assert.equal(player.state, 'playing');
  tell();
  assert.equal(player.state, 'playing');
});

test('a chunk that was missing is asked for again after being suspended', async () => {
  broken.add('0.mp3');
  const { player } = await open();
  player.on('error', () => {});
  await pass(100);
  player.play();
  context.stop();
  await pass(500);
  broken.clear();
  await context.resume();
  await pass(1000);
  assert.equal(player.state, 'playing');
});

test('ignores numbers that aren\'t', async () => {
  const { player } = await open();
  await pass(100);
  player.play();
  await pass(1000);
  const { position } = player;
  player.seek(NaN); player.scrub(NaN); player.wind(NaN); player.wind(Infinity); player.select(NaN);
  assert.deepEqual([player.state, player.position], ['playing', position]);
  player.seek(Infinity);
  assert.equal(player.position, player.duration);
});

test('a listener that throws doesn\'t stop the player, and its error isn\'t lost', async () => {
  const thrown: string[] = [];
  mock.method(globalThis, 'queueMicrotask', (act: () => void) => { try { act(); } catch (error) { thrown.push(String(error)); } });
  const { player } = await open(['b/manifest.json', 'c/manifest.json']), heard: unknown[] = [];
  player.on('track', () => { throw new Error('app bug'); });
  player.on('track', event => heard.push(event));
  await pass(1000);
  player.play();
  await pass(14_900);
  now += 130; // the next song has begun, but the player hasn't noticed yet
  player.pause();
  assert.deepEqual([player.state, player.track, heard, thrown], ['paused', 1, [{ from: 0, to: 1 }], ['Error: app bug']]);
  assert.ok(started.filter(s => s.song === 'c').every(s => s.stopped !== undefined), 'silent');
});

test('a listener can empty the playlist, whatever the player was doing', async () => {
  const acts: ((p: Player) => void)[] = [() => {}, p => p.seek(5), p => p.scrub(5), p => p.wind(4), p => p.next(), p => p.previous(), p => p.select(1), p => p.remove(1), p => p.move(0, 1), p => p.pause()];
  for (const act of acts) {
    const { player } = await open(['b/manifest.json', 'c/manifest.json']);
    player.on('track', () => { while (player.track >= 0) player.remove(0); });
    await pass(1000);
    player.play();
    await pass(14_900);
    now += 130;
    act(player);
    await pass(100);
    assert.deepEqual([player.state, player.track, player.position], ['paused', -1, 0], String(act));
    player.close();
  }
});

test('next goes on from the song you hear, even if it only just began', async () => {
  const { player } = await open(['b/manifest.json', 'c/manifest.json', 'd/manifest.json']);
  await pass(1000);
  player.play();
  await pass(14_900);
  now += 130;
  player.next();
  assert.equal(player.track, 2);
});

test('a snippet that is still due doesn\'t sound over the song', async () => {
  const { player } = await open();
  await pass(100);
  player.scrub(1000);
  player.scrub(2000);
  player.play();
  await pass(200);
  assert.deepEqual(started.map(s => [s.chunk, s.offset]), [[0, 1], [0, 2], [1, 0], [2, 0]]);
});

test('nothing happens after closing', async () => {
  const { player } = await open();
  await pass(100);
  player.play();
  await pass(100);
  player.close();
  player.play(); player.seek(5); player.wind(4); player.scrub(5); player.endScrub();
  assert.equal(player.state, 'paused');
});

test('the context belongs to the app: closing the player leaves it open, and closing it closes the player', async () => {
  const { player } = await open(), own = context;
  await pass(100);
  player.play();
  await pass(100);
  player.close();
  await pass(100);
  assert.equal(own.state, 'running');
  assert.ok(started.length && started.every(s => s.stopped !== undefined), 'but silences its own sound');

  const shared = own as unknown as AudioContext, second = await Player.open(shared, 'manifest.json');
  await pass(100);
  second.play();
  await pass(100);
  assert.equal(second.state, 'playing');
  started = [];
  await own.close();
  assert.equal(second.state, 'paused');
  second.play();
  await pass(100);
  assert.deepEqual([second.state, started], ['paused', []]);
});

test('a context that can\'t be used is refused, without leaving the disk open', async () => {
  const closed = mock.fn(), disk = { limit: 0, has: () => false, close: closed } as unknown as Disk;
  mock.method(Disk, 'openSoon', async () => disk);
  await assert.rejects(Player.open(newContext(44100), 'manifest.json'), /sample rate is 1000, but the AudioContext's is 44100/);
  assert.equal(closed.mock.callCount(), 1);
  const context = newContext();
  await context.close();
  await assert.rejects(Player.open(context, 'manifest.json'), /is closed/);
  assert.equal(closed.mock.callCount(), 2);
});

test('all sound goes through the output, which goes to the speakers', async () => {
  const { player } = await open(), output: unknown = player.output;
  await pass(100);
  player.play();
  await pass(100);
  player.wind(4);
  await pass(300);
  player.scrub(1000);
  await pass(100);
  const to = (node: unknown) => links.filter(([from]) => from === node).map(([, to]) => to);
  assert.deepEqual(links.filter(([, to]) => to === context.destination).map(([from]) => from === output), [true], 'nothing goes around it');
  const sources = links.map(([from]) => from).filter(node => 'buffer' in (node as object));
  assert.equal(sources.length, started.length);
  for (const source of sources) assert.ok(to(to(source)[0]).includes(output));
});

test('gets everything with the fetch of the app', async () => {
  const mine: string[] = [], theirs = globalThis.fetch;
  // Like the browser's own, it refuses to be called on an object. Like a response an app made, these have no address.
  const custom = async function (this: unknown, input: string | URL | Request, init?: RequestInit) {
    assert.equal(this, undefined);
    mine.push(String(input));
    return { ...await theirs(input, init), url: '' };
  };
  const { player } = await open('http://x/song/manifest.json', { fetch: custom });
  await pass(100);
  await player.add('http://x/b/manifest.json');
  await pass(100);
  assert.equal(mine.length, asked.length);
  assert.ok(mine.includes('http://x/song/song.mp3') && mine.includes('http://x/b/song.mp3'));
});

test('downloads the whole song from the playhead on, but what is needed now goes first', async () => {
  held.set('3.mp3', () => {});
  const { player } = await open();
  await pass(100);
  assert.deepEqual(asked, ['manifest.json', '0.mp3', '1.mp3', '2.mp3', '3.mp3'], 'waits for 3 before getting 4');
  held.get('3.mp3')!();
  await pass(100);
  assert.deepEqual(asked.slice(5), ['4.mp3']);
  broken = new Set(manifest.chunks.map((_, n) => `${n}.mp3`)); // the connection is gone, and nothing needs it any more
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
  broken = new Set(manifest.chunks.map((_, n) => `${n}.mp3`));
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
  assert.match(String(logged.calls[0]!.arguments[1]), /404 for .*song\.mp3/);

  const stop = player.on('error', error => errors.push(error));
  player.play();
  await pass(100);
  assert.deepEqual([errors.length, logged.callCount()], [1, 1], 'only to the callback');
  stop();
  player.play();
  await pass(100);
  assert.deepEqual([errors.length, logged.callCount()], [1, 2], 'back to the console');
});

const playlist = ['a/manifest.json', 'b/manifest.json', 'c/manifest.json'];

test('a playlist plays every song in turn, then pauses at the end of the last', async () => {
  const { player } = await open(playlist), tracks: number[][] = [];
  player.on('track', ({ from, to }) => tracks.push([from, to]));
  assert.deepEqual(player.tracks.map(track => track.totalSamples), [45_000, 15_000, 45_000]);
  await pass(100);
  player.play();
  await pass(46_000);
  assert.equal(player.track, 1);
  assert.equal(player.duration, 15_000);
  assert.ok(player.position < 2000, 'positions are within the song');
  await pass(61_000);
  assert.deepEqual(started.map(s => s.song + s.chunk), ['a0', 'a1', 'a2', 'a3', 'a4', 'b0', 'b1', 'c0', 'c1', 'c2', 'c3', 'c4']);
  assert.deepEqual(tracks, [[0, 1], [1, 2]]);
  assert.equal(player.state, 'paused');
  assert.equal(player.position, player.duration);
});

test('one song is a playlist with only that song', async () => {
  const { player } = await open('b/manifest.json');
  assert.deepEqual([player.tracks, player.track], [[short], 0]);
  assert.deepEqual(player.manifest, player.tracks[0]);
  player.next();
  player.previous();
  assert.equal(player.track, 0);
});

test('changing songs keeps playing, or stays paused, and stops at both ends of the playlist', async () => {
  const { player } = await open(playlist);
  await pass(100);
  player.previous();
  assert.equal(player.track, 0);
  player.next();
  assert.deepEqual([player.track, player.state, player.position], [1, 'paused', 0]);
  await pass(100);
  player.play();
  await pass(5000);
  const last = started.at(-1)!;
  player.next();
  assert.ok(last.stopped !== undefined, 'the old song is silenced');
  await pass(100);
  assert.deepEqual([player.track, player.state, started.at(-1)!.song], [2, 'playing', 'c']);
  player.next();
  await pass(1000);
  assert.equal(player.track, 2);
  assert.ok(player.position > 1000, 'the last song plays on');
  player.select(2);
  await pass(25);
  assert.ok(player.position < 50, 'selecting the current song starts it again');
  for (const wrong of [-1, 3, .5]) player.select(wrong);
  assert.equal(player.track, 2);
});

test('winding or seeking to the end of a song goes on to the next, if it was playing', async () => {
  const { player } = await open(playlist);
  await pass(100);
  player.play();
  await pass(100);
  player.seek(player.duration);
  await pass(100);
  assert.deepEqual([player.track, player.state], [1, 'playing']);
  player.wind(100);
  await pass(1000);
  assert.deepEqual([player.track, player.position], [1, player.duration], 'not while still winding');
  player.wind(0);
  await pass(100);
  assert.deepEqual([player.track, player.state], [2, 'playing']);
  player.pause();
  player.select(0);
  player.seek(player.duration);
  await pass(100);
  assert.deepEqual([player.track, player.state], [0, 'paused']);
});

test('opening a playlist needs the manifests of all its songs', async () => {
  absent.add('manifest.json');
  await assert.rejects(open(playlist), /404 for .*manifest\.json/);
});

test('gets what is near first, then the starts of the next songs, then the rest of this one', async () => {
  const { player } = await open(['a', 'b', 'c', 'd', 'e'].map(song => `${song}/manifest.json`));
  await pass(1000);
  assert.deepEqual(files, ['a0', 'a1', 'a2', 'b0', 'c0', 'd0', 'a3', 'a4']);
  files = [];
  player.select(1);
  await pass(1000);
  assert.deepEqual(files, ['b1', 'e0'], 'c0 was there already');
  player.previous();
  await pass(1000);
  assert.equal(files.length, 2, 'the first song is still there');
});

test('the next song is ready before the current one ends', async () => {
  const { player, states } = await open(playlist);
  await pass(1000);
  player.play();
  await pass(46_000);
  assert.equal(player.track, 1);
  assert.deepEqual(states, ['playing'], 'without buffering');
});

test('stays within the memory it is given', async () => {
  // Room for four decoded chunks and five files.
  const { player } = await open(playlist, { memoryMB: (4 * 40_800 + 5000) / 1e6 });
  await pass(5000);
  assert.deepEqual(files, ['a0', 'a1', 'a2', 'b0', 'c0']);
  player.seek(30_000);
  await pass(5000);
  assert.deepEqual(files.slice(5), ['a3', 'a4']);
  player.seek(0);
  await pass(5000);
  assert.deepEqual(files.slice(7), ['a0', 'a1'], 'they had to make room');
  player.play();
  await pass(111_000);
  assert.deepEqual([player.track, player.position], [2, player.duration], 'and everything still plays');
});

test('short chunks are lined up just as far ahead, also next to a song with long ones', async () => {
  const { player, states } = await open(['tiny/manifest.json', 'b/manifest.json']);
  await pass(3000);
  player.play();
  assert.equal(started.length, 21, 'this one and 20 seconds more');
  await pass(46_000);
  assert.deepEqual(started.map(s => s.song + s.chunk), [...Array.from({ length: 30 }, (_, n) => `tiny${n}`), 'b0', 'b1']);
  started.forEach((s, n) => assert.ok(Math.abs(s.at - started[0]!.at - (n < 31 ? n : 40)) < 1e-9, `${s.song}${s.chunk} at ${s.at}`));
  assert.deepEqual(states, ['playing', 'paused']);
});

test('with chunks longer than it looks ahead, the next one is still always ready', async () => {
  for (const memoryMB of [64, 0]) {
    started = [];
    const { player, states } = await open('long/manifest.json', { memoryMB });
    await pass(1000);
    player.play();
    await pass(1000);
    assert.deepEqual(started.map(s => s.chunk), [0, 1]);
    await pass(30_000);
    assert.deepEqual(started.map(s => s.chunk), [0, 1, 2]);
    await pass(60_000);
    assert.deepEqual(states, ['playing', 'paused'], 'never had to wait');
  }
});

test('with hardly any memory it keeps the current chunk and the next', async () => {
  const { player, states } = await open(playlist, { memoryMB: 0 });
  await pass(5000);
  assert.deepEqual(files, ['a0', 'a1']);
  player.play();
  await pass(106_000);
  assert.deepEqual([player.track, player.position], [2, player.duration]);
  assert.deepEqual(states, ['playing', 'paused']);
});

test('songs follow each other to the sample, and the track changes when you hear it', async () => {
  const { player, states } = await open(playlist), changes: number[] = [];
  player.on('track', () => changes.push(now));
  await pass(1000);
  player.play();
  context.baseLatency = .2;
  await pass(44_000);
  assert.ok(started.some(s => s.song === 'b'), 'lined up before the first song ends');
  assert.equal(player.track, 0);
  await pass(62_000);
  const zero = started[0]!.at, times = started.map(s => [s.song + s.chunk, Math.round((s.at - zero) * 1e6) / 1e6, s.offset]);
  assert.deepEqual(times, [
    ['a0', 0, 0], ['a1', 10, 0], ['a2', 20, 0], ['a3', 30, 0], ['a4', 40, 0],
    ['b0', 45, 0], ['b1', 55, 0], ['c0', 60, 0], ['c1', 70, 0], ['c2', 80, 0], ['c3', 90, 0], ['c4', 100, 0],
  ]);
  changes.forEach((at, n) => {
    const late = at - (zero + [45, 60][n]!) * 1000 - 200;
    assert.ok(late >= -1e-6 && late <= 50, `track change ${n} is ${late} ms late`);
  });
  assert.equal(changes.length, 2);
  assert.deepEqual(states, ['playing', 'paused']);
  assert.deepEqual([player.track, player.position], [2, player.duration]);
});

test('pausing or changing songs right after the next one began', async () => {
  const { player } = await open(playlist), tracks: number[][] = [];
  player.on('track', ({ from, to }) => tracks.push([from, to]));
  await pass(1000);
  player.seek(44_000);
  player.play();
  await pass(500);
  now += 560; // past the end, but no tick has seen it yet
  assert.ok(player.position <= player.duration);
  player.pause();
  assert.equal(player.track, 1);
  assert.ok(player.position > 0 && player.position < 50, `at ${player.position}`);
  player.play();
  await pass(100);
  assert.ok(started.some(s => s.song === 'b' && s.offset > 0), 'goes on in the second song');
  assert.equal(player.state, 'playing');
  player.select(0);
  await pass(100);
  assert.deepEqual(tracks, [[0, 1], [1, 0]]);
});

test('a next song that is late starts as soon as it is there', async () => {
  held.set('b/0.mp3', () => {});
  const { player, states } = await open(playlist);
  await pass(100);
  player.seek(43_000);
  player.play();
  await pass(3000);
  assert.deepEqual([player.track, player.state, player.position], [1, 'buffering', 0]);
  held.get('b/0.mp3')!();
  await pass(1000);
  assert.deepEqual([player.track, player.state], [1, 'playing']);
  assert.ok(player.position > 800 && player.position < 1000);
  assert.deepEqual(states, ['buffering', 'playing', 'buffering', 'playing']);
});

/** Which songs are heard, in order, with the second each begins at. What was taken back before it began doesn't count. */
const heard = () => started.filter(s => s.offset === 0 && s.chunk === 0 && !(s.stopped! < s.at)).map(s => [s.song, Math.round((s.at - started[0]!.at) * 1e6) / 1e6]);
const songsOf = (player: Player) => player.tracks.map(track => track.totalSamples / 1000);

test('the next song can be changed when it is already lined up, without a gap or a pause', async () => {
  for (const [change, expected] of [
    [(p: Player) => p.move(1, 2), [['a', 0], ['c', 45], ['b', 90]]],
    [(p: Player) => p.remove(1), [['a', 0], ['c', 45]]],
    [(p: Player) => p.move(2, 0), [['a', 0], ['b', 45]]],
    [(p: Player) => p.move(0, 1), [['a', 0], ['c', 45]]],
  ] as const) {
    started = []; now = 0;
    const { player, states } = await open(playlist), tracks: unknown[] = [];
    player.on('track', event => tracks.push(event));
    await pass(1000);
    player.play();
    await pass(44_000);
    assert.ok(started.some(s => s.song === 'b'), 'b was lined up');
    const { position } = player;
    change(player);
    assert.equal(player.position, position);
    assert.deepEqual([player.state, tracks.length], ['playing', 0], 'the current song only moved');
    assert.equal(player.duration, 45_000);
    await pass(65_000);
    assert.deepEqual(heard(), expected);
    assert.ok(!states.includes('buffering'));
    player.close();
  }
});

test('adding a song near the end plays it without a gap, and leaves what was lined up alone', async () => {
  const { player, states } = await open(['a/manifest.json']);
  let changed = 0;
  player.on('playlist', () => changed++);
  await pass(1000);
  player.play();
  await pass(43_000);
  void player.add('b/manifest.json');
  await pass(200);
  void player.add(['c/manifest.json', 'd/manifest.json']);
  await pass(17_500);
  assert.deepEqual(songsOf(player), [45, 15, 45, 45]);
  assert.equal(changed, 2);
  assert.deepEqual(heard(), [['a', 0], ['b', 45], ['c', 60]]);
  assert.equal(started.filter(s => s.song === 'b' && s.chunk === 0).length, 1, 'lined up once');
  assert.deepEqual(states, ['playing']);
});

test('removing the current song goes on with the next, or with the one before at the end', async () => {
  const { player, states } = await open(playlist), tracks: unknown[] = [];
  player.on('track', event => tracks.push(event));
  await pass(1000);
  player.play();
  await pass(5000);
  player.remove(0);
  await pass(100);
  assert.deepEqual([songsOf(player), player.track, player.state], [[15, 45], 0, 'playing']);
  assert.ok(started.some(s => s.song === 'b' && s.at < now / 1000));
  player.select(1);
  await pass(1000);
  player.remove(1);
  await pass(100);
  assert.deepEqual([songsOf(player), player.track, player.state], [[15], 0, 'playing']);
  assert.ok(player.position < 200);
  assert.ok(!states.includes('paused'));
  assert.deepEqual(tracks, [{ from: -1, to: 0 }, { from: 0, to: 1 }, { from: -1, to: 0 }]);
});

test('an app can remove every song once it has played, whatever made it change', async () => {
  const { player } = await open(['a/manifest.json', 'b/manifest.json', 'c/manifest.json', 'b/manifest.json']);
  player.on('track', ({ from }) => { if (from >= 0) player.remove(from); });
  await pass(1000);
  player.seek(44_000);
  player.play();
  await pass(2000); // plays on into the next
  assert.deepEqual([songsOf(player), player.track, player.state], [[15, 45, 15], 0, 'playing']);
  player.next();
  assert.deepEqual([songsOf(player), player.track], [[45, 15], 0]);
  player.remove(0);
  assert.deepEqual([songsOf(player), player.track], [[15], 0], 'only the one that was asked for');
  void player.setPlaylist(['a/manifest.json', 'b/manifest.json']);
  await pass(100);
  assert.deepEqual([songsOf(player), player.track], [[45, 15], 0]);
});

test('a new playlist stops the sound, and forgets the old songs', async () => {
  const { player } = await open(playlist);
  await pass(1000);
  player.play();
  await pass(16_000);
  player.next();
  await pass(1000);
  void player.setPlaylist(['d/manifest.json', 'b/manifest.json']);
  await pass(100);
  assert.deepEqual([songsOf(player), player.track, player.state, player.position], [[45, 15], 0, 'paused', 0]);
  assert.ok(started.filter(s => s.at + 10 > now / 1000).every(s => s.stopped !== undefined));
  files = [];
  await pass(1000);
  player.play();
  await pass(1000);
  assert.deepEqual([started.at(-1)!.song, player.state], ['d', 'playing']);
  assert.ok(files.every(file => file[0] === 'd' || file[0] === 'b'));
});

test('a song whose manifest can\'t be loaded changes nothing, and songs are added in the order you asked', async () => {
  const { player } = await open(['a/manifest.json']);
  await pass(1000);
  player.play();
  absent.add('manifest.json');
  await assert.rejects(player.add('b/manifest.json'), /404/);
  await assert.rejects(player.setPlaylist('b/manifest.json'), /404/);
  assert.deepEqual([songsOf(player), player.state], [[45], 'playing']);
  absent.clear();
  held.set('b/manifest.json', () => {});
  const adding = [player.add('b/manifest.json'), player.add('c/manifest.json')];
  await pass(100);
  assert.equal(player.tracks.length, 1, 'c waits for b');
  held.get('b/manifest.json')!();
  await Promise.all(adding);
  assert.deepEqual(songsOf(player), [45, 15, 45]);
  for (const [from, to] of [[0, 3], [-1, 0], [1, 1]] as const) player.move(from, to);
  player.remove(3);
  assert.deepEqual(songsOf(player), [45, 15, 45]);
  const late = player.add('d/manifest.json');
  player.close();
  await late;
  assert.equal(player.tracks.length, 3);
});

test('playlist changes while paused, winding or buffering leave the current song as it is', async () => {
  const { player } = await open(playlist);
  await pass(1000);
  player.select(1);
  player.seek(7000);
  player.move(1, 0);
  player.remove(2);
  assert.deepEqual([songsOf(player), player.track, player.state, player.position], [[15, 45], 0, 'paused', 7000]);
  player.wind(4);
  await pass(500);
  player.move(0, 1);
  assert.deepEqual([player.track, player.state], [1, 'winding']);
  assert.ok(Math.abs(player.position - 9000) < 1);
  player.wind(0);

  held.set('e/2.mp3', () => {});
  void player.setPlaylist(['e/manifest.json', 'b/manifest.json']);
  await pass(1000);
  player.seek(22_000);
  player.play();
  await pass(100);
  player.move(0, 1);
  assert.deepEqual([player.track, player.state, player.position], [1, 'buffering', 22_000]);
  held.get('e/2.mp3')!();
  await pass(100);
  assert.equal(player.state, 'playing');
});

test('the playlist can become empty, and playing it is an error', async () => {
  for (const empty of [(p: Player) => p.remove(0), (p: Player) => p.setPlaylist([])]) {
    const { player, states } = await open(['a/manifest.json']), errors: unknown[] = [], tracks: unknown[] = [];
    player.on('error', error => errors.push(error));
    player.on('track', event => tracks.push(event));
    await pass(1000);
    player.play();
    await pass(1000);
    void empty(player);
    await pass(100);
    assert.ok(started.every(s => s.stopped !== undefined), 'silent');
    const nothing = () => assert.deepEqual([player.tracks, player.track, player.manifest, player.duration, player.position, player.state], [[], -1, undefined, 0, 0, 'paused']);
    nothing();
    assert.deepEqual(tracks, [{ from: -1, to: -1 }]);
    files = []; started = [];
    player.play();
    assert.match(String(errors), /nothing to play/);
    player.seek(1000); player.wind(4); player.wind(0); player.scrub(1000); player.pause();
    player.next(); player.previous(); player.select(0); player.remove(0); player.move(0, 1);
    await player.add([]);
    await pass(5000);
    nothing();
    assert.deepEqual([errors.length, files, started], [1, [], []]);

    // It is as good as new.
    void player.add(['c/manifest.json', 'b/manifest.json']);
    await pass(1000);
    assert.deepEqual([songsOf(player), player.track, player.state, player.position], [[45, 15], 0, 'paused', 0]);
    assert.deepEqual(tracks.slice(1), [{ from: -1, to: 0 }]);
    player.play();
    await pass(1000);
    assert.deepEqual([player.state, started[0]!.song], ['playing', 'c']);
    assert.ok(states.every(state => state === 'playing' || state === 'paused'));
    player.close();
    started = [];
  }
});

test('a player can be opened without songs, and closed again', async () => {
  const logged = mock.method(console, 'error', () => {}).mock;
  rate = 48000;
  const player = await Player.open(newContext(48000));
  assert.deepEqual([player.track, player.duration], [-1, 0]);
  player.play();
  assert.deepEqual([player.state, logged.callCount()], ['paused', 1]);
  assert.match(String(logged.calls[0]!.arguments[1]), /nothing to play/);
  void player.setPlaylist('a/manifest.json');
  await pass(1000);
  player.play();
  await pass(100);
  assert.deepEqual([player.track, player.state], [0, 'playing']);
  rate = 44100;
  await assert.rejects(player.add('b/manifest.json'), /sample rate is 44100/);
  assert.equal(player.state, 'playing');
  player.close();
  (await Player.open(newContext(), [])).close();
});

// --- A bad connection

const everything = () => new Set(manifest.chunks.map((_, n) => `${n}.mp3`));

test('what is needed now has the connection to itself', async () => {
  held.set('0.mp3', () => {});
  const { player } = await open();
  await pass(1000);
  assert.deepEqual(files, ['song0']);
  held.set('4.mp3', () => {});
  player.seek(42_000);
  await pass(1000);
  assert.deepEqual(files, ['song0', 'song4'], 'also after a seek');
});

test('a download that stalls is started again', async () => {
  held.set('0.mp3', () => {});
  const { player, states } = await open(), errors: unknown[] = [];
  player.on('error', error => errors.push(error));
  player.play();
  await pass(9000);
  assert.equal(times('0.mp3'), 1, 'it may only be slow');
  held.clear();
  await pass(3000);
  assert.deepEqual([times('0.mp3'), states, errors], [2, ['buffering', 'playing'], []]);
});

test('a background download that stalls doesn\'t hold up the rest for good', async () => {
  held.set('3.mp3', () => {});
  await open();
  await pass(11_500);
  assert.equal(times('4.mp3'), 1);
  held.clear();
  await pass(3000);
  assert.equal(times('3.mp3'), 2);
});

test('an error that passes only makes it wait, and it goes on by itself', async () => {
  broken.add('4.mp3');
  const { player, states } = await open(), errors: unknown[] = [];
  player.on('error', error => errors.push(error));
  player.seek(42_000);
  player.play();
  await pass(500);
  broken.clear();
  await pass(1000);
  assert.deepEqual([states, errors], [['buffering', 'playing'], []]);
  assert.deepEqual([started[0]!.chunk, started[0]!.offset], [4, 2], 'from the same place');
});

test('a long time without a connection: it keeps trying at a gentle pace, and goes on once it is back', async () => {
  broken = everything();
  const { player, states } = await open();
  player.play();
  await pass(10 * 60_000);
  assert.deepEqual(states, ['buffering']);
  const tries = askedAt.filter((_, n) => asked[n] === '0.mp3'), waits = tries.slice(1).map((at, n) => Math.round((at - tries[n]!) / 1000));
  assert.deepEqual(waits.slice(-3), [30, 30, 30]);
  assert.ok(waits.length > 18 && waits.length < 28, `${waits}`);
  assert.ok(asked.length < 110, `${asked.length} requests in ten minutes`);
  broken.clear();
  await pass(31_000);
  assert.deepEqual(states, ['buffering', 'playing']);
});

test('play, or being back online, tries again right away', async () => {
  const browser = new EventTarget(), names = ['addEventListener', 'removeEventListener'] as const;
  for (const name of names) Object.assign(globalThis, { [name]: browser[name].bind(browser) });
  try {
    for (const act of [(player: Player) => player.play(), () => browser.dispatchEvent(new Event('online'))]) {
      broken = everything();
      const { player } = await open();
      player.play();
      await pass(100_000);
      broken.clear();
      act(player);
      await pass(100);
      assert.equal(player.state, 'playing');
      player.close();
    }
  } finally { for (const name of names) Reflect.deleteProperty(globalThis, name); }
});

test('dragging without a connection doesn\'t ask on every move', async () => {
  broken = everything();
  const { player } = await open();
  player.play();
  await pass(1000);
  asked = [];
  for (let n = 0; n < 200; n++) { player.seek(n); await pass(25); }
  assert.ok(times('0.mp3') <= 11, `${times('0.mp3')} times in 5 seconds`);
});

test('leaves the server alone for as long as it asks', async () => {
  broken = everything();
  retryAfter = '60';
  await open();
  await pass(59_000);
  assert.deepEqual(asked, ['manifest.json', '0.mp3']);
  broken.clear();
  await pass(3000);
  assert.deepEqual([...new Set(files)].length, 5);
});

test('a file that was cut off, or is a login page, is never played and is replaced by itself', async () => {
  cut = everything();
  const { player } = await open('manifest.json', { diskMB: 0 });
  player.play();
  await pass(10_000);
  assert.deepEqual([player.state, started.length], ['buffering', 0]);
  const { length } = asked;
  cut.clear();
  await pass(12_000);
  assert.equal(player.state, 'playing');
  assert.deepEqual(new Set(asked.slice(length)), everything(), 'before they are needed');
  assert.deepEqual([caches[1], caches[length]], ['default', 'reload'], 'not from the browser\'s own cache');
});

test('manifests are tried a few times, and one that never comes doesn\'t block the playlist for good', async () => {
  broken.add('manifest.json');
  const opening = open('a/manifest.json');
  await pass(500);
  broken.clear();
  await pass(1000);
  const { player } = await opening;
  held.set('b/manifest.json', () => {});
  let failure: unknown;
  const adding = player.add('b/manifest.json').catch(error => { failure = error; }), next = player.add('c/manifest.json');
  await pass(50_000);
  await adding;
  assert.match(String(failure), /No data for 10 seconds from b\/manifest\.json/);
  await next;
  assert.deepEqual(songsOf(player), [45, 45]);
  // Closing doesn't wait for it, and isn't an error.
  const late = player.add('b/manifest.json');
  player.close();
  await late;
});

test('a manifest that is refused, or not to be had soon, is reported at once', async () => {
  broken.add('manifest.json');
  retryAfter = '60';
  await assert.rejects(open(), /500 for/);
  assert.equal(asked.length, 1);
});

test('says once why it is waiting, and again the next time', async () => {
  const logged = mock.method(console, 'warn', () => {}).mock, theirs = globalThis.fetch;
  let mistake = true;
  const { player } = await open('http://x/song/manifest.json', { fetch: async (url, options) => {
    if (mistake && String(url).endsWith('.mp3')) throw new TypeError('a mistake in the app');
    return theirs(url, options);
  } });
  await pass(5000);
  assert.equal(logged.callCount(), 0, 'nobody is waiting for it');
  player.play();
  await pass(60_000);
  assert.equal(logged.callCount(), 1);
  assert.match(String(logged.calls[0]!.arguments[1]), /a mistake in the app/);
  mistake = false;
  await pass(31_000);
  assert.equal(player.state, 'playing');
  player.pause();
  mistake = true;
  void player.setPlaylist('http://x/b/manifest.json');
  await pass(100);
  player.play();
  await pass(10_000);
  assert.equal(logged.callCount(), 2);
});

// --- A hidden tab

test('plays on without a gap when timers are held back, from one song into the next', async () => {
  const { player, states } = await open(playlist);
  await pass(1000);
  player.play();
  asleep = true;
  await pass(107_000);
  const sounds = started.map(s => [s.song, s.chunk]);
  assert.deepEqual(sounds, [['a', 0], ['a', 1], ['a', 2], ['a', 3], ['a', 4], ['b', 0], ['b', 1], ['c', 0], ['c', 1], ['c', 2], ['c', 3], ['c', 4]]);
  assert.deepEqual(states, ['playing', 'paused']);
  assert.deepEqual([player.track, player.position], [2, player.duration]);
  assert.ok(beats.every(beat => !beat.source.onended), 'no beat while it stands still');
});

test('notices a stall and tries again when timers are held back', async () => {
  held.set('0.mp3', () => {});
  const { player } = await open();
  player.play();
  asleep = true;
  await pass(9000);
  held.clear();
  broken = everything();
  await pass(3000);
  assert.equal(times('0.mp3'), 2);
  await pass(120_000);
  const tries = askedAt.filter((_, n) => asked[n] === '0.mp3');
  assert.ok(tries.at(-1)! - tries.at(-2)! <= 31_000);
  broken.clear();
  await pass(31_000);
  assert.equal(player.state, 'playing');
});

test('tries again right away when the tab is shown', async () => {
  const page = Object.assign(new EventTarget(), { hidden: true });
  Object.assign(globalThis, { document: page });
  try {
    broken = everything();
    const { player } = await open();
    player.play();
    await pass(100_000);
    broken.clear();
    const { length } = asked;
    page.dispatchEvent(new Event('visibilitychange'));
    await pass(50);
    assert.equal(asked.length, length, 'not when it is hidden');
    page.hidden = false;
    page.dispatchEvent(new Event('visibilitychange'));
    await pass(50);
    assert.equal(player.state, 'playing');
    player.close();
  } finally { Reflect.deleteProperty(globalThis, 'document'); }
});

test('finds the MP3 next to the manifest, or wherever it says it is', async () => {
  const manifest = decodeManifest(new TextDecoder().decode(await (await globalThis.fetch('manifest.json')).arrayBuffer()));
  const page = globalThis.document;
  Object.assign(globalThis, { document: Object.assign(new EventTarget(), { baseURI: 'https://app.example/repo/page/' }) });
  try {
    for (const [address, file, expected] of [
      ['../songs/1/manifest.json', '0.mp3', 'https://app.example/repo/songs/1/0.mp3'],
      ['/songs/1/manifest.json?token=x', '0.mp3', 'https://app.example/songs/1/0.mp3'],
      ['songs/1.json', '../audio/0.mp3', 'https://app.example/repo/page/audio/0.mp3'],
      ['songs/1.json', 'https://cdn.example/0.mp3', 'https://cdn.example/0.mp3'],
      ['https://cdn.example/1/manifest.json', '0.mp3', 'https://cdn.example/1/0.mp3'],
    ] as const) {
      const asked: string[] = [];
      // Responses made by the app, which have no address.
      const own = async (url: unknown) => { asked.push(String(url)); return Response.json(encodeManifest({ ...manifest, file })); };
      const player = await Player.open(new FakeContext({ sampleRate: RATE }) as unknown as AudioContext, address, { diskMB: 0, fetch: own as typeof fetch });
      await pass(100);
      player.close();
      assert.deepEqual(asked.slice(0, 2), [address, expected]);
    }
  } finally {
    Object.assign(globalThis, { document: page });
  }
});

for (const [browser, click, late] of [['Chromium', 4105, 0], ['WebKit', 3576, 529]] as const) test(`plays the parts of an MP3 without a gap, with what ${browser} leaves out of each`, async () => {
  const song: Manifest = {
    version: 5, sampleRate: RATE, fileRate: RATE, channels: 1, totalSamples: 12_000, chunkSamples: 5000, file: 'a%20song.mp3', sha256: '',
    // The first has only the padding of the MP3 before it, and the others as much as they need.
    chunks: [600, 1000, 1300].map((skip, n) => ({ time: n * 5, from: 50 + n * 10, bytes: 15, skip, samples: 6500 })),
  };
  const parts: unknown[] = [], context = newContext();
  Object.assign(context, { decodeAudioData: async (data: ArrayBuffer) => {
    // The MP3 that the player has in itself, to find out what the browser does.
    if (data.byteLength > 100) return { sampleRate: 48000, getChannelData: () => Float32Array.from({ length: 6912 }, (_, i) => i === click ? -.2 : .01) };
    return { song: 'mp3', chunk: new Uint8Array(data)[0], sampleRate: RATE, length: 6500 };
  } });
  const player = await Player.open(context, 'http://x/manifest.json', { diskMB: 0, fetch: (async (url: URL | string, init?: RequestInit) => {
    if (String(url).endsWith('.json')) return Response.json(encodeManifest(song));
    const range = new Headers(init?.headers).get('range')!, from = Number(/\d+/.exec(range)![0]);
    parts.push([String(url), range]);
    return new Response(new Uint8Array(15).fill((from - 50) / 10), { status: 206 });
  }) as typeof fetch });
  players.push(player);
  await pass(100);
  player.play();
  await pass(13_000);
  assert.deepEqual(parts.sort(), [50, 60, 70].map(from => ['http://x/a%20song.mp3', `bytes=${from}-${from + 14}`]));
  assert.deepEqual(started.map(({ chunk, at, offset }) => [chunk, Math.round((at - started[0]!.at) * RATE), Math.round(offset * RATE) + OVERLAP]),
    [[0, 0, 600 - late], [1, 5000, 1000 - late], [2, 10_000, 1300 - late]]);
  assert.equal(player.position, 12_000);
});

test('says that a song from an older version has to be prepared again', async () => {
  const old = (async () => new Response(JSON.stringify({ ...manifest, version: 4 }))) as typeof fetch;
  await assert.rejects(Player.open(newContext(), 'http://x/manifest.json', { fetch: old }), /version 4 .*prepared again/);
});

// --- Speed

/** What was made at another speed. */
const blocks = () => started.filter(({ song }) => song === 'stretched');

test('plays at another speed, on into the next song, and pauses at the end', async () => {
  for (const speed of [.25, .7, 1.5, 4]) {
    started = []; reads = [];
    const { player, states } = await open(['b/manifest.json', 'a/manifest.json']);
    const tracks: number[] = [];
    player.on('track', ({ to }) => tracks.push(to));
    player.speed = speed;
    await pass(500);
    player.seek(12_000);
    player.play();
    await pass(2000);
    assert.ok(Math.abs(player.position + (player.track ? 15_000 : 0) - 12_000 - 1980 * speed) < 60, `${player.position} at ${speed}`);
    player.select(0);
    player.seek(12_000);
    started = [];
    await pass(3000 / speed + 100);
    assert.equal(player.track, 1, `the next song at ${speed}`);
    assert.ok(player.position < 200 * speed, `${player.position} into the next song`);
    assert.ok(blocks().length > 3);
    blocks().forEach(({ at }, n, all) => assert.ok(!n || Math.abs(at - all[n - 1]!.at - all[n - 1]!.length) < 1e-6, `block ${n} starts where the one before ends`));
    assert.ok(reads.includes('b1') && reads.includes('a0'));
    player.seek(44_000);
    await pass(1000 / speed + 200);
    assert.deepEqual([player.state, player.position], ['paused', player.duration]);
    assert.deepEqual(states.filter(state => state !== 'buffering').slice(-1), ['paused']);
    player.close();
  }
});

test('the speed can change at any time, and stays in reach', async () => {
  const { player, states } = await open();
  assert.equal(player.speed, 1);
  player.speed = 100;
  assert.equal(player.speed, 4);
  player.speed = 0;
  assert.equal(player.speed, .25);
  player.speed = NaN;
  assert.equal(player.speed, .25);
  player.speed = 1;
  await pass(500);
  assert.deepEqual(states, [], 'it doesn\'t start by itself');
  player.play();
  await pass(1000);
  const from = player.position;
  player.speed = 2;
  assert.ok(Math.abs(player.position - from) <= 1, 'stays where it is');
  await pass(1000);
  assert.ok(Math.abs(player.position - from - 1960) < 60, `${player.position - from}`);
  player.speed = 1;
  assert.equal(started.at(-1)!.song, 'song', 'plays the chunks themselves again');
  player.pause();
  player.speed = 3;
  assert.deepEqual(states, ['playing', 'paused']);
});

test('at another speed it waits for a chunk that is late, also when it is very close to it', async () => {
  held.set('3.mp3', () => {});
  const { player, states } = await open();
  player.speed = 2;
  await pass(500);
  player.play();
  await pass(16_000);
  assert.deepEqual(states, ['playing', 'buffering']);
  assert.ok(player.position > 29_900 && player.position <= 30_000, `${player.position}`);
  held.get('3.mp3')!();
  await pass(500);
  assert.deepEqual(states, ['playing', 'buffering', 'playing']);
  assert.ok(player.position > 30_000);
});

test('at another speed a missing chunk fails once, and with hardly any memory it still plays through', async () => {
  absent.add('3.mp3');
  const { player, states } = await open(), errors: unknown[] = [];
  player.on('error', error => errors.push(error));
  player.speed = 4;
  await pass(500);
  player.play();
  await pass(9000);
  assert.deepEqual([states, errors.length], [['playing', 'buffering', 'failed'], 1]);

  absent.clear();
  const small = await open(['a/manifest.json', 'b/manifest.json'], { memoryMB: 0 });
  small.player.speed = 4;
  await pass(500);
  small.player.play();
  await pass(16_000);
  assert.deepEqual([small.player.state, small.player.track, small.player.position], ['paused', 1, 15_000]);
  assert.ok(!small.states.includes('failed'));
});

test('at another speed the next song can change when it is already lined up', async () => {
  const { player, states } = await open(['b/manifest.json', 'a/manifest.json', 'tiny/manifest.json']);
  player.speed = 2;
  await pass(500);
  player.seek(12_000);
  player.play();
  await pass(500);
  const before = player.position;
  reads = [];
  player.move(2, 1);
  assert.ok(Math.abs(player.position - before) <= 1);
  await pass(1500);
  assert.ok(reads.includes('tiny0') && !reads.includes('a0'), `${reads}`);
  assert.deepEqual([player.track, player.manifest!.totalSamples], [1, 30_000]);
  assert.deepEqual(states, ['playing']);
});

test('at another speed it plays on when timers are held back', async () => {
  const { player, states } = await open(['b/manifest.json', 'a/manifest.json']);
  player.speed = 4;
  await pass(500);
  player.play();
  asleep = true;
  await pass(8000);
  assert.deepEqual([states, player.track], [['playing'], 1]);
});

test('a listener that pauses at the next song is not overruled by a new speed', async () => {
  const { player } = await open(['b/manifest.json', 'a/manifest.json']);
  player.on('track', () => player.pause());
  await pass(500);
  player.seek(14_900);
  player.play();
  await pass(100);
  now += 40; // The next song is heard, but no timer has gone off yet.
  player.speed = 2;
  assert.deepEqual([player.track, player.state, player.speed], [1, 'paused', 2]);
});
