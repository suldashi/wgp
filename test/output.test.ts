import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playSnippet, Run } from '../src/output.ts';

type Point = { value: number; at: number; ramp: boolean };

/** Works out the volume like a browser does. `gain.value` can't be read, because Firefox leaves the fades out of it. */
function fakeOutput(currentTime = 0) {
  const points: Point[] = [], stops: number[] = [];
  const gain = {
    set value(_: number) {}, get value(): number { throw new Error('not reliable'); },
    setValueAtTime(value: number, at: number) { points.push({ value, at, ramp: false }); },
    linearRampToValueAtTime(value: number, at: number) { points.push({ value, at, ramp: true }); },
    cancelScheduledValues(from: number) { points.splice(0, Infinity, ...points.filter(({ at }) => at < from)); },
  };
  const context = {
    currentTime, createGain: () => ({ gain, connect() {} }),
    createBufferSource: () => ({ connect() {}, disconnect() {}, start() {}, stop(at: number) { stops.push(at); } }),
  };
  const level = (time: number) => {
    const next = points.findIndex(({ at }) => at > time), before = points.at(next < 0 ? -1 : next - 1), after = points[next];
    if (!before || next === 0) return 0;
    return after?.ramp ? before.value + (after.value - before.value) * (time - before.at) / (after.at - before.at) : before.value;
  };
  return { output: { context } as unknown as AudioNode, context, level, stops };
}
const buffer = { sampleRate: 1000, length: 1000 } as AudioBuffer;
/** The largest change of volume in a tenth of a millisecond. A fade of 8 ms changes by .0125. */
const steepest = (level: (time: number) => number) => {
  let most = 0;
  for (let time = 0; time < 2; time += 1e-4) most = Math.max(most, Math.abs(level(time + 1e-4) - level(time)));
  return most;
};

test('stopping fades out from wherever the volume is, without a jump', () => {
  for (const now of [.9, .992, .995, 1, 1.5]) { // before it starts, while it fades in, and after
    const { output, context, level, stops } = fakeOutput(), run = new Run(output, 1);
    run.add(buffer, 1, 0, 1000);
    context.currentTime = now;
    run.stop();
    assert.ok(steepest(level) < .013, `at ${now}: ${steepest(level)}`);
    assert.equal(level(now + .03), 0);
    assert.ok(stops.at(-1)! < now + .03);
  }
});

test('a snippet can be stopped early, and has faded out before the end of the buffer', () => {
  const { output, context, level } = fakeOutput(1), run = playSnippet(output, buffer, 950);
  assert.equal(level(1.04), 1);
  assert.ok(level(1.0701) < 1e-6);
  context.currentTime = 1.02;
  run.stop();
  assert.ok(level(1.0481) < 1e-6);
  assert.ok(steepest(level) < .013);
  context.currentTime = 1.2;
  run.stop(); // long over
  assert.ok(steepest(level) < .013);
});
