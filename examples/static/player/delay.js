/** An MP3 of six frames at 48000, with a click in it and nothing that describes the file. */
const CLICK = '//sUxAADwAABpAAAACAAADSAAAAE8pvEE9Rfi6fkBD/x7f+dTCgp/+ouDkYU//3I5Rc6f/+KKjk+MnOTzN51N+IIqfdyKVf+chmFr/+hCHcc4xfl6kxBTUUzLjEwMKqq//sUxCWDwAABpAAAACAAADSAAAAEqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//sUxEsAAAABpBQAACCEnGhDBFAAqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//sUxF+AA6ijZhghAAAAADSDgAAEqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//sUxHYDwAABpAAAACAAADSAAAAEqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//sUxJuDwAABpAAAACAAADSAAAAEqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
/** Where the click is, counted from the first frame, for a decoder that leaves nothing out. */
const AT = 4105, RATE = 48000;
/**
 * How many samples this browser leaves out at the start of an MP3 that is only a part of a longer one, at the rate of the MP3.
 * WebKit leaves out the 529 that a decoder is late, and other browsers nothing. The length of the result doesn't tell, so this tries it.
 */
export async function decoderSkip(context) {
    const buffer = await context.decodeAudioData(Uint8Array.from(atob(CLICK), letter => letter.charCodeAt(0)).buffer), sound = buffer.getChannelData(0);
    let loudest = 0;
    for (let i = 1; i < sound.length; i++)
        if (Math.abs(sound[i]) > Math.abs(sound[loudest]))
            loudest = i;
    return AT - Math.round(loudest * RATE / buffer.sampleRate);
}
