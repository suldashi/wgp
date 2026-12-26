import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeChunks } from '../src/transcode.ts';

const RATE = 48000;

test('chunks put back together are the song, with nothing lost or moved', async () => {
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

    const manifest = await makeChunks(source, 'wav', 2, dir);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')), manifest);
    assert.equal(manifest.totalSamples, total);
    assert.deepEqual(manifest.chunks, ['0.mp3', '1.mp3', '2.mp3']);

    // The average difference from the song, once made as loud: the encoder turns everything down by the same 5%.
    // Compression alone gives under 0.003, and one sample off gives 0.02.
    const off = new Float64Array(total);
    const average = (from: number, to: number) => Math.sqrt(off.subarray(from, to).reduce((sum, v) => sum + v, 0) / (to - from));
    manifest.chunks.forEach((name, n) => {
      const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, name), '-f', 'f32le', '-'], { maxBuffer: 1e8 });
      const start = n * manifest.chunkSamples, length = Math.min(manifest.chunkSamples, total - start);
      const fileStart = Math.max(0, start - manifest.overlapSamples), skip = start - fileStart;
      assert.equal(pcm.length / 8, Math.min(total, start + length + manifest.overlapSamples) - fileStart, `length of ${name}`);
      for (let i = 0; i < length; i++) off[start + i] = (pcm.readFloatLE((skip + i) * 8) / .95 - song[(start + i) * 2]!) ** 2;
      assert.ok(average(start, start + length) < .005, `${name} differs by ${average(start, start + length)}`);
      if (n) assert.ok(average(start - 240, start + 240) < .005, `the join before ${name} differs by ${average(start - 240, start + 240)}`);
    });

    const points = Math.ceil(total / manifest.waveform.samplesPerPoint);
    const wave = new Int8Array(Buffer.from(manifest.waveform.data, 'base64'));
    assert.equal(wave.length, points * 3 * 2);
    const at = (list: number) => wave[list * points + 1000]!;
    // Lowest, highest and average, left then right. A sample rarely lands exactly on the peak, so allow for that.
    [-63.5, 63.5, 44.9, -31.8, 31.8, 22.5].forEach((expected, list) =>
      assert.ok(Math.abs(at(list) - expected) < 2, `list ${list}: ${at(list)}, not ${expected}`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
