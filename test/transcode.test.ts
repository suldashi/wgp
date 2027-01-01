import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { decodeManifest, type PackedManifest } from '../src/manifest.ts';
import { openSongFile } from '../examples/server/serve.ts';
import { prepareSong, UnreadableAudio } from '../src/transcode.ts';

const RATE = 48000;

/** The song as the player gets it: `song.mp3` decoded, without the padding that the manifest says it has. */
function heard(dir: string, manifest: PackedManifest) {
  const { chunks, totalSamples, channels } = decodeManifest(manifest);
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-flags2', '+skip_manual', '-i', join(dir, 'song.mp3'), '-f', 'f32le', '-'], { maxBuffer: 1e9 });
  return new Float32Array(new Uint8Array(pcm).buffer).subarray(chunks[0]!.skip * channels, (chunks[0]!.skip + totalSamples) * channels);
}

for (const RATE of [48000, 44100] as const) test(`an encoded song has every sample in its place, and its waveform, at ${RATE}`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-song-'));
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

    const { manifest, path, reencoded, reportedSeconds } = await prepareSong(source, dir, { waveform: true, sampleRate: RATE }), waveform = manifest.waveform!;
    assert.equal(path, join(dir, 'song.mp3'));
    assert.deepEqual(await left(dir), ['song.mp3', 'song.raw', 'song.wav', 'waveform.bin'], 'the manifest is only returned');
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
    assert.deepEqual([manifest.sampleRate, manifest.fileRate, manifest.totalSamples, manifest.chunkSamples, reencoded], [RATE, RATE, total, RATE * 5, true]);
    assert.ok(Math.abs(reportedSeconds! - total / RATE) < .001);
    assert.deepEqual(decodeManifest(manifest).chunks.map(chunk => chunk.time), [0, 5, 10, 15, 20]);

    // Once made as loud: at 192 kbit/s the encoder turns everything down by 3%. One sample off gives 0.03, and an edge that is cut off about as much.
    const sound = heard(dir, manifest);
    assert.equal(sound.length, total * 2);
    let off = 0;
    for (let i = 0; i < total * 2; i++) off = Math.max(off, Math.abs(sound[i]! / .97 - song[i]!));
    assert.ok(off < .01, `it differs by ${off}`);

    const points = Math.ceil(total / waveform.samplesPerPoint);
    const wave = new Int8Array(await readFile(join(dir, waveform.file)));
    assert.equal(wave.length, points * 3 * 2);
    const at = (list: number, point: number) => wave[list * points + point]!;
    // Lowest, highest and average, left then right. A sample rarely lands exactly on the peak, so allow for that.
    for (const point of [0, 1000, points - 3]) [-60.3, 60.3, 42.7, -30.2, 30.2, 21.4].forEach((expected, list) =>
      assert.ok(Math.abs(at(list, point) - expected) < 4, `list ${list}: ${at(list, point)}, not ${expected}`));

    for (const [file, type] of [['manifest.json', 'application/json; charset=utf-8'], ['waveform.bin', 'application/octet-stream'], ['song.mp3', 'audio/mpeg']] as const) {
      const found = (await openSongFile(dir, file))!, parts: Buffer[] = [];
      for await (const part of found.stream) parts.push(part);
      assert.equal(found.headers['content-type'], type);
      assert.deepEqual(Buffer.concat(parts), await readFile(join(dir, file)));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a sample rate or bitrate that MP3 may not have is refused', async () => {
  await assert.rejects(prepareSong('song.wav', '.', { sampleRate: 96000 as 48000 }), /44100 or 48000, not 96000/);
  for (const bitrate of [0, 150, 500, NaN]) await assert.rejects(prepareSong('song.wav', '.', { bitrate }), /one of 32, 40, .*320, not/);
});

test('a sound that goes on from one song into the next has no click where they join', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-song-'));
  try {
    const tone = 2 * Math.PI * 440 / RATE, lengths = [RATE * 5 + 77, 1000, RATE], all: number[] = [];
    let from = 0;
    for (const [n, length] of lengths.entries()) {
      const song = join(dir, `${n}`), raw = `${song}.raw`, source = `${song}.wav`;
      await mkdir(song);
      await writeFile(raw, Float32Array.from({ length }, (_, i) => .5 * Math.sin(tone * (from + i))));
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'f32le', '-ar', `${RATE}`, '-ac', '1', '-i', raw, '-c:a', 'pcm_f32le', source]);
      for (const sample of heard(song, (await prepareSong(source, song)).manifest)) all.push(sample);
      from += length;
    }
    assert.equal(all.length, from);
    // Zero for a perfect tone. Without the continuation it is about 0.17 at the join.
    const rough = (at: number) => Math.abs(all[at - 1]! + all[at + 1]! - 2 * Math.cos(tone) * all[at]!);
    const join1 = lengths[0]!;
    for (let at = join1 - 500; at < join1 + 1500; at++) assert.ok(rough(at) < .002, `${rough(at)} at ${at - join1}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Runs `use` with a folder that has `song.wav` in it, 30 seconds long. `script` goes in front of the real ffmpeg, where $* are its arguments. */
async function withSong(use: (dir: string, source: string) => Promise<void>, script = '') {
  const dir = await mkdtemp(join(tmpdir(), 'wgp-song-')), path = process.env.PATH!;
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

/** Everything in the folder, without the program in front of ffmpeg. */
const left = async (dir: string) => (await readdir(dir)).filter(name => name !== 'bin').sort();

for (const [what, script, message] of [
  ['ffmpeg is stopped while it reads the song', 'if [[ "$*" == *song.wav* ]]; then "$real" "$@" | head -c 3000000; kill -9 $$; fi', /stopped by SIGKILL/],
  ['ffmpeg is stopped while it writes the MP3', 'if [[ "$*" == *libmp3lame* ]]; then head -c 500000 | "$real" "$@"; kill -9 $$; fi', /stopped by SIGKILL/],
  // The real ffmpeg, which can't write more than 100 KB. It gets the same kind of error from a full disk.
  ['there is no room for the MP3', 'if [[ "$*" == *libmp3lame* ]]; then trap "" XFSZ; ulimit -f 100; fi', /song\.mp3/],
] as const) test(`nothing is left behind, and the song isn't blamed, when ${what}`, () => withSong(async (dir, source) => {
  await assert.rejects(prepareSong(source, dir), (error: Error) => {
    assert.ok(!(error instanceof UnreadableAudio));
    assert.match(error.message, message);
    return true;
  });
  assert.deepEqual(await left(dir), ['song.wav']);
}, script));

test('without ffmpeg and ffprobe the song isn\'t blamed', () => withSong(async (dir, source) => {
  process.env.PATH = join(dir, 'nothing');
  await assert.rejects(prepareSong(source, dir), { code: 'ENOENT' });
}));

test('a file that isn\'t audio, or has no sound, is unreadable', () => withSong(async (dir, source) => {
  const text = join(dir, 'text'), silent = join(dir, 'empty.wav');
  await writeFile(text, 'hello');
  await writeFile(silent, (await readFile(source)).subarray(0, 78)); // only the header
  for (const file of [text, silent]) await assert.rejects(prepareSong(file, dir), UnreadableAudio, file);
  assert.deepEqual(await left(dir), ['empty.wav', 'song.wav', 'text']);
}));

test('the format and channels come from the file, not from its name, and the original stays as it is', () => withSong(async (dir, source) => {
  for (const [format, encoder, channels] of [['mp3', 'libmp3lame', 1], ['flac', 'flac', 2], ['ogg', 'flac', 1], ['adts', 'aac', 2], ['mp4', 'aac', 1]] as const) {
    const song = join(dir, format), file = join(song, 'upload.wav');
    await mkdir(song);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', source, '-t', '2', '-ac', `${channels}`, '-c:a', encoder, '-f', format, file]);
    const before = await readFile(file), { manifest, reencoded } = await prepareSong(file, song);
    assert.deepEqual([manifest.channels, reencoded], [channels, format !== 'mp3'], format);
    assert.ok(Math.abs(manifest.totalSamples / RATE - 2) < .1, format);
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(await left(song), ['song.mp3', 'upload.wav']);
  }
}));

test('never replaces an original or a song that is already there', () => withSong(async (dir, source) => {
  const original = join(dir, 'song.mp3');
  execFileSync('ffmpeg', ['-v', 'error', '-i', source, original]);
  const before = await readFile(original);
  for (const file of [original, source]) await assert.rejects(prepareSong(file, dir), /already has a song\.mp3/);
  assert.deepEqual(await readFile(original), before);
}));

test('a playlist that calls itself a song is refused, so it can\'t open other files', () => withSong(async (dir, source) => {
  execFileSync('ffmpeg', ['-v', 'error', '-i', source, join(dir, 'secret.aac')]);
  for (const [name, text] of [
    ['hls.mp3', '#EXTM3U\n#EXT-X-TARGETDURATION:30\n#EXTINF:30,\nsecret.aac\n#EXT-X-ENDLIST\n'],
    ['concat.mp3', 'ffconcat version 1.0\nfile secret.aac\n'],
  ] as const) {
    await writeFile(join(dir, name), text);
    await assert.rejects(prepareSong(join(dir, name), dir), UnreadableAudio, name);
  }
}));

test('a file that was cut off still says how long it was', () => withSong(async (dir, source) => {
  const whole = join(dir, 'whole.flac'), cut = join(dir, 'cut.flac');
  execFileSync('ffmpeg', ['-v', 'error', '-i', source, whole]);
  const data = await readFile(whole);
  await writeFile(cut, data.subarray(0, data.length * .6));
  const { manifest, reportedSeconds } = await prepareSong(cut, dir);
  assert.equal(reportedSeconds, 30);
  assert.ok(manifest.totalSamples / RATE < 25);
}));

test('a song of a few samples, one with many channels, and a name with a colon', () => withSong(async (dir, source) => {
  const make = (name: string, ...args: string[]) => {
    execFileSync('ffmpeg', ['-v', 'error', '-i', source, ...args, `file:${join(dir, name)}`]);
    return join(dir, name);
  };
  const folder = () => mkdtemp(join(dir, 'song-'));
  for (const samples of [1, 2, 77]) {
    const song = await folder(), { manifest } = await prepareSong(make(`${samples}.wav`, '-af', `aresample=48000,atrim=end_sample=${samples}`), song, { waveform: true });
    assert.deepEqual([manifest.totalSamples, decodeManifest(manifest).chunks.length], [samples, 1]);
    assert.equal(heard(song, manifest).length, samples);
  }
  assert.equal((await prepareSong(make('six.wav', '-t', '1', '-ac', '6'), await folder())).manifest.channels, 2);

  const here = process.cwd();
  make('live: one.wav', '-t', '1');
  process.chdir(dir);
  try { assert.equal((await prepareSong('live: one.wav', '.')).manifest.totalSamples, RATE); } finally { process.chdir(here); }
}));

test('only the files of a song can be opened', () => withSong(async dir => {
  const song = join(dir, 'song');
  await mkdir(join(song, 'preparing-x'), { recursive: true });
  for (const file of [join(dir, 'song.mp3'), join(song, 'song.mp3'), join(song, 'original'), join(song, '0.mp3'), join(song, 'preparing-x/song.mp3')]) await writeFile(file, 'x');
  const found = await openSongFile(song, 'song.mp3');
  assert.equal(found?.headers['content-length'], 1);
  found!.stream.destroy();
  for (const file of ['', '.', '..', '../song.mp3', '..\\song.mp3', '/song.mp3', './song.mp3', '%2e%2e/song.mp3', 'song.mp3/', 'song.mp3\n', 'song.mp3\0', ' song.mp3', 'SONG.MP3', 'song.mp3.mp3', '0.mp3', 'original', 'preparing-x/song.mp3', 'manifest.json']) {
    assert.equal(await openSongFile(song, file), null, JSON.stringify(file));
  }
}));

for (const [what, when] of [['reads the song', '*song.wav*'], ['writes the MP3', '*libmp3lame*'], ['checks the MP3', '*atrim*']] as const) test(`a signal stops an ffmpeg that hangs while it ${what}`, () => withSong(async (dir, source) => {
  // Longer than ffmpeg needs to get there.
  await assert.rejects(prepareSong(source, dir, { signal: AbortSignal.timeout(4000) }), { name: 'TimeoutError' });
  const pid = Number(await readFile(join(dir, 'bin/pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'it is still running');
  assert.deepEqual(await left(dir), ['song.wav']);
}, `if [[ "$*" == ${when} ]]; then echo $$ > "$(dirname "$0")/pid"; trap "" TERM; exec sleep 20; fi`));

test('a signal that has already gone off, and one that never does', () => withSong(async (dir, source) => {
  await assert.rejects(prepareSong(source, dir, { signal: AbortSignal.abort(new Error('changed my mind')) }), /changed my mind/);
  assert.deepEqual(await readdir(dir), ['song.wav']);
  assert.equal(decodeManifest((await prepareSong(source, dir, { signal: new AbortController().signal })).manifest).chunks.length, 6);
}));
