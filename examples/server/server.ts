// Takes uploads, prepares them with wgp and serves them, for example to the page in ../vue. Start it with `node examples/server/server.ts`.
// It has no accounts, so it only listens to this computer.
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { openSongFile } from '@suldashi/wgp/serve';
import { makeChunks, UnreadableAudio } from '@suldashi/wgp/transcode';

/** What a page gets to know about a song, next to its manifest. */
type Song = { id: string; title: string; added: number };

const PORT = 3100, MAX_BYTES = 500e6;
/** Every song has a folder here, with the upload, its chunks and manifest, and song.json. */
const SONGS = join(import.meta.dirname, 'songs');
await mkdir(SONGS, { recursive: true });

async function listSongs() {
  const songs = await Promise.all((await readdir(SONGS)).map(async id => {
    // Written last, so a song without it isn't ready.
    const json = await readFile(join(SONGS, id, 'song.json'), 'utf8').catch(() => null);
    return json && JSON.parse(json) as Song;
  }));
  return songs.filter(song => !!song).sort((a, b) => a.added - b.added);
}

async function addSong(upload: IncomingMessage, title: string): Promise<Song> {
  const id = randomUUID(), dir = join(SONGS, id), original = join(dir, 'original');
  await mkdir(dir);
  try {
    await pipeline(upload, createWriteStream(original));
    await makeChunks(original, dir, { signal: AbortSignal.timeout(5 * 60_000) });
    const song = { id, title, added: Date.now() };
    await writeFile(join(dir, 'song.json'), JSON.stringify(song));
    return song;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

async function api(request: IncomingMessage, response: ServerResponse) {
  const { pathname, searchParams } = new URL(request.url!, 'http://localhost');

  if (pathname === '/api/songs' && request.method === 'GET') return send(response, 200, await listSongs());

  if (pathname === '/api/songs' && request.method === 'POST') {
    const bytes = Number(request.headers['content-length']);
    if (!bytes || bytes > MAX_BYTES) return send(response.setHeader('connection', 'close'), 413, { error: 'The file is empty or larger than 500 MB.' });
    return send(response, 201, await addSong(request, searchParams.get('title') || 'Untitled'));
  }

  const [, id, name] = /^\/api\/songs\/([\w-]+)\/([^/]+)$/.exec(pathname) ?? [];
  // In an app with accounts, check here whether the listener may hear this song.
  const file = id && name && request.method === 'GET' ? await openSongFile(join(SONGS, id), name) : null;
  if (!file) return send(response, 404, { error: 'Not found.' });
  response.writeHead(200, file.headers);
  await pipeline(file.stream, response).catch(() => {}); // the player often cancels a download
}

createServer((request, response) => {
  api(request, response).catch(error => {
    if (error instanceof UnreadableAudio) return send(response, 415, { error: 'This isn\'t audio we can read. Use MP3, WAV, FLAC, M4A or OGG.' });
    console.error(error);
    if (response.headersSent) response.destroy();
    else send(response, 500, { error: 'Something went wrong on the server.' });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`Songs are at http://localhost:${PORT}/api/songs`));
