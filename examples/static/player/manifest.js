/** A manifest this code can't read, because it was made by another version of it. */
export class OtherVersion extends Error {
}
/**
 * Packs a manifest into the bytes of `manifest.bin`. First a line of JSON with everything but the chunks, only how many there are.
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
    const header = new TextEncoder().encode(`${JSON.stringify({ ...rest, chunks: chunks.length })}\n`), all = new Uint8Array(header.length + table.length);
    all.set(header);
    all.set(table, header.length);
    return all;
}
/** Reads what `encodeManifest` made. Throws `OtherVersion` if that was another version, and any other error if the data is damaged. */
export function decodeManifest(data) {
    const all = data instanceof Uint8Array ? data : new Uint8Array(data), line = all.indexOf(10);
    // Older manifests are nothing but JSON.
    const { chunks: count, ...rest } = JSON.parse(new TextDecoder().decode(line < 0 ? all : all.subarray(0, line)));
    if (rest.version !== 5)
        throw new OtherVersion(`This version of wgp can't read version ${rest.version} of the manifest. The song has to be prepared again.`);
    let at = line + 1, before = 0;
    const damaged = () => new Error('The manifest is damaged, or not all of it is there.');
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
    if (line < 0 || chunks.length !== count)
        throw damaged();
    return { ...rest, chunks };
}
