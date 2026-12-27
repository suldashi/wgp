import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Chunk, Manifest } from './manifest.ts';

/** In seconds. A whole number of samples at every rate in RATES. */
const OVERLAP = .1;
/** In seconds. With shorter chunks a jump often lands just before the end of one, and longer ones take too much memory once decoded. */
const SHORTEST = 5, LONGEST = 60;
/** ffmpeg would silently change most others, because MP3 doesn't have them. */
const RATES = [44100, 48000] as const;
/** Samples per point of the waveform. A chunk has to be a whole number of points at every rate, or the points would drift. */
const POINT = 250;
/** How many chunks are encoded at the same time, each by its own ffmpeg. */
const ENCODERS = 4;
/** What ffmpeg calls the containers we accept: MP3, WAV, FLAC, Ogg, AAC, and M4A or MP4. None of them can open other files, as a playlist would. */
const FORMATS = ['mp3', 'wav', 'flac', 'ogg', 'aac', 'mov'];

/** ffprobe or ffmpeg ran, but couldn't make sense of the audio. Any other error isn't about the file: a full disk, or a program that is missing or was stopped. */
export class UnreadableAudio extends Error {}

/** `Failure` is the error to give if the program says that it failed. */
function run(program: 'ffmpeg' | 'ffprobe', args: string[], Failure: new (message: string) => Error, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const child = spawn(program, ['-v', 'error', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.on('data', data => { errors = (errors + data).slice(-2000); });
  // If it quits early, its exit code says why. The broken pipe adds nothing.
  child.stdin.on('error', () => {});
  // Not SIGTERM, which a program that hangs may not listen to.
  const stop = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', stop);
  const done = once(child, 'close').then(([code, killedBy]) => {
    // Then there is no exit code, and what it made so far looks like a shorter song.
    if (killedBy) {
      signal?.throwIfAborted();
      throw new Error(`${program} was stopped by ${killedBy}. ${errors}`.trim());
    }
    if (code) throw new Failure(errors.trim());
  }).finally(() => signal?.removeEventListener('abort', stop));
  // Whoever awaits `done` still gets the error. This only stops Node from exiting before they do.
  done.catch(() => {});
  return { child, done };
}

/** What the file itself says about its first audio track, whatever its name. `seconds` is missing if it doesn't say. */
async function probe(source: string, signal?: AbortSignal) {
  const { child, done } = run('ffprobe', [
    '-format_whitelist', FORMATS.join(), '-select_streams', 'a:0', '-show_entries', 'format=format_name,duration:stream=channels', '-of', 'json', `file:${source}`,
  ], UnreadableAudio, signal);
  let json = '';
  for await (const data of child.stdout) json += data;
  await done;
  const { streams, format: { format_name, duration } } = JSON.parse(json) as { streams: { channels?: number }[]; format: { format_name: string; duration?: string } };
  // Some have several names, such as `mov,mp4,m4a`.
  const format = format_name.split(',').find(name => FORMATS.includes(name)), channels = streams[0]?.channels;
  if (!format || !channels) throw new UnreadableAudio('The file has no sound in it.');
  return { format, channels, seconds: Number(duration) || undefined };
}

/** Yields the song's samples as floats, channels interleaved, one chunk at a time. */
async function* decode(source: string, format: string, channels: number, rate: number, chunkSamples: number, signal?: AbortSignal) {
  // Naming the format stops ffmpeg from guessing one that can open other files, such as a playlist.
  // Without `file:` it takes a name like `live: one.wav` for an address.
  const { child, done } = run('ffmpeg', ['-f', format, '-i', `file:${source}`, '-map', '0:a:0', '-ac', `${channels}`, '-ar', `${rate}`, '-f', 'f32le', '-'], UnreadableAudio, signal);
  child.stdin.end();
  try {
    let samples = new Float32Array(chunkSamples * channels), bytes = Buffer.from(samples.buffer), filled = 0;
    for await (const data of child.stdout as AsyncIterable<Buffer>) {
      for (let read = 0; read < data.length;) {
        const copied = data.copy(bytes, filled, read);
        read += copied;
        filled += copied;
        if (filled === bytes.length) {
          yield samples;
          samples = new Float32Array(chunkSamples * channels);
          bytes = Buffer.from(samples.buffer);
          filled = 0;
        }
      }
    }
    await done;
    if (filled) yield samples.subarray(0, filled / 4);
  } finally {
    child.kill();
  }
}

// MP3, because every browser decodes it to exactly the samples that went in. iPhones before iOS 18.4 can't read Ogg.
async function encode(parts: Float32Array[], channels: number, rate: number, dir: string, file: string, signal?: AbortSignal): Promise<Chunk> {
  const path = join(dir, file);
  // Without -xerror it calls it a success when the disk is full, and leaves an empty file.
  const { child, done } = run('ffmpeg', ['-xerror', '-f', 'f32le', '-ar', `${rate}`, '-ac', `${channels}`, '-i', '-', '-c:a', 'libmp3lame', '-b:a', '160k', '-f', 'mp3', '-y', `file:${path}`], Error, signal);
  for (const part of parts) child.stdin.write(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
  child.stdin.end();
  await done;
  const data = await readFile(path);
  return { file, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}

/**
 * Makes up `length` samples of sound to go before the start or after the end of a song, by turning the song around that point.
 * It joins on smoothly, so a song that starts or ends in the middle of a sound is still accurate there, and can follow another.
 */
function continuation(samples: Float32Array, channels: number, length: number, side: 'before' | 'after') {
  const made = new Float32Array(length * channels), last = samples.length / channels - 1;
  for (let i = 0; i < length; i++) {
    const away = Math.min(i + 1, last);
    const [edge, from, to] = side === 'before' ? [0, away, length - 1 - i] : [last, last - away, i];
    for (let c = 0; c < channels; c++) made[to * channels + c] = 2 * samples[edge * channels + c]! - samples[from * channels + c]!;
  }
  return made;
}

function concat(...parts: Float32Array[]) {
  const all = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

/** Lowest, highest and average loudness of one channel, for every POINT samples. */
function measure(samples: Float32Array, channels: number, channel: number) {
  const length = samples.length / channels, size = Math.ceil(length / POINT);
  const low = new Int8Array(size), high = new Int8Array(size), rms = new Int8Array(size);
  const byte = (value: number) => Math.round(Math.max(-1, Math.min(1, value)) * 127);
  for (let p = 0; p < size; p++) {
    const from = p * POINT, to = Math.min(length, from + POINT);
    let min = 0, max = 0, sum = 0;
    for (let i = from; i < to; i++) {
      const value = samples[i * channels + channel]!;
      if (value < min) min = value; else if (value > max) max = value;
      sum += value * value;
    }
    low[p] = byte(min); high[p] = byte(max); rms[p] = byte(Math.sqrt(sum / (to - from)));
  }
  return [low, high, rms].map(list => new Uint8Array(list.buffer));
}

/**
 * Cuts a song into chunks in `dir`, which has to exist. The manifest is written last, so if it's there, so is everything else.
 * With `waveform` it also measures the song, for apps that draw it.
 * `sampleRate` is 48000 by default. The player's `AudioContext` has to be made with the same one.
 * `chunkSeconds` is how long the chunks are, from 5 to 60, and 10 by default. It is rounded to a whole number of points of the waveform.
 * `reportedSeconds` is how long the file says it is. If the song came out much shorter, the file may be damaged, but for some files it is only an estimate.
 * `signal` stops it, for example after a while with `AbortSignal.timeout(ms)`. It then rejects with the signal's reason, once ffmpeg is gone.
 */
export async function makeChunks(
  source: string, dir: string,
  { waveform = false, sampleRate = 48000, chunkSeconds = 10, signal }: { waveform?: boolean; sampleRate?: typeof RATES[number]; chunkSeconds?: number; signal?: AbortSignal } = {},
): Promise<{ manifest: Manifest; reportedSeconds: number | undefined }> {
  if (!RATES.includes(sampleRate)) throw new Error(`The sample rate has to be ${RATES.join(' or ')}, not ${sampleRate}.`);
  if (!(chunkSeconds >= SHORTEST && chunkSeconds <= LONGEST)) throw new Error(`Chunks have to be ${SHORTEST} to ${LONGEST} seconds long, not ${chunkSeconds}.`);
  const found = await probe(source, signal);
  const chunkSamples = Math.round(sampleRate * chunkSeconds / POINT) * POINT, overlapSamples = Math.round(sampleRate * OVERLAP);
  const channels = Math.min(2, found.channels), chunks: Promise<Chunk>[] = [];
  // Three lists per channel, in the order the manifest describes.
  const points: Uint8Array[][] = Array.from({ length: channels * 3 }, () => []);
  let totalSamples = 0;
  const overlap = overlapSamples * channels, nothing: Float32Array = new Float32Array(0);
  // A chunk is written once the one after it is known, because its file ends with the start of that one.
  let before = nothing, current: Float32Array | null = null;
  const encoding: Promise<Chunk>[] = [];
  async function write(next: Float32Array) {
    if (!current) return;
    if (encoding.length >= ENCODERS) await encoding.shift();
    if (!before.length) before = continuation(current, channels, overlapSamples, 'before');
    let after = next.subarray(0, overlap);
    // The song ends within the overlap.
    if (after.length < overlap) after = concat(after, continuation(concat(before, current, next), channels, overlapSamples, 'after')).subarray(0, overlap);
    const job = encode([before, current, after], channels, sampleRate, dir, `${chunks.length}.mp3`, signal);
    job.catch(() => {}); // Reported where it is awaited, which may be a little later.
    encoding.push(job);
    chunks.push(job);
    before = current.subarray(-overlap);
  }
  try {
    for await (const samples of decode(source, found.format, channels, sampleRate, chunkSamples, signal)) {
      if (waveform) for (let c = 0; c < channels; c++) measure(samples, channels, c).forEach((list, i) => points[c * 3 + i]!.push(list));
      await write(samples);
      current = samples;
      totalSamples += samples.length / channels;
    }
    await write(nothing);
    await Promise.all(encoding);
  } finally {
    // So nothing is still writing to the folder if the caller cleans it up.
    await Promise.allSettled(encoding);
  }
  if (!totalSamples) throw new UnreadableAudio('The file has no sound in it.');

  const manifest: Manifest = {
    version: 4, sampleRate, channels, totalSamples, chunkSamples, overlapSamples,
    chunks: await Promise.all(chunks),
  };
  if (waveform) {
    manifest.waveform = { samplesPerPoint: POINT, file: 'waveform.bin' };
    await writeFile(join(dir, manifest.waveform.file), Buffer.concat(points.flat()));
  }
  // Renamed once it is whole, so a full disk or a crash can't leave half a manifest.
  const path = join(dir, 'manifest.json');
  await writeFile(`${path}.part`, JSON.stringify(manifest));
  await rename(`${path}.part`, path);
  return { manifest, reportedSeconds: found.seconds };
}
