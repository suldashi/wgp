/** A manifest this code can't read, because it was made by another version of it. */
export class OtherVersion extends Error {
}
/**
 * Packs a manifest into the bytes of `manifest.bin`. First a line with the size of the JSON in bytes, as text.
 * Then the JSON and a newline, with everything but the chunks, only how many there are. The size says where it ends, so it can have newlines in it.
 * Then for each chunk: how far `from` is after the one before, `bytes`, `skip` and `samples`.
 * Numbers take 7 bits per byte, the lowest first, and all their bytes except the last have the highest bit set. `time` isn't stored, because it follows from the place.
 */
export function encodeManifest({ chunks, ...rest }) {
    const table = [];
    let before = 0;
    for (const { from, bytes, skip, samples } of chunks) {
        for (let value of [from - before, bytes, skip, samples]) {
            if (!Number.isSafeInteger(value) || value < 0)
                throw new Error(`A manifest can't hold ${value}.`);
            // Not with >>, which only works up to 32 bits.
            for (; value > 127; value = Math.floor(value / 128))
                table.push(value % 128 + 128);
            table.push(value);
        }
        before = from;
    }
    const encoder = new TextEncoder(), json = JSON.stringify({ ...rest, chunks: chunks.length });
    const header = encoder.encode(`${encoder.encode(json).length}\n${json}\n`), all = new Uint8Array(header.length + table.length);
    all.set(header);
    all.set(table, header.length);
    return all;
}
/** Reads what `encodeManifest` made. Throws `OtherVersion` if that was another version, and any other error if the data is damaged. */
export function decodeManifest(data) {
    const all = data instanceof Uint8Array ? data : new Uint8Array(data), text = (from, to) => new TextDecoder().decode(all.subarray(from, to));
    const damaged = () => new Error('The manifest is damaged, or not all of it is there.');
    // Older manifests are nothing but JSON, which starts with a bracket and not with a number.
    const old = all[0] === 123, line = all.indexOf(10), size = old ? '' : text(0, Math.max(0, line));
    if (!old && !/^\d+$/.test(size))
        throw damaged();
    const start = old ? 0 : line + 1, end = old ? all.length : start + Number(size);
    if (!old && all[end] !== 10)
        throw damaged();
    const { chunks: count, ...rest } = JSON.parse(text(start, end));
    if (rest.version !== 5)
        throw new OtherVersion(`This version of wgp can't read version ${rest.version} of the manifest. The song has to be prepared again.`);
    let at = end + 1, before = 0;
    const number = () => {
        for (let value = 0, unit = 1; at < all.length; unit *= 128) {
            const byte = all[at++];
            value += byte % 128 * unit;
            if (byte < 128)
                return value;
        }
        throw damaged();
    };
    const chunks = [];
    while (at < all.length) {
        const from = before += number(), bytes = number(), skip = number(), samples = number();
        chunks.push({ time: chunks.length * rest.chunkSamples / rest.sampleRate, from, bytes, skip, samples });
    }
    if (old || chunks.length !== count)
        throw damaged();
    return { ...rest, chunks };
}
