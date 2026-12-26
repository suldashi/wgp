import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { Clock } from '../src/clock.ts';

/** In milliseconds. `sound` is how much was really played, which stands still while the context is suspended. */
let now = 0, sound = 0, latency = 28;
const context = {
  state: 'running', baseLatency: .005,
  /** In blocks of 10 ms. */
  get currentTime() { return Math.floor(sound / 10) / 100; },
  /** Rounded to 8 ms, up or down, like Chrome does. */
  get outputLatency() { return (Math.floor(latency / 8) + now % 2) * .008; },
};
let clock: Clock;
beforeEach(() => {
  now = 5000; sound = 0; latency = 28; context.state = 'running';
  mock.method(performance, 'now', () => now);
  clock = new Clock(context as unknown as AudioContext);
});
afterEach(() => mock.restoreAll());

/** Looks every `step` ms, and returns how far off each answer is, in ms. It may only go back if `back`: at the start, and after an interruption. */
function listen(ms: number, { step = 3, back = false } = {}) {
  const off: number[] = [];
  let last = -Infinity;
  for (let t = 0; t < ms; t += step) {
    now += step;
    if (context.state === 'running') sound += step;
    const heard = clock.now() * 1000;
    assert.ok(back || heard >= last, `went back from ${last} to ${heard}`);
    last = heard;
    off.push(heard - (sound - latency));
  }
  return off;
}
const spread = (list: number[]) => Math.max(...list) - Math.min(...list);

test('moves evenly, although the audio clock doesn\'t', () => {
  listen(1000, { back: true });
  const off = listen(10_000);
  assert.ok(spread(off) < 1, `${spread(off)} ms`);
  // Half a block, because the audio clock is on average that much behind.
  assert.ok(off.every(ms => Math.abs(ms + 5) < 2), `${Math.min(...off)} to ${Math.max(...off)} ms`);
});

test('stands still while the context does, and is right again soon after', () => {
  listen(2000, { back: true });
  context.state = 'suspended';
  clock.now();
  assert.ok(spread(listen(3000, { back: true })) < 10, 'only the rounding is left');
  context.state = 'running';
  const off = listen(1000, { back: true });
  assert.ok(off.every(ms => Math.abs(ms) < 20), `${Math.min(...off)} to ${Math.max(...off)} ms`);
  assert.ok(off.slice(-100).every(ms => Math.abs(ms + 5) < 2));
});

test('follows at once when the sound goes to a slower device', () => {
  listen(2000, { back: true });
  latency = 180;
  const off = listen(1000, { back: true });
  assert.ok(off.every(ms => Math.abs(ms) < 20), `${Math.min(...off)} to ${Math.max(...off)} ms`);
  assert.ok(off.slice(-100).every(ms => Math.abs(ms + 5) < 2));
});
