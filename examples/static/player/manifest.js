/** A manifest this code can't read, because it was made by another version of it. */
export class OtherVersion extends Error {
}
/**
 * Writes a manifest as JSON, for `manifest.json`. Instead of `chunks` it has `positions`: base64 of a packed table with, for each chunk,
 * how far `from` is after the one before, `bytes`, `skip` and `samples`.
 * Numbers take 7 bits per byte, the lowest first, and all their bytes except the last have the highest bit set. `time` isn't stored, because it follows from the place.
 */
export function encodeManifest({ chunks, ...rest }) {
    let table = '', before = 0;
    for (const { from, bytes, skip, samples } of chunks) {
        for (let value of [from - before, bytes, skip, samples]) {
            if (!Number.isSafeInteger(value) || value < 0)
                throw new Error(`A manifest can't hold ${value}.`);
            // Not with >>, which only works up to 32 bits.
            for (; value > 127; value = Math.floor(value / 128))
                table += String.fromCharCode(value % 128 + 128);
            table += String.fromCharCode(value);
        }
        before = from;
    }
    return JSON.stringify({ ...rest, positions: btoa(table) });
}
/** Reads what `encodeManifest` made. Throws `OtherVersion` if that was another version, and any other error if it is damaged. */
export function decodeManifest(json) {
    const { positions, ...rest } = JSON.parse(json);
    if (rest.version !== 5)
        throw new OtherVersion(`This version of wgp can't read version ${rest.version} of the manifest. The song has to be prepared again.`);
    const table = atob(positions), chunks = [], damaged = () => new Error('The positions in the manifest are damaged.');
    let at = 0, before = 0;
    const number = () => {
        for (let value = 0, unit = 1; at < table.length; unit *= 128) {
            const byte = table.charCodeAt(at++);
            value += byte % 128 * unit;
            if (byte < 128)
                return value;
        }
        throw damaged();
    };
    while (at < table.length) {
        const from = before += number(), bytes = number(), skip = number(), samples = number();
        chunks.push({ time: chunks.length * rest.chunkSamples / rest.sampleRate, from, bytes, skip, samples });
    }
    if (chunks.length !== Math.ceil(rest.totalSamples / rest.chunkSamples))
        throw damaged();
    return { ...rest, chunks };
}
