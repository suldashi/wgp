// A page to try the player on: npm run demo -- "/path/to/song.mp3" "/path/to/another.mp3"
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { openSongFile } from '../src/serve.ts';
import { makeChunks } from '../src/transcode.ts';

const songs = process.argv.slice(2), port = Number(process.env.PORT ?? 4000);
if (!songs.length) {
  console.error('Usage: npm run demo -- "/path/to/song.mp3" ["/path/to/another.mp3" ...]');
  process.exit(1);
}
const dir = await mkdtemp(join(tmpdir(), 'wgp-demo-'));
const clean = () => rm(dir, { recursive: true, force: true });
// Stays on, because npm can pass Ctrl+C on a second time, which would otherwise cut the cleaning short.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, async () => { await clean(); process.exit(); });

try {
  for (const [n, song] of songs.entries()) {
    console.log(`Preparing ${basename(song)}`);
    // npm runs this from the project folder, but the path may have been typed somewhere else.
    const source = resolve(process.env.INIT_CWD ?? '.', song), extension = extname(song).slice(1).toLowerCase();
    await mkdir(join(dir, `${n}`));
    await makeChunks(source, extension === 'm4a' ? 'mov' : extension, 2, join(dir, `${n}`));
  }
} catch (error) {
  await clean();
  throw error;
}

createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url!, 'http://x'), name = basename(pathname);
    if (pathname === '/') {
      return response.writeHead(200, { 'content-type': 'text/html' }).end(await readFile(join(import.meta.dirname, 'index.html')));
    }
    if (pathname.startsWith('/src/') && name.endsWith('.ts')) {
      const code = stripTypeScriptTypes(await readFile(join(import.meta.dirname, '../src', name), 'utf8'));
      return response.writeHead(200, { 'content-type': 'text/javascript' }).end(code);
    }
    if (pathname === '/playlist.json') {
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(songs.map((_, n) => `/song/${n}/manifest.json`)));
    }
    const song = /^\/song\/(\d+)\//.exec(pathname)?.[1];
    const file = song && await openSongFile(join(dir, song), name);
    if (!file) return response.writeHead(404).end();
    // The next run may be another song at the same address.
    response.writeHead(200, { ...file.headers, 'cache-control': 'no-store' });
    // Unlike `pipe`, this closes the file when the player cancels a download, which it often does.
    await pipeline(file.stream, response).catch(() => {});
  } catch {
    response.writeHead(404).end();
  }
}).listen(port, () => {
  const network = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal);
  console.log(`On this computer: http://localhost:${port}`);
  if (network) console.log(`On a phone on the same Wi-Fi: http://${network.address}:${port}`);
});
