import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openSongFile } from '../src/serve.ts';
import { makeChunks } from '../src/transcode.ts';

const RATE = 48000;

for (const [RATE, chunkSeconds] of [[48000, undefined], [44100, undefined], [44100, 7.3]] as const) test(`chunks put back together are the song, with nothing lost or moved, at ${RATE}, ${chunkSeconds ?? 'the usual 10'} seconds each`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-chunks-'));
  try {
    // Different tones left and right. The length is not a whole number of chunks or waveform points.
    const total = RATE * 23 + 77, song = new Float32Array(total * 2);
    for (let i = 0; i < total; i++) {
      song[i * 2] = .5 * Math.sin(2 * Math.PI * 440 * i / RATE);
      song[i * 2 + 1] = .25 * Math.sin(2 * Math.PI * 1000 * i / RATE);
    }
    const raw = join(dir, 'song.raw'), source = join(dir, 'song.wav');
    await writeFile(raw, song);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'f32le', '-ar', `${RATE}`, '-ac', '2', '-i', raw, '-c:a', 'pcm_f32le', source]);

    const manifest = await makeChunks(source, 'wav', 2, dir, { waveform: true, sampleRate: RATE, chunkSeconds }), waveform = manifest.waveform!;
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')), manifest);
    assert.deepEqual([manifest.sampleRate, manifest.totalSamples], [RATE, total]);
    assert.ok(Math.abs(manifest.chunkSamples / RATE - (chunkSeconds ?? 10)) < .003);
    assert.equal(manifest.chunkSamples % waveform.samplesPerPoint, 0, 'or the points would drift');
    assert.deepEqual(manifest.chunks.map(chunk => chunk.file), Array.from({ length: chunkSeconds ? 4 : 3 }, (_, n) => `${n}.mp3`));
    for (const { file, bytes, sha256 } of manifest.chunks) {
      const data = await readFile(join(dir, file));
      assert.deepEqual([bytes, sha256], [data.length, createHash('sha256').update(data).digest('hex')]);
    }

    // The average difference from the song, once made as loud: the encoder turns everything down by the same 5%.
    // Compression alone gives under 0.003, and one sample off gives 0.02.
    const off = new Float64Array(total);
    const average = (from: number, to: number) => Math.sqrt(off.subarray(from, to).reduce((sum, v) => sum + v, 0) / (to - from));
    manifest.chunks.forEach(({ file: name }, n) => {
      const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, name), '-f', 'f32le', '-'], { maxBuffer: 1e8 });
      const start = n * manifest.chunkSamples, length = Math.min(manifest.chunkSamples, total - start);
      const skip = manifest.overlapSamples;
      assert.equal(pcm.length / 8, length + 2 * skip, `length of ${name}`);
      for (let i = 0; i < length; i++) off[start + i] = (pcm.readFloatLE((skip + i) * 8) / .95 - song[(start + i) * 2]!) ** 2;
      assert.ok(average(start, start + length) < .005, `${name} differs by ${average(start, start + length)}`);
      if (n) assert.ok(average(start - 240, start + 240) < .005, `the join before ${name} differs by ${average(start - 240, start + 240)}`);
    });

    const points = Math.ceil(total / waveform.samplesPerPoint);
    const wave = new Int8Array(await readFile(join(dir, waveform.file)));
    assert.equal(wave.length, points * 3 * 2);
    const at = (list: number) => wave[list * points + 1000]!;
    // Lowest, highest and average, left then right. A sample rarely lands exactly on the peak, so allow for that.
    [-63.5, 63.5, 44.9, -31.8, 31.8, 22.5].forEach((expected, list) =>
      assert.ok(Math.abs(at(list) - expected) < 2, `list ${list}: ${at(list)}, not ${expected}`));

    for (const [file, type] of [['manifest.json', 'application/json; charset=utf-8'], ['waveform.bin', 'application/octet-stream'], ['0.mp3', 'audio/mpeg']] as const) {
      const found = (await openSongFile(dir, file))!, parts: Buffer[] = [];
      for await (const part of found.stream) parts.push(part);
      assert.equal(found.headers['content-type'], type);
      assert.deepEqual(Buffer.concat(parts), await readFile(join(dir, file)));
    }
    for (const file of ['song.wav', '../0.mp3', '9.mp3']) assert.equal(await openSongFile(dir, file), null, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a sample rate that MP3 may not have is refused', async () => {
  await assert.rejects(makeChunks('song.wav', 'wav', 1, '.', { sampleRate: 96000 as 48000 }), /44100 or 48000, not 96000/);
});

test('chunks that are too short or too long are refused', async () => {
  for (const chunkSeconds of [0, 4.9, 61, NaN]) await assert.rejects(makeChunks('song.wav', 'wav', 1, '.', { chunkSeconds }), /5 to 60 seconds/);
});

test('the waveform is only made when asked for', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-chunks-'));
  try {
    const source = join(dir, 'song.wav'), args = ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', source];
    execFileSync('ffmpeg', args);
    const manifest = await makeChunks(source, 'wav', 1, dir);
    assert.ok(!('waveform' in manifest));
    assert.deepEqual((await readdir(dir)).sort(), ['0.mp3', 'manifest.json', 'song.wav']);
    assert.equal(await openSongFile(dir, 'waveform.bin'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a sound that goes on from one song into the next has no click where they join', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-chunks-'));
  try {
    // The first song ends just into its second chunk, so that all of it is shorter than the overlap.
    const tone = 2 * Math.PI * 440 / RATE, lengths = [RATE * 10 + 77, RATE], pcm: Float32Array[] = [];
    let from = 0;
    for (const [n, length] of lengths.entries()) {
      const song = join(dir, `${n}`), raw = `${song}.raw`, source = `${song}.wav`;
      await mkdir(song);
      await writeFile(raw, Float32Array.from({ length }, (_, i) => .5 * Math.sin(tone * (from + i))));
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'f32le', '-ar', `${RATE}`, '-ac', '1', '-i', raw, '-c:a', 'pcm_f32le', source]);
      const { chunks, overlapSamples } = await makeChunks(source, 'wav', 1, song);
      for (const { file } of chunks) {
        const data = execFileSync('ffmpeg', ['-v', 'error', '-i', join(song, file), '-f', 'f32le', '-'], { maxBuffer: 1e8 });
        pcm.push(new Float32Array(new Uint8Array(data).buffer).subarray(overlapSamples, -overlapSamples));
      }
      from += length;
    }
    assert.deepEqual(pcm.map(part => part.length), [RATE * 10, 77, RATE]);
    const all = pcm.flatMap(part => [...part]);
    // Zero for a perfect tone. Without the continuation it is about 0.17 at the join.
    const rough = (at: number) => Math.abs(all[at - 1]! + all[at + 1]! - 2 * Math.cos(tone) * all[at]!);
    for (let at = RATE * 10 - 500; at < RATE * 10 + 500; at++) assert.ok(rough(at) < .001, `${rough(at)} at ${at - RATE * 10}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
