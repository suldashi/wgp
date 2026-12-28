// Runs in the browser. `browser.test.ts` calls these and judges what they return.
import { download } from '../../src/net.ts';
import { Player } from '../../src/player.ts';

const BLOCK = 16384, RATE = 48000, TONE = 2 * Math.PI * 440 / RATE, PEAK = .36;
/** The encoder turns everything down to this, at 160 kbit/s and less. */
const LOUDNESS = .95;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: string, done: () => boolean) {
  for (const start = performance.now(); !done(); await sleep(10)) if (performance.now() - start > 10_000) throw new Error(`Waited too long until ${what}.`);
}

let context: AudioContext, player: Player, blocks: Float32Array[] = [];

async function open(songs: string[]) {
  context = new AudioContext({ sampleRate: RATE });
  document.querySelector('button')!.onclick = () => { void context.resume(); };
  player = await Player.open(context, songs);
  player.output.disconnect(); // Tests are silent.
  // Old, but an `AudioWorklet` can't be used for this: Chromium leaves some blocks out of it, which looks like clicks that nobody hears.
  // With the largest blocks, the page can be busy for a moment without losing any.
  const recorder = context.createScriptProcessor(BLOCK, 1, 1);
  recorder.onaudioprocess = ({ inputBuffer }) => { blocks.push(inputBuffer.getChannelData(0).slice()); };
  // Browsers may only run what leads to the speakers. The recorder gives them silence.
  player.output.connect(recorder).connect(context.destination);
}

/** Everything heard so far. */
async function recorded() {
  // A block is only given once it is full, and up to two can be on their way.
  await sleep(3 * BLOCK / RATE * 1000);
  const sound = new Float32Array(blocks.length * BLOCK);
  blocks.forEach((block, n) => sound.set(block, n * BLOCK));
  return sound;
}

/** Makes a mark in the recording, a while before any other sound. Returns when that is on the audio clock. */
async function mark() {
  await until('the sound is on', () => context.state === 'running');
  const source = context.createConstantSource(), at = Math.ceil((context.currentTime + .1) * RATE) / RATE;
  source.connect(player.output);
  source.start(at);
  source.stop(at + .01);
  await sleep(300);
  return at;
}

/** The loudest sample, and the sharpest bend between three samples, which is what a click is. */
async function judge() {
  const sound = await recorded();
  let peak = 0, bend = 0, at = 0;
  for (let i = 1; i < sound.length - 1; i++) {
    peak = Math.max(peak, Math.abs(sound[i]!));
    const here = Math.abs(sound[i - 1]! + sound[i + 1]! - 2 * sound[i]!);
    if (here > bend) { bend = here; at = i; }
  }
  // Right between two blocks it may be the recorder that lost one, and not the player.
  return { peak, bend, where: `sample ${at % BLOCK} of a block of ${BLOCK}`, state: player.state };
}

async function play() {
  player.play();
  await until('it plays', () => player.state === 'playing');
}

/** Different every time, but the same in every run. */
const wait = (n: number) => sleep(35 + n * 17 % 40);

const checks = {
  open,

  /** Plays over a join between two chunks and one between two songs. */
  async joins() {
    const marked = await mark();
    player.seek(4500);
    let run: { at: number; startedAt: number } | undefined;
    player.on('state', ({ to }) => {
      const { at, run: current } = player as unknown as { at: number; run: { startedAt: number } };
      if (to === 'playing') run ??= { at, startedAt: current.startedAt };
    });
    await play();
    // Not at the join itself, where it stands still for up to 50 ms.
    await until('the second song is heard', () => player.track === 1);
    // How far `position` is from moving along evenly.
    const ahead: number[] = [];
    for (let i = 0; i < 40; i++) {
      await sleep(40);
      ahead.push(player.position - performance.now());
    }
    const sound = await recorded(), start = sound.findIndex(sample => sample > .5) + Math.round((run!.startedAt - marked) * RATE);
    const edge = player.tracks[0]!.totalSamples - run!.at;
    let off = 0, offAtEdge = 0;
    // After it has faded in.
    for (let i = RATE * .02; i < RATE * 2; i++) {
      const here = Math.abs(sound[start + i]! / LOUDNESS - PEAK * Math.sin(TONE * (run!.at + i)));
      if (Math.abs(i - edge) < 1200) offAtEdge = Math.max(offAtEdge, here); else off = Math.max(off, here);
    }
    return { off, offAtEdge, unsteady: Math.max(...ahead) - Math.min(...ahead) };
  },

  async pausing() {
    await play();
    for (let n = 0; n < 40; n++) {
      player.pause();
      await wait(n);
      player.play();
      await wait(n + 1);
    }
    return judge();
  },

  async seeking() {
    await play();
    for (let n = 0; n < 60; n++) {
      player.seek(n * 377 % 5000);
      await wait(n);
    }
    return judge();
  },

  async scrubbing() {
    await play();
    for (let n = 0; n < 60; n++) {
      player.scrub(n * 377 % 5000);
      if (n % 10 === 9) player.endScrub();
      await wait(n);
    }
    player.scrub(1000);
    player.endScrub();
    return judge();
  },

  async winding() {
    await play();
    for (let n = 0; n < 20; n++) {
      player.wind(n % 2 ? -4 : 4);
      await sleep(200 + n * 17 % 40);
      if (n % 3) player.wind(0);
      await wait(n);
    }
    player.wind(0);
    return judge();
  },

  /** Plays over joins at other speeds, and then changes the speed again and again. */
  async speeds() {
    await play();
    const rates: number[] = [], along = () => player.position + (player.track ? player.tracks[0]!.totalSamples / RATE * 1000 : 0);
    for (const speed of [.25, .6, 1.5, 4]) {
      player.speed = speed;
      player.select(0);
      player.seek(4800);
      await sleep(400);
      const from = along(), since = performance.now();
      await sleep(900);
      rates.push((along() - from) / (performance.now() - since) / speed);
    }
    for (let n = 0; n < 30; n++) {
      player.speed = [.25, 1, 2, .7, 4][n % 5]!;
      await wait(n);
    }
    player.speed = 1.3;
    await sleep(300);
    const sound = await recorded(), periods: number[] = [];
    // How far apart the waves are, which is the pitch.
    for (let i = 1, last = 0; i < sound.length; i++) if (sound[i - 1]! < 0 && sound[i]! >= 0) { periods.push(i - last); last = i; }
    periods.sort((a, b) => a - b);
    return { ...await judge(), rates, period: periods[periods.length >> 1]! };
  },

  /** What the errors say for a file on another origin, one that is redirected there, and a server that isn't there. */
  async blocked() {
    const elsewhere = location.origin.replace('127.0.0.1', 'localhost');
    const said = (url: string) => download(fetch, url, new AbortController().signal).then(() => 'nothing', (error: Error) => error.message);
    return { origin: location.origin, elsewhere: await said(`${elsewhere}/song/encoded-0/song.mp3`), redirected: await said('/moved'), gone: await said('http://localhost:1/0.mp3') };
  },

  /** Jumps to parts that aren't decoded yet, on a device that is slow at it. */
  async slowDecoding() {
    const decode = context.decodeAudioData.bind(context);
    context.decodeAudioData = async (data: ArrayBuffer) => { await sleep(150); return decode(data); };
    player.select(1);
    await play();
    let buffered = 0;
    player.on('state', ({ to }) => { if (to === 'buffering') buffered++; });
    for (let n = 0; n < 15; n++) {
      player.seek(n * 23_000 % 60_000);
      await sleep(250 + n * 17 % 40);
    }
    await until('it plays again', () => player.state === 'playing');
    await sleep(200);
    return { ...await judge(), buffered };
  },
};

export type Checks = typeof checks;
Object.assign(globalThis, { checks });
