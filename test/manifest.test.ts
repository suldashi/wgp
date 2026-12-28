import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeManifest, encodeManifest, type Manifest, OtherVersion } from '../src/manifest.ts';

const manifest: Manifest = {
  version: 5, sampleRate: 48000, fileRate: 44100, channels: 2, totalSamples: 1_000_000, chunkSamples: 240_000, file: 'söng.mp3', sha256: '0123456789abcdef'.repeat(4), waveform: { samplesPerPoint: 250, file: 'waveform.bin' },
  // Around every size where a number needs another byte, and beyond 32 bits.
  chunks: [[0, 0, 127, 128], [10, 16_383, 16_384, 1], [2 ** 32 + 5, 2_097_151, 2_097_152, 0], [2 ** 45, 2 ** 31, 2 ** 40, 255], [2 ** 45, 1, 1, 1]]
    .map(([from, bytes, skip, samples], n) => ({ time: n * 5, from: from!, bytes: bytes!, skip: skip!, samples: samples! })),
};

test('a manifest comes back as it was, also when something else laid out the JSON', () => {
  const packed = encodeManifest(manifest), json = JSON.stringify(packed);
  assert.deepEqual(decodeManifest(packed), manifest);
  assert.deepEqual(decodeManifest(json), manifest);
  assert.deepEqual(decodeManifest(JSON.stringify(JSON.parse(json), null, 2)), manifest);
  // Some databases put the properties in another order.
  assert.deepEqual(decodeManifest(JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(json)).reverse()))), manifest);
  assert.deepEqual(decodeManifest(encodeManifest({ ...manifest, totalSamples: 0, chunks: [] })).chunks, []);
});

test('it has everything but the chunks, and their positions in base64', () => {
  const { chunks, ...rest } = manifest, { positions, ...others } = encodeManifest({ ...manifest, chunks: [{ time: 0, from: 5, bytes: 300, skip: 0, samples: 16_384 }] });
  assert.deepEqual(others, rest);
  assert.deepEqual([...Buffer.from(positions, 'base64')], [5, 172, 2, 0, 128, 128, 1]);
});

test('file names can have anything in them', () => {
  for (const file of ['a\nb.mp3', '\n', '\r\n12\n{}\n', '"},\n{"', '\0', '\u2028🎵\\n', '']) {
    assert.deepEqual(decodeManifest(JSON.stringify(encodeManifest({ ...manifest, file }))), { ...manifest, file }, JSON.stringify(file));
  }
});

test('anything incomplete, damaged or from another version is refused', () => {
  const { positions, ...rest } = encodeManifest(manifest), json = JSON.stringify({ ...rest, positions }), table = Buffer.from(positions, 'base64');
  for (let length = 0; length < json.length; length++) assert.throws(() => decodeManifest(json.slice(0, length)), `${length} letters`);
  const changed = (positions: unknown) => () => decodeManifest(JSON.stringify({ ...rest, positions }));
  for (let length = 0; length < table.length; length++) assert.throws(changed(table.subarray(0, length).toString('base64')), /damaged/, `${length} bytes`);
  assert.throws(changed(Buffer.concat([table, Buffer.alloc(4)]).toString('base64')), /damaged/);
  for (const wrong of ['%%%', undefined, 5]) assert.throws(changed(wrong), String(wrong));
  assert.throws(() => decodeManifest('<!doctype html>\n<p>Log in'), SyntaxError);
  assert.throws(() => decodeManifest(JSON.stringify({ version: 4, chunks: [] })), OtherVersion);
});

test('refuses to write what it couldn\'t read back', () => {
  const [chunk] = manifest.chunks;
  for (const wrong of [{ from: -1 }, { bytes: 1.5 }, { skip: NaN }]) {
    assert.throws(() => encodeManifest({ ...manifest, chunks: [{ ...chunk!, ...wrong }] }), JSON.stringify(wrong));
  }
  assert.throws(() => encodeManifest({ ...manifest, chunks: [...manifest.chunks].reverse() }), /can't hold/);
});
