// Cuts one song into chunks, next to the song itself: npm run convert -- "/path/to/song.mp3"
// With --waveform it also writes waveform.bin, for a page that draws the song.
import { readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { makeChunks } from '../src/transcode.ts';

const waveform = process.argv.includes('--waveform'), song = process.argv.slice(2).find(argument => argument !== '--waveform');
if (!song) {
  console.error('Usage: npm run convert -- [--waveform] "/path/to/song.mp3"');
  process.exit(1);
}
// npm runs this from the project folder, but the path may have been typed somewhere else.
const source = resolve(process.env.INIT_CWD ?? '.', song), dir = dirname(source);
const made = async () => (await readdir(dir)).filter(file => /^(\d+\.mp3|manifest\.json(\.part)?|waveform\.bin)$/.test(file));

const existing = await made();
if (existing.length) {
  console.error(`${dir} already has ${existing.slice(0, 3).join(', ')}${existing.length > 3 ? ' and more' : ''}. Move or delete them first, so that no song is overwritten.`);
  process.exit(1);
}
try {
  const { manifest: { chunks, totalSamples, sampleRate }, reportedSeconds } = await makeChunks(source, dir, { waveform }), seconds = totalSamples / sampleRate;
  console.log(`${chunks.length} chunks and manifest.json, ${seconds.toFixed(1)} seconds, in ${dir}`);
  if (reportedSeconds && seconds < reportedSeconds * .95) console.warn(`The file says it is about ${reportedSeconds.toFixed(1)} seconds long. Check the result, because the file may be damaged.`);
} catch (error) {
  // None of these were there before.
  for (const file of await made()) await rm(join(dir, file));
  console.error(`That didn't work: ${(error as Error).message}`);
  process.exit(1);
}
