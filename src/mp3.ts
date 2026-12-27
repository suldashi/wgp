import type { Chunk } from './manifest.ts';

/** Samples in a frame, of the kind of MP3 we take: MPEG-1 Layer III. */
export const FRAME = 1152;
const FILE_RATES = [44100, 48000, 32000];
/** In kbit/s. */
export const BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
/** A decoder gives everything this many samples late. */
export const DECODER_DELAY = 529;
/** How long chunks are, in seconds. */
export const CHUNK = 5;
/**
 * Frames to have before a chunk, at least. A frame can use up to 511 bytes of the frames before it. The smallest hold
 * 58 bytes each, so that is 9 frames. Then a decoder needs 2 more until what it adds up from frame to frame is right.
 */
const RUN_IN = 12;
/** Frames after the end of a chunk. A snippet that starts at its end needs 108 ms, and WebKit doesn't decode the last 529 samples. */
const RUN_OUT = 6;
/** How far to look for the first frame, in bytes. */
const JUNK = 65536;

/** The frames of an MP3, without anything around them. */
export type Frames = {
  /** Where each of them starts, counted from the first. */
  starts: number[];
  rate: number;
  channels: number;
  /** The samples of silence that the encoder says it added, at the rate of the MP3. 0 if it doesn't say. */
  before: number;
  after: number;
};

type Header = { rate: number; channels: number; length: number };

/** Null if this isn't the start of a frame. */
function header(data: Buffer, at: number): Header | null {
  // Sync, MPEG-1 and Layer III. The last bit says whether there is a checksum.
  if (at + 4 > data.length || data[at] !== 0xff || (data[at + 1]! & 0xfe) !== 0xfa) return null;
  const bits = data[at + 2]!, bitrate = BITRATES[bits >> 4], rate = FILE_RATES[bits >> 2 & 3];
  if (!bitrate || !rate) return null;
  return { rate, channels: data[at + 3]! >> 6 === 3 ? 1 : 2, length: Math.floor(144_000 * bitrate / rate) + (bits >> 1 & 1) };
}

/** The size of the ID3v2 tag here, which holds the title and often a picture. 0 if there is none. */
function tagLength(data: Buffer, at: number) {
  if (data.toString('latin1', at, at + 3) !== 'ID3' || at + 10 > data.length) return 0;
  const size = [6, 7, 8, 9].reduce((sum, n) => sum * 128 + (data[at + n]! & 127), 0);
  return 10 + size + (data[at + 5]! & 16 ? 10 : 0);
}

/** Finds the frames with sound, and gives them without any tags. Null if this isn't an MP3, or one with anything unusual in it. */
export function findFrames(data: Buffer): { data: Buffer; frames: Frames } | null {
  let at = 0;
  for (let length; (length = tagLength(data, at)); at += length);
  // Some files have a little junk here. Three frames in a row are no coincidence.
  const real = (at: number) => {
    for (let n = 0; n < 3; n++) {
      const frame = header(data, at);
      if (!frame) return n > 0 && at === data.length;
      at += frame.length;
    }
    return true;
  };
  const last = at + JUNK;
  while (!real(at)) if (++at > last || at >= data.length) return null;

  const { rate, channels, length } = header(data, at)!, starts: number[] = [];
  // The first frame can be without sound, and describe the file instead.
  const info = data.subarray(at, at + length);
  const place = 4 + (channels === 1 ? 17 : 32), name = info.toString('latin1', place, place + 4);
  let before = 0, after = 0;
  if (name === 'Xing' || name === 'Info') {
    const flags = info.readUInt32BE(place + 4);
    const encoder = place + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
    // Only some encoders say how much silence they added.
    if (/^(LAME|Lav[cf])/.test(info.toString('latin1', encoder, encoder + 4)) && encoder + 24 <= info.length) {
      const both = info.readUIntBE(encoder + 21, 3);
      before = both >> 12;
      after = both & 4095;
    }
    at += length;
  } else if (info.toString('latin1', 36, 40) === 'VBRI') at += length;

  for (let frame; (frame = header(data, at)) && at + frame.length <= data.length; at += frame.length) {
    if (frame.rate !== rate || frame.channels !== channels) return null;
    starts.push(at);
  }
  // What follows has to be a tag, or the rest of a frame that was cut off. Otherwise the file is damaged, and ffmpeg may find more in it.
  const rest = data.subarray(at), cutOff = header(data, at);
  const harmless = rest.length < 4 || cutOff || /^(TAG|ID3|APETAGEX|LYRICSBEGIN)/.test(rest.toString('latin1', 0, 11)) || rest.every(byte => !byte);
  if (!starts.length || !harmless) return null;
  const first = starts[0]!;
  return { data: data.subarray(first, at), frames: { starts: starts.map(start => start - first), rate, channels, before, after } };
}

const divisor = (a: number, b: number): number => b ? divisor(b, a % b) : a;

/**
 * Maps times in a song to places in its MP3, where these are all the frames, `length` bytes together.
 * `offset` is where they start in the file that is served.
 * `skip` is how many samples come before the song once decoded, at `sampleRate`, and `totalSamples` how long it is.
 */
export function mapSong(length: number, { starts, rate }: Frames, sampleRate: number, skip: number, totalSamples: number, offset = 0): Chunk[] {
  const samples = FRAME * sampleRate / rate, chunkSamples = CHUNK * sampleRate;
  // Every range has to start on a whole sample after the browser has converted it, or it is a fraction of a sample away from the one before.
  // From 44100 to 48000 that is every 49 frames.
  const step = rate / divisor(rate, FRAME * sampleRate);
  return Array.from({ length: Math.ceil(totalSamples / chunkSamples) }, (_, n) => {
    const start = skip + n * chunkSamples, end = Math.min(start + chunkSamples, skip + totalSamples);
    const first = Math.max(0, Math.floor((start / samples - RUN_IN) / step) * step), last = Math.min(starts.length, Math.ceil(end / samples) + RUN_OUT);
    const from = starts[first]!;
    return {
      time: n * CHUNK, from: offset + from, bytes: (starts[last] ?? length) - from, skip: start - Math.round(first * samples), samples: Math.round((last - first) * samples),
    };
  });
}
