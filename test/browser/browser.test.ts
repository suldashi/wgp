// Plays tones in real browsers, records them and looks for clicks, gaps and sounds that add up. Silent: nothing goes to the speakers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { after, before, describe, test } from 'node:test';
import { chromium, firefox, webkit, type Browser } from 'playwright';
import { openSongFile } from '../../examples/server/serve.ts';
import { prepareSong } from '../../src/transcode.ts';
import type { Checks } from './page.ts';

const RATE = 48000, ROOT = join(import.meta.dirname, '../..');
/** Just into its second chunk, and then a long one that goes on with the same tone. In samples. */
const SONGS = [RATE * 5.5 + 77, RATE * 60];

/** Songs that were encoded, and MP3s that could keep their sound, at the rate of the player and at another one. With what the names of their folders start with. */
const KINDS = { encoded: 'encoded-', 'MP3 at 48000': 'mp3-48000-', 'MP3 at 44100': 'mp3-44100-' };

let dir: string, address: string;

const server = createServer(async (request, response) => {
  const path = new URL(request.url!, 'http://x').pathname;
  try {
    if (path === '/') return response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><button>Start</button><script type="module" src="/test/browser/page.ts"></script>');
    if (path === '/moved') return response.writeHead(302, { location: `${address.replace('127.0.0.1', 'localhost')}/song/encoded-0/song.mp3` }).end();
    if (/^\/(src|test\/browser)\/\w+\.ts$/.test(path)) {
      return response.writeHead(200, { 'content-type': 'text/javascript' }).end(stripTypeScriptTypes(await readFile(join(ROOT, path), 'utf8')));
    }
    const song = /^\/song\/([\w-]+)\//.exec(path)?.[1], file = song && await openSongFile(join(dir, song), basename(path), request.headers.range);
    if (!file) return response.writeHead(404).end();
    response.writeHead(file.status, file.headers);
    await pipeline(file.stream, response).catch(() => {}); // The player often cancels a download.
  } catch {
    response.writeHead(500).end();
  }
});

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wgp-browser-'));
  let from = 0;
  for (const [n, length] of SONGS.entries()) {
    for (const [prefix, rate, args] of [['encoded-', RATE, ['-c:a', 'pcm_f32le', '-f', 'wav']], ['mp3-48000-', 48000, ['-b:a', '128k', '-f', 'mp3']], ['mp3-44100-', 44100, ['-b:a', '128k', '-f', 'mp3']]] as const) {
      const song = join(dir, `${prefix}${n}`), raw = join(dir, 'raw'), source = join(song, 'original');
      await mkdir(song);
      // Made at that rate, because converting it here would move it by a part of a sample.
      const samples = Math.round(length * rate / RATE);
      await writeFile(raw, Float32Array.from({ length: samples }, (_, i) => .36 * Math.sin(2 * Math.PI * 440 * (from / RATE + i / rate))));
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'f32le', '-ar', `${rate}`, '-ac', '1', '-i', raw, ...args, source]);
      const { manifest, reencoded } = await prepareSong(source, song, { bitrate: 160 });
      assert.equal(reencoded, prefix === 'encoded-');
      await writeFile(join(song, 'manifest.json'), JSON.stringify(manifest));
    }
    from += length;
  }
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  server.closeAllConnections();
  await rm(dir, { recursive: true, force: true });
});

const BROWSERS = {
  Chromium: () => chromium.launch({ args: ['--mute-audio'] }),
  Firefox: () => firefox.launch({ firefoxUserPrefs: { 'media.volume_scale': '0.0' } }),
  WebKit: () => webkit.launch(),
};

describe('in real browsers', { concurrency: true }, () => {
  for (const [name, launch] of Object.entries(BROWSERS)) describe(name, { concurrency: false }, () => {
    let browser: Browser;
    before(async () => { browser = await launch(); });
    after(() => browser?.close());

    /** Runs one of the checks in a fresh page. */
    async function run<K extends Exclude<keyof Checks, 'open'>>(check: K, songs = KINDS.encoded) {
      const page = await browser.newPage(), errors: Error[] = [];
      page.on('pageerror', error => errors.push(error));
      try {
        await page.goto(address);
        await page.evaluate(songs => (globalThis as unknown as { checks: Checks }).checks.open([0, 1].map(n => `/song/${songs}${n}/manifest.json`)), songs);
        await page.click('button'); // Browsers only allow sound after a click.
        const result = await page.evaluate(check => (globalThis as unknown as { checks: Record<string, () => unknown> }).checks[check]!(), check as string);
        assert.deepEqual(errors, []);
        return result as Awaited<ReturnType<Checks[K]>>;
      } finally {
        await page.close();
      }
    }

    function clean({ peak, bend, where }: { peak: number; bend: number; where: string }) {
      assert.ok(peak > .3, `there was hardly any sound: ${peak}`);
      assert.ok(peak < .37, `sounds added up to ${peak}`);
      // The tone itself bends by 0.0011, and its fades by about as much. Clicks were above 0.02.
      assert.ok(bend < .004, `it clicked: ${bend}, at ${where}`);
    }

    for (const [kind, songs] of Object.entries(KINDS)) describe(kind, { concurrency: false }, () => {
      test('chunks and songs follow each other on the exact sample, and the position is steady', async t => {
        const { off, offAtEdge, unsteady } = await run('joins', songs);
        t.diagnostic(`${name}: off by ${off.toFixed(4)}, and ${offAtEdge.toFixed(4)} where the songs join, position within ${unsteady.toFixed(1)} ms`);
        // One sample too early or late would be 0.02.
        assert.ok(off < .01, `the sound differs by ${off}`);
        // An MP3 of a sound that is cut off isn't accurate there, whatever plays it. When it is encoded here, it gets more sound around that.
        assert.ok(offAtEdge < (songs === KINDS.encoded ? .01 : .06), `the sound differs by ${offAtEdge} where the songs join`);
        assert.ok(unsteady < 15, `the position jumped by ${unsteady} ms`);
      });

      for (const check of ['pausing', 'seeking', 'scrubbing', 'winding'] as const) test(`${check} doesn't click`, async t => {
        const result = await run(check, songs);
        t.diagnostic(`${name}: peak ${result.peak.toFixed(3)}, bend ${result.bend.toFixed(4)}`);
        clean(result);
        assert.equal(result.state, 'playing');
      });

      test('jumping around while decoding is slow doesn\'t click, and plays on', async t => {
        const result = await run('slowDecoding', songs);
        t.diagnostic(`${name}: peak ${result.peak.toFixed(3)}, bend ${result.bend.toFixed(4)}, buffered ${result.buffered} times`);
        assert.ok(result.buffered > 3, 'it never had to wait');
        clean(result);
      });
    });

    // Only encoded songs: a copied MP3 can end with a few rough samples, which are in the file at any speed.
    test('other speeds keep the pitch and don\'t click, also where chunks and songs join', async t => {
      const result = await run('speeds');
      t.diagnostic(`${name}: peak ${result.peak.toFixed(3)}, bend ${result.bend.toFixed(4)}, speeds ${result.rates.map(rate => rate.toFixed(3))}, period ${result.period}`);
      clean(result);
      assert.equal(result.period, 109); // 48000 / 440
      for (const rate of result.rates) assert.ok(Math.abs(rate - 1) < .05, `it moved at ${rate} times the speed`);
      assert.equal(result.state, 'playing');
    });

    test('says so when CORS is the problem, and only then', async () => {
      const { origin, elsewhere, redirected, gone } = await run('blocked');
      for (const message of [elsewhere, redirected]) assert.ok(message.includes('CORS') && message.includes(`Access-Control-Allow-Origin: ${origin}`), message);
      assert.doesNotMatch(gone, /CORS|nothing/);
    });
  });
});
