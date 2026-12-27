import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { openSongFile } from '../src/serve.ts';
import { type PrepareOptions, prepareSong } from '../src/transcode.ts';

let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'wgp-mp3-')); });
after(() => rm(dir, { recursive: true, force: true }));

const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1e9 });
/** Noise and a rising tone, so that no two places are alike. */
function make(name: string, rate: number, channels: number, ...args: string[]) {
  const path = join(dir, name);
  ffmpeg('-f', 'lavfi', '-i', `aevalsrc='0.3*sin(2*PI*(200*t+40*t*t))+0.1*(random(0)-0.5)':s=${rate}:d=17.3`, '-ac', `${channels}`, ...args, path);
  return path;
}
/** One channel, decoded on its own. */
function decode(path: string, channels: number) {
  const data = new Uint8Array(ffmpeg('-flags2', '+skip_manual', '-i', path, '-f', 'f32le', '-')), all = new Float32Array(data.buffer);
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

describe('the bytes of every chunk decode to its part of the song', { concurrency: 4 }, () => {
  for (const [what, rate, channels, args] of [
    ['constant bitrate', 48000, 2, ['-b:a', '128k']],
    ['the highest bitrate', 44100, 2, ['-b:a', '320k']],
    ['the lowest bitrate, where frames borrow from many before', 48000, 1, ['-b:a', '32k']],
    ['the lowest bitrate in stereo', 44100, 2, ['-b:a', '32k']],
    ['variable bitrate', 44100, 2, ['-q:a', '0']],
    ['low variable bitrate', 48000, 1, ['-q:a', '7']],
    ['another rate', 32000, 2, ['-b:a', '96k']],
    ['nothing that says how much silence was added', 48000, 2, ['-b:a', '128k', '-write_xing', '0']],
  ] as const) test(what, async () => {
    const path = make(`${what.replace(/\W/g, '')}.mp3`, rate, channels, ...args);
    // At the MP3's own rate if that is possible, so that the samples can be compared.
    const { manifest, reencoded, folder, song } = await prepare(await readFile(path), { bitrate: 320, sampleRate: rate === 44100 ? 44100 : 48000 });
    const { chunks, totalSamples, chunkSamples } = manifest;
    assert.deepEqual([reencoded, manifest.file, manifest.fileRate, manifest.channels], [false, 'song.mp3', rate, channels]);
    const added = args.includes('-write_xing' as never) ? .06 : 1e-4;
    assert.ok(Math.abs(totalSamples / manifest.sampleRate - 17.3) < added, `${totalSamples / manifest.sampleRate} seconds`);
    assert.deepEqual(chunks.map(chunk => chunk.time), [0, 5, 10, 15]);

    const whole = decode(join(folder, 'song.mp3'), channels), before = chunks[0]!.skip;
    for (const [n, { from, bytes, skip, samples }] of chunks.entries()) {
      const data = song.subarray(from, from + bytes), path = join(folder, `part${n}.mp3`);
      assert.equal(data.length, bytes);
      if (rate !== manifest.sampleRate) continue;
      await writeFile(path, data);
      const part = decode(path, channels), length = Math.min(chunkSamples, totalSamples - n * chunkSamples);
      assert.equal(part.length, samples);
      let off = 0;
      for (let i = 0; i < length; i++) off = Math.max(off, Math.abs(part[skip + i]! - whole[before + n * chunkSamples + i]!));
      assert.ok(off < 1e-6, `chunk ${n} differs by ${off}`);
    }
  });
});

test('at another rate, chunks start on whole samples', async () => {
  const { manifest: { sampleRate, fileRate, chunks, totalSamples }, song } = await prepare(await readFile(make('rates.mp3', 44100, 1, '-b:a', '64k')));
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
  const high = await readFile(make('high.mp3', 44100, 2, '-b:a', '320k')), same = await readFile(make('same.mp3', 44100, 2, '-b:a', '160k'));
  const encoded = await prepare(high), kept = await prepare(same), lower = await prepare(same, { bitrate: 96 });
  assert.deepEqual([encoded, kept, lower].map(made => made.reencoded), [true, false, true]);
  assert.deepEqual([encoded, kept, lower].map(({ manifest }) => manifest.fileRate), [48000, 44100, 48000], 'encoded at the rate of the player');
  for (const [{ song, manifest }, bitrate] of [[encoded, 160], [lower, 96]] as const) {
    assert.ok(Math.abs(song.length * 8 / 17.3 / 1000 - bitrate) < bitrate * .03);
    assert.ok(Math.abs(manifest.totalSamples - 17.3 * 48000) < 2);
  }
});

test('nothing but frames is left of an MP3, and one that is damaged is encoded again', async () => {
  const plain = await readFile(make('plain.mp3', 48000, 2, '-b:a', '128k', '-id3v2_version', '0', '-metadata', 'title=secret'));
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

  const middle = plain.length >> 1, mono = await readFile(make('mono.mp3', 48000, 1, '-b:a', '128k', '-id3v2_version', '0'));
  const zeros = Buffer.from(plain);
  zeros.fill(255, middle + 40, middle + 300); // inside a frame
  for (const [what, data] of [
    ['between frames', Buffer.concat([plain.subarray(0, middle), text('damage'.repeat(50)), plain.subarray(middle)])],
    ['inside a frame', zeros],
    ['mono after stereo', Buffer.concat([plain, mono])],
    ['a lower rate', await readFile(make('low.mp3', 22050, 1))],
  ] as const) {
    const made = await prepare(data);
    assert.equal(made.reencoded, true, what);
    assert.ok(made.manifest.totalSamples > 17 * 48000, what);
  }
});

test('an MP3 can be kept byte for byte, with the map pointing into it', async () => {
  const path = make('tagged.mp3', 44100, 2, '-b:a', '320k', '-metadata', 'title=a title', '-write_id3v1', '1'), data = await readFile(path);
  const { reencoded, song, manifest } = await prepare(data, { preserveMp3: true }), stripped = await prepare(data, { bitrate: 320 });
  assert.equal(reencoded, false);
  assert.deepEqual(song, data);
  assert.ok(manifest.chunks[0]!.from > 0, 'after the tag');
  assert.deepEqual(manifest.chunks.map(({ from, ...rest }) => ({ ...rest, from: from - manifest.chunks[0]!.from })), stripped.manifest.chunks.map(({ from, ...rest }) => ({ ...rest, from })));

  const damaged = await prepare(Buffer.concat([data.subarray(0, 200_000), Buffer.from('damage'.repeat(50)), data.subarray(200_000)]), { preserveMp3: true });
  assert.equal(damaged.reencoded, true);
  assert.equal((await prepare(await readFile(make('other.wav', 48000, 1)), { preserveMp3: true })).reencoded, true);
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
