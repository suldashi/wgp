import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { openSongFile } from '../src/serve.ts';
import { makeChunks, UnreadableAudio } from '../src/transcode.ts';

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

    const { manifest, reportedSeconds } = await makeChunks(source, dir, { waveform: true, sampleRate: RATE, chunkSeconds }), waveform = manifest.waveform!;
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')), manifest);
    assert.deepEqual([manifest.sampleRate, manifest.totalSamples], [RATE, total]);
    assert.ok(Math.abs(reportedSeconds! - total / RATE) < .001);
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
  await assert.rejects(makeChunks('song.wav', '.', { sampleRate: 96000 as 48000 }), /44100 or 48000, not 96000/);
});

test('chunks that are too short or too long are refused', async () => {
  for (const chunkSeconds of [0, 4.9, 61, NaN]) await assert.rejects(makeChunks('song.wav', '.', { chunkSeconds }), /5 to 60 seconds/);
});

test('the waveform is only made when asked for', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-chunks-'));
  try {
    const source = join(dir, 'song.wav'), args = ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', source];
    execFileSync('ffmpeg', args);
    const { manifest } = await makeChunks(source, dir);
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
      const { manifest: { chunks, overlapSamples } } = await makeChunks(source, song);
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

/** Runs `use` with a folder that has `song.wav` in it, 30 seconds long. `script` goes in front of the real ffmpeg, where $* are its arguments. */
async function withSong(use: (dir: string, source: string) => Promise<void>, script = '') {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-chunks-')), path = process.env.PATH!;
  try {
    const source = join(dir, 'song.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=30', source]);
    if (script) {
      const real = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
      await mkdir(join(dir, 'bin'));
      await writeFile(join(dir, 'bin/ffmpeg'), `#!/bin/bash\nreal='${real}'\n${script}\nexec "$real" "$@"\n`);
      await chmod(join(dir, 'bin/ffmpeg'), 0o755);
      process.env.PATH = join(dir, 'bin') + delimiter + path;
    }
    await use(dir, source);
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
}

for (const [what, script, message] of [
  ['ffmpeg is stopped while it reads the song', 'if [[ "$*" != *.mp3 ]]; then "$real" "$@" | head -c 3000000; kill -9 $$; fi', /stopped by SIGKILL/],
  ['ffmpeg is stopped while it writes a chunk', 'if [[ "$*" == *1.mp3 ]]; then head -c 500000 | "$real" "$@"; kill -9 $$; fi', /stopped by SIGKILL/],
  // The real ffmpeg, which can't write more than 100 KB. It gets the same kind of error from a full disk.
  ['there is no room for a chunk', 'if [[ "$*" == *1.mp3 ]]; then trap "" XFSZ; ulimit -f 100; fi', /1\.mp3/],
] as const) test(`no manifest, and the song isn't blamed, when ${what}`, () => withSong(async (dir, source) => {
  await assert.rejects(makeChunks(source, dir), (error: Error) => {
    assert.ok(!(error instanceof UnreadableAudio));
    assert.match(error.message, message);
    return true;
  });
  assert.ok(!(await readdir(dir)).some(file => file.startsWith('manifest')));
}, script));

test('without ffmpeg and ffprobe the song isn\'t blamed', () => withSong(async (dir, source) => {
  process.env.PATH = join(dir, 'nothing');
  await assert.rejects(makeChunks(source, dir), { code: 'ENOENT' });
}));

test('a file that isn\'t audio, or has no sound, is unreadable', () => withSong(async (dir, source) => {
  const text = join(dir, 'text'), silent = join(dir, 'empty.wav');
  await writeFile(text, 'hello');
  await writeFile(silent, (await readFile(source)).subarray(0, 78)); // only the header
  for (const file of [text, silent]) await assert.rejects(makeChunks(file, dir), UnreadableAudio, file);
}));

test('the format and channels come from the file, not from its name', () => withSong(async (dir, source) => {
  for (const [format, encoder, channels] of [['mp3', 'libmp3lame', 1], ['flac', 'flac', 2], ['ogg', 'flac', 1], ['adts', 'aac', 2], ['mp4', 'aac', 1]] as const) {
    const file = join(dir, 'upload.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', source, '-t', '2', '-ac', `${channels}`, '-c:a', encoder, '-f', format, file]);
    const { manifest } = await makeChunks(file, dir);
    assert.equal(manifest.channels, channels, format);
    assert.ok(Math.abs(manifest.totalSamples / RATE - 2) < .1, format);
  }
}));

test('a playlist that calls itself a song is refused, so it can\'t open other files', () => withSong(async (dir, source) => {
  execFileSync('ffmpeg', ['-v', 'error', '-i', source, join(dir, 'secret.aac')]);
  for (const [name, text] of [
    ['hls.mp3', '#EXTM3U\n#EXT-X-TARGETDURATION:30\n#EXTINF:30,\nsecret.aac\n#EXT-X-ENDLIST\n'],
    ['concat.mp3', 'ffconcat version 1.0\nfile secret.aac\n'],
  ] as const) {
    await writeFile(join(dir, name), text);
    await assert.rejects(makeChunks(join(dir, name), dir), UnreadableAudio, name);
  }
}));

test('a file that was cut off still says how long it was', () => withSong(async (dir, source) => {
  const whole = join(dir, 'whole.flac'), cut = join(dir, 'cut.flac');
  execFileSync('ffmpeg', ['-v', 'error', '-i', source, whole]);
  const data = await readFile(whole);
  await writeFile(cut, data.subarray(0, data.length * .6));
  const { manifest, reportedSeconds } = await makeChunks(cut, dir);
  assert.equal(reportedSeconds, 30);
  assert.ok(manifest.totalSamples / RATE < 25);
}));

test('a song of a few samples, one with many channels, and a name with a colon', () => withSong(async (dir, source) => {
  const make = (name: string, ...args: string[]) => {
    execFileSync('ffmpeg', ['-v', 'error', '-i', source, ...args, `file:${join(dir, name)}`]);
    return join(dir, name);
  };
  for (const samples of [1, 2, 77]) {
    const { manifest } = await makeChunks(make(`${samples}.wav`, '-af', `aresample=48000,atrim=end_sample=${samples}`), dir);
    assert.deepEqual([manifest.totalSamples, manifest.chunks.length], [samples, 1]);
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, '0.mp3'), '-f', 'f32le', '-']);
    assert.equal(pcm.length / 4, samples + 2 * manifest.overlapSamples);
  }
  assert.equal((await makeChunks(make('six.wav', '-t', '1', '-ac', '6'), dir)).manifest.channels, 2);

  const here = process.cwd();
  make('live: one.wav', '-t', '1');
  process.chdir(dir);
  try { assert.equal((await makeChunks('live: one.wav', '.')).manifest.totalSamples, RATE); } finally { process.chdir(here); }
}));

test('only the files of a song can be opened', () => withSong(async dir => {
  const song = join(dir, 'song');
  await mkdir(song);
  for (const file of [join(dir, '0.mp3'), join(song, '0.mp3'), join(song, 'original'), join(song, 'manifest.json.part')]) await writeFile(file, 'x');
  const found = await openSongFile(song, '0.mp3');
  assert.equal(found?.headers['content-length'], 1);
  found!.stream.destroy();
  for (const file of ['', '.', '..', '../0.mp3', '..\\0.mp3', '/0.mp3', './0.mp3', '%2e%2e/0.mp3', '0.mp3/', '0.mp3\n', '0.mp3\0', ' 0.mp3', '0.MP3', '-1.mp3', '0.mp3.mp3', 'original', 'manifest.json.part', '1.mp3']) {
    assert.equal(await openSongFile(song, file), null, JSON.stringify(file));
  }
}));

for (const [what, when] of [['reads the song', '!='], ['writes a chunk', '==']] as const) test(`a signal stops an ffmpeg that hangs while it ${what}`, () => withSong(async (dir, source) => {
  // Longer than ffmpeg needs to get there.
  await assert.rejects(makeChunks(source, dir, { signal: AbortSignal.timeout(1500) }), { name: 'TimeoutError' });
  const pid = Number(await readFile(join(dir, 'bin/pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'it is still running');
  assert.ok(!(await readdir(dir)).some(file => file.startsWith('manifest')));
}, `if [[ "$*" ${when} *${when === '==' ? '1' : ''}.mp3 ]]; then echo $$ > "$(dirname "$0")/pid"; trap "" TERM; exec sleep 20; fi`));

test('a signal that has already gone off, and one that never does', () => withSong(async (dir, source) => {
  await assert.rejects(makeChunks(source, dir, { signal: AbortSignal.abort(new Error('changed my mind')) }), /changed my mind/);
  assert.deepEqual(await readdir(dir), ['song.wav']);
  assert.equal((await makeChunks(source, dir, { signal: new AbortController().signal })).manifest.chunks.length, 3);
}));
