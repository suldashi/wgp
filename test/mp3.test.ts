import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { BITRATES } from '../src/mp3.ts';
import { openSongFile } from '../src/serve.ts';
import { type PrepareOptions, prepareSong } from '../src/transcode.ts';

let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'wgp-mp3-')); });
after(() => rm(dir, { recursive: true, force: true }));

/** Doesn't block, so that tests can run at the same time. */
const ffmpeg = async (...args: string[]) => (await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1e9, encoding: 'buffer' })).stdout;
/** Noise and a rising tone, so that no two places are alike. */
async function make(name: string, rate: number, channels: number, ...args: string[]) {
  const path = join(dir, name);
  await ffmpeg('-f', 'lavfi', '-i', `aevalsrc='0.3*sin(2*PI*(200*t+40*t*t))+0.1*(random(0)-0.5)':s=${rate}:d=17.3`, '-ac', `${channels}`, ...args, path);
  return path;
}
/** One channel, decoded on its own. */
async function decode(path: string, channels: number) {
  const data = new Uint8Array(await ffmpeg('-flags2', '+skip_manual', '-i', path, '-f', 'f32le', '-')), all = new Float32Array(data.buffer);
  return all.filter((_, i) => i % channels === 0);
}

/** Prepares an MP3 in a folder of its own. */
async function prepare(data: Buffer, options: PrepareOptions = {}) {
  const folder = await mkdtemp(join(dir, 'song-')), original = join(folder, 'original');
  await writeFile(original, data);
  const made = await prepareSong(original, folder, options);
  assert.deepEqual(await readFile(original), data, 'the original stays as it is');
  const song = await readFile(join(folder, 'song.mp3'));
  assert.equal(made.manifest.sha256, createHash('sha256').update(song).digest('hex'));
  return { ...made, folder, song };
}

/** Decodes the bytes of every chunk on their own, and compares them with that part of the whole song. Only if the MP3 is at the player's rate. */
async function checkChunks({ manifest: { chunks, channels, totalSamples, chunkSamples }, folder, song }: Pick<Awaited<ReturnType<typeof prepare>>, 'manifest' | 'folder' | 'song'>) {
  const whole = await decode(join(folder, 'song.mp3'), channels), before = chunks[0]!.skip;
  for (const [n, { from, bytes, skip, samples }] of chunks.entries()) {
    const data = song.subarray(from, from + bytes), path = join(folder, `part${n}.mp3`);
    assert.equal(data.length, bytes);
    await writeFile(path, data);
    const part = await decode(path, channels), length = Math.min(chunkSamples, totalSamples - n * chunkSamples);
    assert.equal(part.length, samples);
    let off = 0;
    for (let i = 0; i < length; i++) off = Math.max(off, Math.abs(part[skip + i]! - whole[before + n * chunkSamples + i]!));
    assert.ok(off < 1e-6, `chunk ${n} differs by ${off}`);
  }
}

describe('the bytes of every chunk decode to its part of the song', { concurrency: 4 }, () => {
  for (const [what, rate, channels, args] of [
    ['constant bitrate', 48000, 2, ['-b:a', '128k']],
    ['the highest bitrate', 44100, 2, ['-b:a', '320k']],
    ['the lowest bitrate, where frames borrow from many before', 48000, 1, ['-b:a', '32k']],
    ['the lowest bitrate in stereo', 44100, 2, ['-b:a', '32k']],
    ['variable bitrate', 44100, 2, ['-q:a', '0']],
    ['middle variable bitrate', 48000, 2, ['-q:a', '4']],
    ['low variable bitrate', 48000, 1, ['-q:a', '7']],
    ['the lowest variable bitrate', 44100, 2, ['-q:a', '9']],
    ['average bitrate', 48000, 2, ['-abr', '1', '-b:a', '150k']],
    ['another rate', 32000, 2, ['-b:a', '96k']],
    ['nothing that says how much silence was added', 48000, 2, ['-b:a', '128k', '-write_xing', '0']],
  ] as const) test(what, async () => {
    const path = await make(`${what.replace(/\W/g, '')}.mp3`, rate, channels, ...args);
    // At the MP3's own rate if that is possible, so that the samples can be compared.
    const { manifest, reencoded, folder, song } = await prepare(await readFile(path), { bitrate: 320, sampleRate: rate === 44100 ? 44100 : 48000 });
    const { chunks, totalSamples } = manifest;
    assert.deepEqual([reencoded, manifest.file, manifest.fileRate, manifest.channels], [false, 'song.mp3', rate, channels]);
    const added = args.includes('-write_xing' as never) ? .06 : 1e-4;
    assert.ok(Math.abs(totalSamples / manifest.sampleRate - 17.3) < added, `${totalSamples / manifest.sampleRate} seconds`);
    assert.deepEqual(chunks.map(chunk => chunk.time), [0, 5, 10, 15]);

    if (rate === manifest.sampleRate) await checkChunks({ manifest, folder, song });
  });
});

describe('every bitrate works', { concurrency: 4 }, () => {
  const SECONDS = 11.3, all = BITRATES.slice(1);
  for (const [n, bitrate] of all.entries()) for (const [rate, channels] of [[48000, 2], [44100, 1]] as const) test(`${bitrate} kbit/s, ${rate}, ${channels === 1 ? 'mono' : 'stereo'}`, async () => {
    const name = `${bitrate}-${rate}`, options = { sampleRate: rate, bitrate }, length = ['-t', `${SECONDS}`];
    const encoded = await prepare(await readFile(await make(`${name}.wav`, rate, channels, ...length)), options);
    const mp3 = await readFile(await make(`${name}.mp3`, rate, channels, ...length, '-b:a', `${bitrate}k`)), copied = await prepare(mp3, options);
    assert.deepEqual([encoded.reencoded, copied.reencoded], [true, false]);
    for (const made of [encoded, copied]) {
      const { totalSamples, fileRate, chunks } = made.manifest, seconds = made.song.length * 8 / bitrate / 1000;
      assert.deepEqual([totalSamples, fileRate, chunks.length], [Math.round(SECONDS * rate), rate, 3]);
      // The rest is padding, and the 0.2 seconds of sound that encoding adds.
      assert.ok(seconds > SECONDS && seconds < SECONDS + .4, `${seconds} seconds at this bitrate`);
      await checkChunks(made);
    }
    // One step lower, and it is too high.
    if (n) assert.equal((await prepare(mp3, { ...options, bitrate: all[n - 1]! })).reencoded, true);
  });
});

test('at another rate, chunks start on whole samples', async () => {
  const { manifest: { sampleRate, fileRate, chunks, totalSamples }, song } = await prepare(await readFile(await make('rates.mp3', 44100, 1, '-b:a', '64k')));
  assert.deepEqual([sampleRate, fileRate], [48000, 44100]);
  assert.ok(Math.abs(totalSamples - 17.3 * 48000) < 2);
  for (const [n, { from, skip }] of chunks.entries()) {
    // Headroom of at least 12 frames, and at most 49 more.
    if (n) assert.ok(skip * 44100 / 48000 / 1152 >= 12 && skip * 44100 / 48000 / 1152 < 61.01, `${skip}`);
    let frames = 0;
    for (let at = 0; at < from; frames++) at += Math.floor(144 * 64000 / 44100) + (song[at + 2]! >> 1 & 1);
    assert.equal(frames % 49, 0);
    assert.equal(frames * 1152 * 48000 / 44100 + skip, chunks[0]!.skip + n * 5 * 48000);
  }
});

test('an MP3 above the bitrate is encoded again, and one below keeps its sound', async () => {
  const high = await readFile(await make('high.mp3', 44100, 2, '-b:a', '320k')), same = await readFile(await make('same.mp3', 44100, 2, '-b:a', '192k'));
  const encoded = await prepare(high), kept = await prepare(same), lower = await prepare(same, { bitrate: 96 });
  assert.deepEqual([encoded, kept, lower].map(made => made.reencoded), [true, false, true]);
  assert.deepEqual([encoded, kept, lower].map(({ manifest }) => manifest.fileRate), [48000, 44100, 48000], 'encoded at the rate of the player');
  for (const [{ song, manifest }, bitrate] of [[encoded, 192], [lower, 96]] as const) {
    assert.ok(Math.abs(song.length * 8 / 17.3 / 1000 - bitrate) < bitrate * .03);
    assert.ok(Math.abs(manifest.totalSamples - 17.3 * 48000) < 2);
  }
});

test('nothing but frames is left of an MP3, and one that is damaged is encoded again', async () => {
  const plain = await readFile(await make('plain.mp3', 48000, 2, '-b:a', '128k', '-id3v2_version', '0', '-metadata', 'title=secret'));
  const { song, manifest: { chunks, totalSamples } } = await prepare(plain);
  // Its picture holds what looks like a frame.
  const picture = Buffer.alloc(5000, plain.subarray(384, 388)), tag = Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 39, 8]), picture]);
  const empty = Buffer.alloc(0), text = (value: string) => Buffer.from(value, 'latin1');
  for (const [before, after] of [[tag, empty], [Buffer.concat([tag, tag.subarray(0, 10), Buffer.alloc(5000)]), empty], [empty, text(`TAG${'secret'.padEnd(125)}`)], [empty, Buffer.alloc(500)]] as const) {
    const made = await prepare(Buffer.concat([before, plain, after]));
    assert.equal(made.reencoded, false);
    assert.deepEqual(made.song, song);
    assert.deepEqual(made.manifest.chunks, chunks);
    assert.equal(made.manifest.totalSamples, totalSamples);
  }
  for (const word of ['secret', 'Info', 'Xing', 'ID3', 'TAG']) assert.ok(!song.includes(word), word);

  const middle = plain.length >> 1, mono = await readFile(await make('mono.mp3', 48000, 1, '-b:a', '128k', '-id3v2_version', '0'));
  const zeros = Buffer.from(plain);
  zeros.fill(255, middle + 40, middle + 300); // inside a frame
  for (const [what, data] of [
    ['between frames', Buffer.concat([plain.subarray(0, middle), text('damage'.repeat(50)), plain.subarray(middle)])],
    ['inside a frame', zeros],
    ['mono after stereo', Buffer.concat([plain, mono])],
    ['a lower rate', await readFile(await make('low.mp3', 22050, 1))],
  ] as const) {
    const made = await prepare(data);
    assert.equal(made.reencoded, true, what);
    assert.ok(made.manifest.totalSamples > 17 * 48000, what);
  }
});

test('an MP3 can be kept byte for byte, with the map pointing into it', async () => {
  const path = await make('tagged.mp3', 44100, 2, '-b:a', '320k', '-metadata', 'title=a title', '-write_id3v1', '1'), data = await readFile(path);
  const { reencoded, song, manifest } = await prepare(data, { preserveMp3: true }), stripped = await prepare(data, { bitrate: 320 });
  assert.equal(reencoded, false);
  assert.deepEqual(song, data);
  assert.ok(manifest.chunks[0]!.from > 0, 'after the tag');
  assert.deepEqual(manifest.chunks.map(({ from, ...rest }) => ({ ...rest, from: from - manifest.chunks[0]!.from })), stripped.manifest.chunks.map(({ from, ...rest }) => ({ ...rest, from })));

  const damaged = await prepare(Buffer.concat([data.subarray(0, 200_000), Buffer.from('damage'.repeat(50)), data.subarray(200_000)]), { preserveMp3: true });
  assert.equal(damaged.reencoded, true);
  assert.equal((await prepare(await readFile(await make('other.wav', 48000, 1)), { preserveMp3: true })).reencoded, true);
});

test('serves a part of a file', async () => {
  await writeFile(join(dir, 'song.mp3'), '0123456789');
  const get = async (range?: string) => {
    const { status, headers, stream } = (await openSongFile(dir, 'song.mp3', range))!;
    let body = '';
    for await (const part of stream) body += part;
    assert.equal(headers['content-length'], body.length);
    return [status, body, headers['content-range']];
  };
  assert.deepEqual(await get('bytes=2-4'), [206, '234', 'bytes 2-4/10']);
  assert.deepEqual(await get('bytes=0-0'), [206, '0', 'bytes 0-0/10']);
  assert.deepEqual(await get('bytes=8-99'), [206, '89', 'bytes 8-9/10']);
  assert.deepEqual(await get('bytes=8-'), [206, '89', 'bytes 8-9/10']);
  assert.deepEqual(await get('bytes=10-12'), [416, '', 'bytes */10']);
  for (const range of [undefined, 'bytes=-3', 'bytes=1-2,4-5', 'bytes=5-2', 'lines=1-2']) assert.deepEqual(await get(range), [200, '0123456789', undefined], range);
});
