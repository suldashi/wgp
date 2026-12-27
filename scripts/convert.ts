// Prepares one song: npm run convert -- "/path/to/song.flac"
// It writes song.mp3 and manifest.bin next to the song itself, which it leaves alone.
// With --bitrate=128 it uses another bitrate, with --preserve-mp3 an MP3 is copied exactly as it is, and with --waveform it also writes waveform.bin, for a page that draws the song.
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { prepareSong } from '../src/transcode.ts';

const { values: { bitrate, waveform, 'preserve-mp3': preserveMp3 }, positionals: [song] } = parseArgs({ allowPositionals: true, options: { bitrate: { type: 'string' }, waveform: { type: 'boolean' }, 'preserve-mp3': { type: 'boolean' } } });
if (!song) {
  console.error('Usage: npm run convert -- [--bitrate=192] [--preserve-mp3] [--waveform] "/path/to/song.flac"');
  process.exit(1);
}
// npm runs this from the project folder, but the path may have been typed somewhere else.
const source = resolve(process.env.INIT_CWD ?? '.', song), dir = dirname(source);
try {
  const { manifest: { totalSamples, sampleRate }, reencoded, reportedSeconds } = await prepareSong(source, dir, { waveform, preserveMp3, bitrate: bitrate ? Number(bitrate) : undefined });
  const seconds = totalSamples / sampleRate;
  console.log(`song.mp3 and manifest.bin, ${seconds.toFixed(1)} seconds, ${reencoded ? 'encoded' : 'with the sound of the original'}, in ${dir}`);
  if (reportedSeconds && seconds < reportedSeconds * .95) console.warn(`The file says it is about ${reportedSeconds.toFixed(1)} seconds long. Check the result, because the file may be damaged.`);
} catch (error) {
  console.error(`That didn't work: ${(error as Error).message}`);
  process.exit(1);
}
