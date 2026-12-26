import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Finds a file the player asked for in a song's folder. Null if there is no such file, or if it isn't the player's to have.
 * Works with any web server: check that the listener may hear the song, then send these headers and the stream.
 */
export async function openSongFile(dir: string, file: string) {
  if (!/^(manifest\.json|\d+\.mp3)$/.test(file)) return null;
  const path = join(dir, file), info = await stat(path).catch(() => null);
  if (!info) return null;
  return {
    headers: {
      'content-type': file.endsWith('.json') ? 'application/json; charset=utf-8' : 'audio/mpeg',
      'content-length': info.size,
      'x-content-type-options': 'nosniff',
      // A song's files never change, so browsers can keep them for good.
      'cache-control': 'private, max-age=31536000, immutable',
    },
    stream: createReadStream(path),
  };
}
