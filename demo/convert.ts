// Cuts one song into chunks, next to the song itself: npm run convert -- "/path/to/song.mp3"
import { readdir, rm } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { makeChunks } from '../src/transcode.ts';

const song = process.argv[2];
if (!song) {
  console.error('Usage: npm run convert -- "/path/to/song.mp3"');
  process.exit(1);
}
// npm runs this from the project folder, but the path may have been typed somewhere else.
const source = resolve(process.env.INIT_CWD ?? '.', song), dir = dirname(source), extension = extname(source).slice(1).toLowerCase();
const made = async () => (await readdir(dir)).filter(file => /^(\d+\.mp3|manifest\.json(\.part)?)$/.test(file));

const existing = await made();
if (existing.length) {
  console.error(`${dir} already has ${existing.slice(0, 3).join(', ')}${existing.length > 3 ? ' and more' : ''}. Move or delete them first, so that no song is overwritten.`);
  process.exit(1);
}
try {
  const { chunks, totalSamples, sampleRate } = await makeChunks(source, ['m4a', 'mp4'].includes(extension) ? 'mov' : extension, 2, dir);
  console.log(`${chunks.length} chunks and manifest.json, ${(totalSamples / sampleRate).toFixed(1)} seconds, in ${dir}`);
} catch (error) {
  // None of these were there before.
  for (const file of await made()) await rm(join(dir, file));
  console.error(`That didn't work: ${(error as Error).message}`);
  process.exit(1);
}
