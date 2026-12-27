/**
 * Describes a song: one MP3, and a map from times in the song to places in that file. The server writes it and the player reads it.
 * Counts of samples are per channel, at `sampleRate`.
 */
export type Manifest = {
  version: 5;
  /** Samples per second once decoded, which is what the player's `AudioContext` has to run at. */
  sampleRate: number;
  /** Samples per second in the MP3 itself. The browser converts them to `sampleRate`. */
  fileRate: number;
  channels: number;
  /** Of the song, without the padding that MP3 adds. What the file has after that is never played. */
  totalSamples: number;
  /** Chunk n starts at exactly n * chunkSamples, which is 5 seconds. All are this long except the last. */
  chunkSamples: number;
  /** Where the MP3 is, relative to the manifest. `prepareSong` puts it next to it, but any relative or absolute address works. */
  file: string;
  /** Of the whole MP3, in hex. With `sampleRate` and the time of a chunk it is the name the player keeps that chunk under, whatever the address. */
  sha256: string;
  chunks: Chunk[];
  /** For drawing the song, if the server was asked for it. The player itself doesn't use it. */
  waveform?: {
    samplesPerPoint: number;
    /**
     * File name, next to the manifest. It holds signed bytes, where 127 is full volume. For each channel in turn:
     * the lowest value of every point, then the highest of every point, then the average loudness (RMS) of every point.
     */
    file: string;
  };
};

/** A manifest this code can't read, because it was made by another version of it. */
export class OtherVersion extends Error {}

/** Where to find a part of the song in the MP3. The bytes start a little before it, because MP3 frames can't be decoded properly without those before. */
export type Chunk = {
  /** Where it starts in the song, in seconds. */
  time: number;
  /** The first byte to get. */
  from: number;
  /** How many bytes to get. */
  bytes: number;
  /** How many samples to leave out once those are decoded, to be at `time`. For the first chunk that is the padding at the start of the MP3. */
  skip: number;
  /** How many samples the bytes decode to, for planning memory. */
  samples: number;
};

/**
 * Packs a manifest into the bytes of `manifest.bin`. First a line with the size of the JSON in bytes, as text.
 * Then the JSON and a newline, with everything but the chunks, only how many there are. The size says where it ends, so it can have newlines in it.
 * Then for each chunk: how far `from` is after the one before, `bytes`, `skip` and `samples`.
 * Numbers take 7 bits per byte, the lowest first, and all their bytes except the last have the highest bit set. `time` isn't stored, because it follows from the place.
 */
export function encodeManifest({ chunks, ...rest }: Manifest): Uint8Array<ArrayBuffer> {
  const table: number[] = [];
  let before = 0;
  for (const { from, bytes, skip, samples } of chunks) {
    for (let value of [from - before, bytes, skip, samples]) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`A manifest can't hold ${value}.`);
      // Not with >>, which only works up to 32 bits.
      for (; value > 127; value = Math.floor(value / 128)) table.push(value % 128 + 128);
      table.push(value);
    }
    before = from;
  }
  const encoder = new TextEncoder(), json = JSON.stringify({ ...rest, chunks: chunks.length });
  const header = encoder.encode(`${encoder.encode(json).length}\n${json}\n`), all = new Uint8Array(header.length + table.length);
  all.set(header);
  all.set(table, header.length);
  return all;
}

/** Reads what `encodeManifest` made. Throws `OtherVersion` if that was another version, and any other error if the data is damaged. */
export function decodeManifest(data: ArrayBuffer | Uint8Array): Manifest {
  const all = data instanceof Uint8Array ? data : new Uint8Array(data), text = (from: number, to: number) => new TextDecoder().decode(all.subarray(from, to));
  const damaged = () => new Error('The manifest is damaged, or not all of it is there.');
  // Older manifests are nothing but JSON, which starts with a bracket and not with a number.
  const old = all[0] === 123, line = all.indexOf(10), size = old ? '' : text(0, Math.max(0, line));
  if (!old && !/^\d+$/.test(size)) throw damaged();
  const start = old ? 0 : line + 1, end = old ? all.length : start + Number(size);
  if (!old && all[end] !== 10) throw damaged();
  const { chunks: count, ...rest } = JSON.parse(text(start, end)) as Omit<Manifest, 'chunks'> & { chunks: number };
  if (rest.version !== 5) throw new OtherVersion(`This version of wgp can't read version ${rest.version} of the manifest. The song has to be prepared again.`);
  let at = end + 1, before = 0;
  const number = () => {
    for (let value = 0, unit = 1; at < all.length; unit *= 128) {
      const byte = all[at++]!;
      value += byte % 128 * unit;
      if (byte < 128) return value;
    }
    throw damaged();
  };
  const chunks: Chunk[] = [];
  while (at < all.length) {
    const from = before += number(), bytes = number(), skip = number(), samples = number();
    chunks.push({ time: chunks.length * rest.chunkSamples / rest.sampleRate, from, bytes, skip, samples });
  }
  if (old || chunks.length !== count) throw damaged();
  return { ...rest, chunks };
}
