import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeManifest, encodeManifest, type Manifest, OtherVersion } from '../src/manifest.ts';

const manifest: Manifest = {
  version: 5, sampleRate: 48000, fileRate: 44100, channels: 2, totalSamples: 1_000_000, chunkSamples: 240_000, file: 'söng.mp3', sha256: '0123456789abcdef'.repeat(4), waveform: { samplesPerPoint: 250, file: 'waveform.bin' },
  // Around every size where a number needs another byte, and beyond 32 bits.
  chunks: [[0, 0, 127, 128], [10, 16_383, 16_384, 1], [2 ** 32 + 5, 2_097_151, 2_097_152, 0], [2 ** 45, 2 ** 31, 2 ** 40, 255], [2 ** 45, 1, 1, 1]]
    .map(([from, bytes, skip, samples], n) => ({ time: n * 5, from: from!, bytes: bytes!, skip: skip!, samples: samples! })),
};

test('a manifest comes back as it was, from any kind of bytes', () => {
  const data = encodeManifest(manifest);
  assert.deepEqual(decodeManifest(data), manifest);
  assert.deepEqual(decodeManifest(data.buffer), manifest);
  assert.deepEqual(decodeManifest(Buffer.concat([Buffer.from('xyz'), data]).subarray(3)), manifest);
  assert.deepEqual(decodeManifest(encodeManifest({ ...manifest, chunks: [] })).chunks, []);
});

test('it starts with the size of the JSON, and then the JSON', () => {
  const data = encodeManifest(manifest), { chunks, ...rest } = manifest;
  const start = data.indexOf(10) + 1, size = Number(new TextDecoder().decode(data.subarray(0, start - 1)));
  // In bytes, which are more than letters here.
  const json = new TextDecoder().decode(data.subarray(start, start + size));
  assert.equal(size, json.length + 1);
  assert.deepEqual(JSON.parse(json), { ...rest, chunks: chunks.length });
  assert.equal(data[start + size], 10);
});

test('the JSON can have newlines in it', () => {
  const names = ['a\nb.mp3', '\n', '\r\n12\n{}\n', '"},\n{"', '\0', '\u2028🎵\\n', ''];
  for (const file of names) assert.deepEqual(decodeManifest(encodeManifest({ ...manifest, file })), { ...manifest, file }, JSON.stringify(file));
  const odd = { ...manifest, file: names[0]! }, data = encodeManifest(odd);
  // As something other than wgp could write it.
  const start = data.indexOf(10) + 1, end = start + parseInt(new TextDecoder().decode(data.subarray(0, start)));
  const pretty = Buffer.from(JSON.stringify(JSON.parse(new TextDecoder().decode(data.subarray(start, end))), null, 2));
  assert.deepEqual(decodeManifest(Buffer.concat([Buffer.from(`${pretty.length}\n`), pretty, data.subarray(end)])), odd);
});

test('the bytes are as documented', () => {
  const data = encodeManifest({ ...manifest, chunks: [{ time: 0, from: 5, bytes: 300, skip: 0, samples: 16_384 }] });
  assert.deepEqual([...data.subarray(data.lastIndexOf(10) + 1)], [5, 172, 2, 0, 128, 128, 1]);
});

test('anything incomplete, damaged or from another version is refused', () => {
  const data = encodeManifest(manifest);
  for (let length = 0; length < data.length; length++) assert.throws(() => decodeManifest(data.subarray(0, length)), `${length} bytes`);
  assert.throws(() => decodeManifest(Buffer.concat([data, Buffer.alloc(4)])), /damaged/);
  assert.throws(() => decodeManifest(new TextEncoder().encode('<!doctype html>\n<p>Log in')), /damaged/);
  for (const size of ['1', '9999999', '-5', '1e2', '']) assert.throws(() => decodeManifest(Buffer.concat([Buffer.from(size), data.subarray(data.indexOf(10))])), size);
  assert.throws(() => decodeManifest(new TextEncoder().encode(JSON.stringify({ version: 4, chunks: [] }))), OtherVersion);
});

test('refuses to write what it couldn\'t read back', () => {
  const [chunk] = manifest.chunks;
  for (const wrong of [{ from: -1 }, { bytes: 1.5 }, { skip: NaN }]) {
    assert.throws(() => encodeManifest({ ...manifest, chunks: [{ ...chunk!, ...wrong }] }), JSON.stringify(wrong));
  }
  assert.throws(() => encodeManifest({ ...manifest, chunks: [...manifest.chunks].reverse() }), /can't hold/);
});
