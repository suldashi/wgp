import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

const TYPES: Record<string, string> = { json: 'application/json; charset=utf-8', bin: 'application/octet-stream', mp3: 'audio/mpeg' };

/**
 * Finds a file the player asked for in a song's folder. Null if there is no such file, or if it isn't the player's to have.
 * Works with any web server: check that the listener may hear the song, then send these headers and the stream.
 * Send it with `pipeline` from `node:stream`, not `pipe`, which leaves the file open whenever the player cancels a download.
 */
export async function openSongFile(dir: string, file: string) {
  if (!/^(manifest\.json|waveform\.bin|\d+\.mp3)$/.test(file)) return null;
  const path = join(dir, file), info = await stat(path).catch(() => null);
  if (!info) return null;
  return {
    headers: {
      'content-type': TYPES[file.split('.')[1]!]!,
      'content-length': info.size,
      'x-content-type-options': 'nosniff',
      // A song's files never change, so browsers can keep them for good.
      'cache-control': 'private, max-age=31536000, immutable',
    },
    stream: createReadStream(path),
  };
}
