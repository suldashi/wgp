/** Describes a song that was cut into chunks. The server writes it and the player reads it. */
export type Manifest = {
  version: 4;
  /** Samples per second, in every chunk. Counts of samples below are per channel. */
  sampleRate: number;
  channels: number;
  totalSamples: number;
  /** Chunk n starts at exactly n * chunkSamples. All are this long except the last. */
  chunkSamples: number;
  /**
   * Every file also has this much sound before and after its chunk: more of the song or, where the song starts or ends,
   * a made-up continuation of it. Compression is least accurate at the edges of a file, so the player leaves those parts out.
   */
  overlapSamples: number;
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

export type Chunk = {
  /** Where the file is, relative to the manifest. `makeChunks` puts it next to it, so this is only a name, but any relative or absolute address works. */
  file: string;
  /** The size of the file. */
  bytes: number;
  /** Of the file, in hex. The same hash is the same audio, whatever its address. */
  sha256: string;
};
