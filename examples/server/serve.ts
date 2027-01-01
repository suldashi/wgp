import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const TYPES: Record<string, string> = { json: 'application/json; charset=utf-8', bin: 'application/octet-stream', mp3: 'audio/mpeg' };

/**
 * Finds a file the player asked for in a song's folder. Null if there is no such file, or if it isn't the player's to have.
 * Works with any web server: check that the listener may hear the song, then send these headers and the stream.
 * Send it with `pipeline` from `node:stream`, not `pipe`, which leaves the file open whenever the player cancels a download.
 * Send its `status` too, and give it the request's Range header, because the player asks for the MP3 in parts.
 */
export async function openSongFile(dir: string, file: string, range?: string): Promise<{ status: number; headers: Record<string, string | number>; stream: Readable } | null> {
  if (!/^(manifest\.json|waveform\.bin|song\.mp3)$/.test(file)) return null;
  const path = join(dir, file), info = await stat(path).catch(() => null);
  if (!info) return null;
  const headers = {
    'content-type': TYPES[file.split('.')[1]!]!,
    'content-length': info.size,
    'accept-ranges': 'bytes',
    'x-content-type-options': 'nosniff',
    // A song's files never change, so browsers can keep them for good.
    'cache-control': 'private, max-age=31536000, immutable',
  };
  // Only the simple kind that the player uses. For any other, sending the whole file is a valid answer.
  const [, first, last] = /^bytes=(\d+)-(\d*)$/.exec(range ?? '') ?? [];
  if (first === undefined) return { status: 200, headers, stream: createReadStream(path) };
  const start = Number(first), end = Math.min(last ? Number(last) : Infinity, info.size - 1);
  if (last && Number(last) < start) return { status: 200, headers, stream: createReadStream(path) };
  if (start >= info.size) return { status: 416, headers: { 'content-range': `bytes */${info.size}`, 'content-length': 0 }, stream: Readable.from([]) };
  return {
    status: 206,
    headers: { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${info.size}` },
    stream: createReadStream(path, { start, end }),
  };
}
