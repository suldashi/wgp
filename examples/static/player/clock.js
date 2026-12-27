/** Over how many seconds differences are averaged. */
const AVERAGE = .5;
/** A larger difference than this isn't jitter: the sound stopped for a moment, or goes to another device. In seconds. */
const JUMP = .05;
/**
 * Tells what time on the audio clock you are hearing, without jitter.
 * The audio clock itself stands still and then jumps, because sound is made in blocks, and browsers round how long it takes to reach
 * the speakers. So this moves along with `performance.now()`, and uses the audio clock to stay right.
 */
export class Clock {
    context;
    /** From `performance.now()` to the time you are hearing, averaged. */
    offset = 0;
    /** When we last looked, and what we said. */
    at = -Infinity;
    last = 0;
    /** For how long we have been averaging. Undefined until the audio clock is seen to move from `stoodAt`. */
    span;
    stoodAt = 0;
    constructor(context) { this.context = context; }
    now() {
        const { currentTime, state, outputLatency, baseLatency } = this.context;
        const heard = currentTime - (outputLatency || baseLatency || 0), at = performance.now() / 1000, offset = heard - at, since = at - this.at;
        this.at = at;
        if (state !== 'running' || since > 1 || (this.span !== undefined && Math.abs(offset - this.offset) > JUMP)) {
            this.span = undefined;
            this.stoodAt = currentTime;
        }
        if (this.span === undefined) {
            if (currentTime !== this.stoodAt)
                this.span = 0;
            this.offset = offset;
            return this.last = heard;
        }
        this.span += since;
        if (since)
            this.offset += (offset - this.offset) * Math.min(1, since / Math.min(AVERAGE, this.span));
        return this.last = Math.max(this.last, at + this.offset);
    }
}
