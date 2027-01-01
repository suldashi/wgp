import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { decodeManifest } from '../src/manifest.ts';
import { BITRATES } from '../src/mp3.ts';
import { openSongFile } from '../examples/server/serve.ts';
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
  return { ...made, manifest: decodeManifest(made.manifest), folder, song };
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
    const { manifest, reencoded, folder, song } = await prepare(await readFile(path), { sampleRate: rate === 44100 ? 44100 : 48000 });
    const { chunks, totalSamples } = manifest;
    assert.deepEqual([reencoded, manifest.file, manifest.fileRate, manifest.channels], [false, 'song.mp3', rate, channels]);
    const added = args.includes('-write_xing' as never) ? .06 : 1e-4;
    assert.ok(Math.abs(totalSamples / manifest.sampleRate - 17.3) < added, `${totalSamples / manifest.sampleRate} seconds`);
    assert.deepEqual(chunks.map(chunk => chunk.time), [0, 5, 10, 15]);

    if (rate === manifest.sampleRate) await checkChunks({ manifest, folder, song });
  });
});

describe('every bitrate works', { concurrency: 4 }, () => {
  const SECONDS = 11.3;
  for (const bitrate of BITRATES.slice(1)) for (const [rate, channels] of [[48000, 2], [44100, 1]] as const) test(`${bitrate} kbit/s, ${rate}, ${channels === 1 ? 'mono' : 'stereo'}`, async () => {
    const name = `${bitrate}-${rate}`, options = { sampleRate: rate, bitrate }, length = ['-t', `${SECONDS}`];
    const encoded = await prepare(await readFile(await make(`${name}.wav`, rate, channels, ...length)), options);
    const mp3 = await readFile(await make(`${name}.mp3`, rate, channels, ...length, '-b:a', `${bitrate}k`)), copied = await prepare(mp3, { sampleRate: rate });
    const again = await prepare(mp3, { ...options, forceReencode: true });
    assert.deepEqual([encoded.reencoded, copied.reencoded, again.reencoded], [true, false, true]);
    assert.deepEqual(copied.song, mp3);
    for (const made of [encoded, copied, again]) {
      const { totalSamples, fileRate, chunks } = made.manifest, seconds = made.song.length * 8 / bitrate / 1000;
      assert.deepEqual([totalSamples, fileRate, chunks.length], [Math.round(SECONDS * rate), rate, 3]);
      // The rest is padding, and the 0.2 seconds of sound that encoding adds.
      assert.ok(seconds > SECONDS && seconds < SECONDS + .4, `${seconds} seconds at this bitrate`);
      await checkChunks(made);
    }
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
    for (let at = chunks[0]!.from; at < from; frames++) at += Math.floor(144 * 64000 / 44100) + (song[at + 2]! >> 1 & 1);
    assert.equal(frames % 49, 0);
    assert.equal(frames * 1152 * 48000 / 44100 + skip, chunks[0]!.skip + n * 5 * 48000);
  }
});

test('an MP3 is copied byte for byte, with the map pointing into it, whatever is around its frames', async () => {
  const plain = await readFile(await make('plain.mp3', 44100, 2, '-b:a', '320k', '-id3v2_version', '0')), { reencoded, song, manifest: { chunks, totalSamples } } = await prepare(plain);
  assert.equal(reencoded, false);
  assert.deepEqual(song, plain);
  // Its picture holds what looks like a frame.
  const start = chunks[0]!.from, picture = Buffer.alloc(5000, plain.subarray(start, start + 4)), tag = Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 39, 8]), picture]);
  const empty = Buffer.alloc(0), text = (value: string) => Buffer.from(value, 'latin1');
  for (const [before, after] of [[tag, empty], [Buffer.concat([tag, tag.subarray(0, 10), Buffer.alloc(5000)]), empty], [empty, text(`TAG${'title'.padEnd(125)}`)], [empty, Buffer.alloc(500)]] as const) {
    const data = Buffer.concat([before, plain, after]), made = await prepare(data);
    assert.equal(made.reencoded, false);
    assert.deepEqual(made.song, data);
    assert.deepEqual(made.manifest.chunks, chunks.map(chunk => ({ ...chunk, from: chunk.from + before.length })));
    assert.equal(made.manifest.totalSamples, totalSamples);
  }
});

test('forceReencode encodes any MP3 at the bitrate, and leaves only its sound', async () => {
  const tags = ['-metadata', 'title=secret', '-write_id3v1', '1'];
  for (const [had, options, gets] of [[320, {}, 192], [96, {}, 192], [192, { bitrate: 96 }, 96]] as const) {
    const data = await readFile(await make(`force${had}.mp3`, 44100, 2, '-b:a', `${had}k`, ...tags));
    assert.ok(data.includes('secret'));
    const { reencoded, song, manifest } = await prepare(data, { ...options, forceReencode: true });
    assert.deepEqual([reencoded, manifest.fileRate], [true, 48000], 'at the rate of the player');
    assert.ok(Math.abs(song.length * 8 / 17.3 / 1000 - gets) < gets * .03);
    assert.ok(Math.abs(manifest.totalSamples - 17.3 * 48000) < 2);
    for (const word of ['secret', 'Info', 'Xing', 'ID3', 'TAG']) assert.ok(!song.includes(word), word);
  }
});

test('an MP3 that is damaged or unusual is encoded, also without forceReencode', async () => {
  const plain = await readFile(await make('whole.mp3', 48000, 2, '-b:a', '128k', '-id3v2_version', '0'));
  const middle = plain.length >> 1, mono = await readFile(await make('mono.mp3', 48000, 1, '-b:a', '128k', '-id3v2_version', '0'));
  const zeros = Buffer.from(plain);
  zeros.fill(255, middle + 40, middle + 300); // inside a frame
  for (const [what, data] of [
    ['between frames', Buffer.concat([plain.subarray(0, middle), Buffer.from('damage'.repeat(50)), plain.subarray(middle)])],
    ['inside a frame', zeros],
    ['mono after stereo', Buffer.concat([plain, mono])],
    ['a lower rate', await readFile(await make('low.mp3', 22050, 1))],
  ] as const) {
    const made = await prepare(data);
    assert.equal(made.reencoded, true, what);
    assert.ok(made.manifest.totalSamples > 17 * 48000, what);
  }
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
