/** Describes a song that was cut into chunks. The server writes it and the player reads it. */
export type Manifest = {
  version: 2;
  /** Samples per second, in every chunk. Counts of samples below are per channel. */
  sampleRate: number;
  channels: number;
  totalSamples: number;
  /** Chunk n starts at exactly n * chunkSamples. All are this long except the last. */
  chunkSamples: number;
  /**
   * Every file also has this much of the song before and after its chunk, except where the song starts or ends.
   * Compression is least accurate at the edges of a file, so the player leaves those parts out.
   */
  overlapSamples: number;
  /** File names, next to the manifest. */
  chunks: string[];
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
