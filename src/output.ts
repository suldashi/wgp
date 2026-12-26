const FADE = .008;

/** Sound that starts and stops as one, however many pieces it is made of. It fades at both ends, so it never clicks. */
export class Run {
  private context: BaseAudioContext;
  private gain: GainNode;
  /** With the time each of them starts. */
  private sources = new Map<AudioBufferSourceNode, number>();

  constructor(context: BaseAudioContext, startsAt: number) {
    this.context = context;
    this.gain = context.createGain();
    this.gain.gain.value = 0;
    this.gain.gain.setValueAtTime(0, startsAt);
    this.gain.gain.linearRampToValueAtTime(1, startsAt + FADE);
    this.gain.connect(context.destination);
  }

  /** Plays samples `from` to `to` of a buffer at an exact time on the audio clock. */
  add(buffer: AudioBuffer, at: number, from: number, to: number) {
    const source = this.context.createBufferSource(), rate = buffer.sampleRate;
    source.buffer = buffer;
    source.connect(this.gain);
    // Without a length it plays to its last sample, which leaves no rounding to go wrong at the join.
    if (to < buffer.length) source.start(at, from / rate, (to - from) / rate);
    else source.start(at, from / rate);
    this.sources.set(source, at);
    // Lets go of the decoded audio.
    source.onended = () => { source.disconnect(); this.sources.delete(source); };
  }

  /** Takes back the pieces that start at this time or later. */
  cut(from: number) {
    for (const [source, at] of this.sources) if (at >= from) { source.stop(); source.disconnect(); this.sources.delete(source); }
  }

  /** Fades out, now or at a later time. */
  stop(at = this.context.currentTime) {
    const { gain } = this.gain;
    if (at <= this.context.currentTime) {
      const level = gain.value;
      gain.cancelScheduledValues(at);
      gain.setValueAtTime(level, at);
    } else gain.setValueAtTime(1, at);
    gain.linearRampToValueAtTime(0, at + FADE);
    for (const source of this.sources.keys()) source.stop(at + FADE);
  }
}

const SNIPPET = .1;

/** A short piece of sound for finding your way by ear. Follows on smoothly from one that started SNIPPET earlier. */
export function playSnippet(context: BaseAudioContext, buffer: AudioBuffer, from: number) {
  const now = context.currentTime, run = new Run(context, now);
  run.add(buffer, now, from, Math.min(buffer.length, from + Math.ceil((SNIPPET + FADE) * buffer.sampleRate)));
  run.stop(now + SNIPPET);
}
