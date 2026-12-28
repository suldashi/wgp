// Prepares one song: npm run convert -- "/path/to/song.flac"
// It writes song.mp3 and manifest.json next to the song itself, which it leaves alone.
// With --bitrate=128 it uses another bitrate, with --force-reencode an MP3 is encoded too, and not copied as it is, and with --waveform it also writes waveform.bin, for a page that draws the song.
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { prepareSong } from '../src/transcode.ts';

const { values: { bitrate, waveform, 'force-reencode': forceReencode }, positionals: [song] } = parseArgs({ allowPositionals: true, options: { bitrate: { type: 'string' }, waveform: { type: 'boolean' }, 'force-reencode': { type: 'boolean' } } });
if (!song) {
  console.error('Usage: npm run convert -- [--bitrate=192] [--force-reencode] [--waveform] "/path/to/song.flac"');
  process.exit(1);
}
// npm runs this from the project folder, but the path may have been typed somewhere else.
const source = resolve(process.env.INIT_CWD ?? '.', song), dir = dirname(source);
try {
  const { manifest, reencoded, reportedSeconds } = await prepareSong(source, dir, { waveform, forceReencode, bitrate: bitrate ? Number(bitrate) : undefined });
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const seconds = manifest.totalSamples / manifest.sampleRate;
  console.log(`song.mp3 and manifest.json, ${seconds.toFixed(1)} seconds, ${reencoded ? 'encoded' : 'copied'}, in ${dir}`);
  if (reportedSeconds && seconds < reportedSeconds * .95) console.warn(`The file says it is about ${reportedSeconds.toFixed(1)} seconds long. Check the result, because the file may be damaged.`);
} catch (error) {
  console.error(`That didn't work: ${(error as Error).message}`);
  process.exit(1);
}
