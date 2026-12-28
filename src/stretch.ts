/** How long each step is, and how far to look for a place that fits, to either side. In seconds. */
const HOP = .02, SEARCH = .015;
/** For a first, rough look, this many samples are taken together. */
const ROUGH = 8;

/** The left and right channel. */
export type Sound = [Float32Array, Float32Array];

/**
 * Plays sound faster or slower at the same pitch. It takes short steps through the song, and fades each into the next. Every step may begin
 * a little earlier or later than it should, where the waves fit best on those of the step before (known as WSOLA).
 */
export class Stretch {
  /** How many samples each step makes. */
  readonly hop: number;
  private search: number;
  /** What would have followed the last step at normal speed. */
  private tail: Sound | undefined;
  private fade: Float32Array;

  /** How many samples of the song a step needs, from where it is in the song. */
  static reach(sampleRate: number) { return 2 * Math.round(HOP * sampleRate) + Math.round(SEARCH * sampleRate); }

  constructor(sampleRate: number) {
    this.hop = Math.round(HOP * sampleRate);
    this.search = Math.round(SEARCH * sampleRate);
    // Two of these always add up to 1.
    this.fade = Float32Array.from({ length: this.hop }, (_, i) => (1 - Math.cos(Math.PI * (i + .5) / this.hop)) / 2);
  }

  /**
   * The next step, for the place `at` in the song. `read` gives a part of the song, from one sample to another, and is never asked for
   * anything before `earliest`. Without that part there is no step, and it can be asked again later.
   */
  step(at: number, earliest: number, read: (from: number, to: number) => Sound | undefined): Sound | undefined {
    const { hop, search, tail, fade } = this, from = tail ? Math.min(at, Math.max(earliest, at - search)) : at;
    const song = read(from, at + 2 * hop + search);
    if (!song) return;
    const start = tail ? this.bestStart(song, at - from, tail) : 0;
    this.tail = song.map(channel => channel.slice(start + hop, start + 2 * hop)) as Sound;
    return song.map((channel, c) => {
      const next = channel.slice(start, start + hop);
      if (tail) for (let i = 0; i < hop; i++) next[i] = tail[c]![i]! + (next[i]! - tail[c]![i]!) * fade[i]!;
      return next;
    }) as Sound;
  }

  /** Where in `song` the waves look most like `tail`. `middle` is where it should be. */
  private bestStart(song: Sound, middle: number, tail: Sound) {
    const last = middle + this.search, wanted = mix(tail, 1), all = mix(song, 1);
    // Every place would take a million multiplications, so first find it roughly.
    const rough = ROUGH * best(mix(song, ROUGH), mix(tail, ROUGH), 0, Math.floor(last / ROUGH), Math.round(middle / ROUGH));
    return best(all, wanted, Math.max(0, rough - ROUGH), Math.min(last, rough + ROUGH), middle);
  }
}

/** Both channels as one, with every `size` samples taken together. */
function mix([left, right]: Sound, size: number) {
  const mixed = new Float32Array(Math.floor(left.length / size));
  for (let i = 0; i < mixed.length; i++) {
    let sum = 0;
    for (let j = i * size; j < (i + 1) * size; j++) sum += left[j]! + right[j]!;
    mixed[i] = sum;
  }
  return mixed;
}

/** The place between `first` and `last` where `sound` is most like `wanted`, however loud it is there. `middle` if it makes no difference. */
function best(sound: Float32Array, wanted: Float32Array, first: number, last: number, middle: number) {
  let place = Math.min(last, Math.max(first, middle)), most = 0;
  for (let from = first; from <= last; from++) {
    let same = 0, power = 0;
    for (let i = 0; i < wanted.length; i++) {
      const sample = sound[from + i]!;
      same += sample * wanted[i]!;
      power += sample * sample;
    }
    const likeness = power && same / Math.sqrt(power);
    if (likeness > most) { most = likeness; place = from; }
  }
  return place;
}
