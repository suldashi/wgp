import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeManifest, type Manifest } from './manifest.ts';
import { BITRATES, CHUNK, DECODER_DELAY, findFrames, FRAME, type Frames, mapSong } from './mp3.ts';

/** Sound to add before and after a song when it is encoded, in seconds. Compression is least accurate where a sound starts or stops at once. */
const OVERLAP = .1;
/** ffmpeg would silently change most others, because MP3 doesn't have them. */
const RATES = [44100, 48000] as const;
/** Samples per point of the waveform. */
const POINT = 250;
/** What ffmpeg calls the containers we accept: MP3, WAV, FLAC, Ogg, AAC, and M4A or MP4. None of them can open other files, as a playlist would. */
const FORMATS = ['mp3', 'wav', 'flac', 'ogg', 'aac', 'mov'];
/** An MP3 may be this much over the bitrate before it is encoded again. */
const TOLERANCE = 1.01;

/** ffprobe or ffmpeg ran, but couldn't make sense of the audio. Any other error isn't about the file: a full disk, or a program that is missing or was stopped. */
export class UnreadableAudio extends Error {}

/** `Failure` is the error to give if the program says that it failed. `done` gives what it complained about if it didn't. */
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
    return errors.trim();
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

/** Yields samples as floats, channels interleaved, one second at a time. Returns what ffmpeg complained about, although it went on. */
async function* decode(source: string, format: string, channels: number, rate: number, options: { before?: string[]; after?: string[] }, signal?: AbortSignal) {
  // Naming the format stops ffmpeg from guessing one that can open other files, such as a playlist.
  // Without `file:` it takes a name like `live: one.wav` for an address.
  const { child, done } = run('ffmpeg', [
    ...options.before ?? [], '-f', format, '-i', `file:${source}`, '-map', '0:a:0', ...options.after ?? [], '-ac', `${channels}`, '-ar', `${rate}`, '-f', 'f32le', '-',
  ], UnreadableAudio, signal);
  child.stdin.end();
  try {
    let samples = new Float32Array(rate * channels), bytes = Buffer.from(samples.buffer), filled = 0;
    for await (const data of child.stdout as AsyncIterable<Buffer>) {
      for (let read = 0; read < data.length;) {
        const copied = data.copy(bytes, filled, read);
        read += copied;
        filled += copied;
        if (filled === bytes.length) {
          yield samples;
          samples = new Float32Array(rate * channels);
          bytes = Buffer.from(samples.buffer);
          filled = 0;
        }
      }
    }
    const complaints = await done;
    if (filled) yield samples.subarray(0, filled / 4);
    return complaints;
  } finally {
    child.kill();
  }
}

/** Makes an MP3 of a song, with OVERLAP of made-up sound at both ends. Returns how many samples the song itself has. */
async function encode(source: string, format: string, channels: number, rate: number, bitrate: number, path: string, signal?: AbortSignal) {
  // Without -xerror it calls it a success when the disk is full.
  const { child, done } = run('ffmpeg', ['-xerror', '-f', 'f32le', '-ar', `${rate}`, '-ac', `${channels}`, '-i', '-', '-c:a', 'libmp3lame', '-b:a', `${bitrate}k`, '-f', 'mp3', '-y', `file:${path}`], Error, signal);
  const write = async (samples: Float32Array) => {
    if (child.stdin.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength))) return;
    // If ffmpeg quits, there is never room again.
    await Promise.race([new Promise(resolve => { child.stdin.once('drain', resolve); }), done]);
  };
  const overlap = Math.round(rate * OVERLAP);
  let total = 0, tail: Float32Array = new Float32Array(0);
  try {
    for await (const samples of decode(source, format, channels, rate, {}, signal)) {
      if (!total) await write(continuation(samples, channels, overlap, 'before'));
      await write(samples);
      total += samples.length / channels;
      tail = concat(tail, samples).slice(-(overlap + 1) * channels);
    }
    if (!total) throw new UnreadableAudio('The file has no sound in it.');
    await write(continuation(tail, channels, overlap, 'after'));
    child.stdin.end();
    await done;
    return total;
  } catch (error) {
    // So nothing is still writing when the caller cleans up.
    child.kill('SIGKILL');
    await done.catch(() => {});
    throw error;
  }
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

/** Lowest, highest and average loudness of every channel, for every POINT samples, in the order the manifest describes. */
class Waveform {
  readonly data: Buffer;
  private points: number;
  private channels: number;
  private at = 0;

  constructor(totalSamples: number, channels: number) {
    this.points = Math.ceil(totalSamples / POINT);
    this.channels = channels;
    this.data = Buffer.alloc(this.points * channels * 3);
  }

  /** Takes the next samples. Except for the last, they have to be a whole number of points. */
  add(samples: Float32Array) {
    const { channels, points } = this, length = samples.length / channels;
    for (let from = 0; from < length && this.at < points; from += POINT, this.at++) {
      const to = Math.min(length, from + POINT);
      for (let c = 0; c < channels; c++) {
        let min = 0, max = 0, sum = 0;
        for (let i = from; i < to; i++) {
          const value = samples[i * channels + c]!;
          if (value < min) min = value; else if (value > max) max = value;
          sum += value * value;
        }
        [min, max, Math.sqrt(sum / (to - from))].forEach((value, list) => {
          this.data.writeInt8(Math.round(Math.max(-1, Math.min(1, value)) * 127), (c * 3 + list) * points + this.at);
        });
      }
    }
  }
}

/** Decodes a finished MP3 from start to end, as the player will. Says what is wrong with it, or nothing. */
async function check(path: string, { channels }: Frames, rate: number, skip: number, totalSamples: number, waveform: Waveform | null, signal?: AbortSignal) {
  const trim = `aresample=${rate},atrim=start_sample=${skip}:end_sample=${skip + totalSamples}`;
  // It would leave out padding by itself, if it finds something that says how much.
  const sound = decode(path, 'mp3', channels, rate, { before: ['-flags2', '+skip_manual'], after: ['-af', trim] }, signal);
  let samples = 0;
  try {
    for (;;) {
      const { done, value } = await sound.next();
      if (done) return value || (Math.abs(samples - totalSamples) > POINT ? `It has ${samples} samples instead of ${totalSamples}.` : '');
      samples += value.length / channels;
      waveform?.add(value);
    }
  } catch (error) {
    if (error instanceof UnreadableAudio) return error.message || 'It can\'t be decoded.';
    throw error;
  }
}

export type PrepareOptions = {
  /** In kbit/s, 160 by default. Other formats are encoded at this bitrate, and so are MP3s with a higher one. Any other MP3 keeps its sound exactly as it is. */
  bitrate?: number;
  /**
   * Serves MP3s exactly as they came, byte for byte, whatever their bitrate. That includes titles, pictures and anything else in them.
   * Other formats are still encoded, and so are MP3s that are damaged or unusual.
   */
  preserveMp3?: boolean;
  /** 48000 by default, or 44100. The player's `AudioContext` has to be made with the same one. */
  sampleRate?: typeof RATES[number];
  /** Also measures the song, for apps that draw it. */
  waveform?: boolean;
  /** Stops the work, for example after a while with `AbortSignal.timeout(ms)`. It then rejects with the signal's reason, once ffmpeg is gone. */
  signal?: AbortSignal;
};

/**
 * Makes `song.mp3` and `manifest.bin` in `dir`, which has to exist. The song is a new file without any tags or pictures, unless `preserveMp3` is set.
 * `source` is only read. The manifest is written last, so if it's there, so is everything else. If it fails, it leaves nothing behind.
 * `reencoded` is false if the source was an MP3 that could keep its sound.
 * `reportedSeconds` is how long the file says it is. If the song came out much shorter, the file may be damaged, but for some files it is only an estimate.
 */
export async function prepareSong(
  source: string, dir: string, { bitrate = 160, preserveMp3 = false, sampleRate = 48000, waveform = false, signal }: PrepareOptions = {},
): Promise<{ manifest: Manifest; reencoded: boolean; reportedSeconds: number | undefined }> {
  if (!RATES.includes(sampleRate)) throw new Error(`The sample rate has to be ${RATES.join(' or ')}, not ${sampleRate}.`);
  if (!bitrate || !BITRATES.includes(bitrate)) throw new Error(`The bitrate has to be one of ${BITRATES.slice(1).join(', ')}, not ${bitrate}.`);
  // Also keeps an original with one of these names from being replaced, and browsers keep files for good.
  for (const name of ['song.mp3', 'waveform.bin', 'manifest.bin']) {
    if (await access(join(dir, name)).then(() => true, () => false)) throw new Error(`${dir} already has a ${name}. Every song needs a folder of its own, and the original another name.`);
  }
  const { format, channels, seconds: reportedSeconds } = await probe(source, signal);

  const work = await mkdtemp(join(dir, 'preparing-')), song = join(work, 'song.mp3');
  try {
    /** Writes the MP3 with nothing but its frames, and looks if it plays. */
    const finish = async ({ data, frames }: NonNullable<ReturnType<typeof findFrames>>, extra: number, length?: number, original?: Buffer) => {
      const ratio = sampleRate / frames.rate, inFile = frames.starts.length * FRAME;
      const skip = Math.round((frames.before + DECODER_DELAY) * ratio) + extra;
      // A decoder can't give more than what is in the frames.
      const totalSamples = length ?? Math.floor(Math.min(inFile, inFile - frames.after + DECODER_DELAY) * ratio) - skip;
      if (totalSamples <= 0) return { problem: 'There is only padding in it.' };
      await writeFile(song, data);
      const wave = waveform ? new Waveform(totalSamples, frames.channels) : null;
      const problem = await check(song, frames, sampleRate, skip, totalSamples, wave, signal);
      if (problem) return { problem };
      const manifest: Manifest = {
        version: 5, sampleRate, fileRate: frames.rate, channels: frames.channels, totalSamples, chunkSamples: CHUNK * sampleRate, file: 'song.mp3',
        sha256: createHash('sha256').update(original ?? data).digest('hex'),
        ...wave && { waveform: { samplesPerPoint: POINT, file: 'waveform.bin' } },
        chunks: mapSong(data.length, frames, sampleRate, skip, totalSamples, original && data.byteOffset - original.byteOffset),
      };
      if (original) await writeFile(song, original);
      return { manifest, wave };
    };

    let made: Awaited<ReturnType<typeof finish>> | undefined;
    const original = format === 'mp3' ? await readFile(source, { signal }) : null, found = original && findFrames(original);
    if (found) {
      const { data, frames: { starts, rate } } = found, average = data.length * 8 / (starts.length * FRAME / rate) / 1000;
      if (preserveMp3) made = await finish(found, 0, undefined, original);
      else if (average <= bitrate * TOLERANCE) made = await finish(found, 0);
    }
    const reencoded = !made?.manifest;
    if (reencoded) {
      const length = await encode(source, format, Math.min(2, channels), sampleRate, bitrate, song, signal);
      const encoded = findFrames(await readFile(song));
      if (!encoded) throw new Error('ffmpeg made an MP3 that can\'t be read.');
      made = await finish(encoded, Math.round(sampleRate * OVERLAP), length);
    }
    const { manifest, wave, problem } = made!;
    if (!manifest) throw new Error(`ffmpeg made an MP3 that doesn't play. ${problem}`);

    await writeFile(join(work, 'manifest.bin'), encodeManifest(manifest));
    if (wave) await writeFile(join(work, 'waveform.bin'), wave.data);
    // Moved once they are whole, so a full disk or a crash can't leave half a song with a manifest.
    for (const name of ['song.mp3', ...wave ? ['waveform.bin'] : [], 'manifest.bin']) await rename(join(work, name), join(dir, name));
    return { manifest, reencoded, reportedSeconds };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
