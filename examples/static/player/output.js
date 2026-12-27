const FADE = .008;
/**
 * Every start and stop is planned this far ahead, because `currentTime` may have been played by the time the browser hears of it.
 * With .01 Firefox still clicks now and then. The same for both, so what stops never sounds together with what starts. In seconds.
 */
export const LEAD = .02;
/** Sound that starts and stops as one, however many pieces it is made of. It fades at both ends, so it never clicks. */
export class Run {
    context;
    gain;
    startsAt;
    /** When it starts to fade out. */
    stopsAt = Infinity;
    /** With the time each of them starts. */
    sources = new Map();
    constructor(output, startsAt) {
        this.context = output.context;
        this.startsAt = startsAt;
        this.gain = this.context.createGain();
        this.gain.gain.value = 0;
        this.gain.gain.setValueAtTime(0, startsAt);
        this.gain.gain.linearRampToValueAtTime(1, startsAt + FADE);
        this.gain.connect(output);
    }
    /** Plays samples `from` to `to` of a buffer at an exact time on the audio clock. */
    add(buffer, at, from, to) {
        const source = this.context.createBufferSource(), rate = buffer.sampleRate;
        source.buffer = buffer;
        source.connect(this.gain);
        // Without a length it plays to its last sample, which leaves no rounding to go wrong at the join.
        if (to < buffer.length)
            source.start(at, from / rate, (to - from) / rate);
        else
            source.start(at, from / rate);
        this.sources.set(source, at);
        // Lets go of the decoded audio.
        source.onended = () => { source.disconnect(); this.sources.delete(source); };
    }
    /** Takes back the pieces that start at this time or later. */
    cut(from) {
        for (const [source, at] of this.sources)
            if (at >= from) {
                source.stop();
                source.disconnect();
                this.sources.delete(source);
            }
    }
    /** Fades out, now or at a later time. Can be called again to stop it sooner. */
    stop(at = this.context.currentTime + LEAD) {
        if (at >= this.stopsAt)
            return;
        this.stopsAt = at;
        const { gain } = this.gain;
        gain.cancelScheduledValues(at);
        // It may still be fading in. Worked out here, because Firefox doesn't say in `gain.value` how far a fade is.
        gain.linearRampToValueAtTime(Math.min(1, Math.max(0, (at - this.startsAt) / FADE)), at);
        gain.linearRampToValueAtTime(0, at + FADE);
        for (const source of this.sources.keys())
            source.stop(at + FADE);
    }
}
const SNIPPET = .1;
/** A short piece of sound for finding your way by ear. Stop the one before, or they add up and get too loud. */
export function playSnippet(output, buffer, from) {
    const at = output.context.currentTime + LEAD, run = new Run(output, at), to = Math.min(buffer.length, from + Math.ceil((SNIPPET + FADE) * buffer.sampleRate));
    run.add(buffer, at, from, to);
    // Has faded out by the end of the buffer, if that comes sooner.
    run.stop(at + Math.max(0, (to - from) / buffer.sampleRate - FADE));
    return run;
}
