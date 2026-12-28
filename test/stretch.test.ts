import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Sound, Stretch } from '../src/stretch.ts';

const RATE = 48000;

/** Stretches `seconds` of a sound, given by its left and right sample at any place. */
function stretch(speed: number, seconds: number, sound: (i: number) => [number, number]) {
  const stretch = new Stretch(RATE), left: number[] = [], right: number[] = [];
  const read = (from: number, to: number): Sound => {
    assert.ok(from >= 0, 'looked before the start');
    const parts = Array.from({ length: to - from }, (_, i) => sound(from + i));
    return [Float32Array.from(parts, ([l]) => l), Float32Array.from(parts, ([, r]) => r)];
  };
  for (let at = 0; at < seconds * RATE; at += stretch.hop * speed) {
    const [l, r] = stretch.step(Math.round(at), 0, read)!;
    left.push(...l);
    right.push(...r);
  }
  return { left, right };
}

for (const speed of [.25, .5, .8, 1.25, 2, 4]) test(`at ${speed} times the speed, a tone keeps its pitch and is as loud as before`, () => {
  for (const hertz of [60, 440, 3000]) {
    const w = 2 * Math.PI * hertz / RATE, { left, right } = stretch(speed, 1, i => [.5 * Math.sin(w * i), .25 * Math.sin(w * i)]);
    assert.ok(Math.abs(left.length / RATE - 1 / speed) < .03, `${left.length / RATE} seconds`);
    let waves = -1, first = 0, last = 0, bend = 0;
    for (let i = 1; i < left.length - 1; i++) {
      if (left[i - 1]! < 0 && left[i]! >= 0) { waves++; first ||= i; last = i; }
      bend = Math.max(bend, Math.abs(left[i - 1]! + left[i + 1]! - 2 * left[i]!));
    }
    const heard = waves / (last - first) * RATE;
    assert.ok(Math.abs(heard / hertz - 1) < .01, `${heard} instead of ${hertz} Hz`);
    assert.ok(bend < .5 * w * w * 1.1 + .0005, `it clicked at ${hertz} Hz: ${bend}`);
    for (let from = 0; from + 2400 < left.length; from += 2400) {
      const loudest = Math.max(...left.slice(from, from + 2400));
      assert.ok(loudest > .47 && loudest < .501, `${loudest} at ${hertz} Hz`);
    }
    assert.ok(right.every((sample, i) => Math.abs(sample - left[i]! / 2) < 1e-6), 'both sides move together');
  }
});

test('a step that has to wait for its part of the song can be asked for again', () => {
  const stretch = new Stretch(RATE), ready = (from: number, to: number): Sound => [new Float32Array(to - from).fill(.5), new Float32Array(to - from)];
  assert.equal(stretch.step(0, 0, () => undefined), undefined);
  assert.equal(stretch.step(0, 0, ready)![0].length, stretch.hop);
  assert.equal(stretch.step(1000, 0, () => undefined), undefined);
  assert.ok(stretch.step(1000, 0, ready)![0].every(sample => Math.abs(sample - .5) < 1e-6));
});
