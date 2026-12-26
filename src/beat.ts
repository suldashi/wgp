type Alarm = { at: number; act: () => void; timer: ReturnType<typeof setTimeout> };

const alarms = new Set<Alarm>();

function ring(alarm: Alarm) {
  clearTimeout(alarm.timer);
  if (alarms.delete(alarm)) alarm.act();
}

/** Like `setTimeout`, but a `Beat` makes sure it isn't late in a hidden tab, for whichever player it is. Returns a function that cancels it. */
export function after(ms: number, act: () => void) {
  const alarm: Alarm = { at: performance.now() + ms, act, timer: setTimeout(() => ring(alarm), ms) };
  alarms.add(alarm);
  return () => { clearTimeout(alarm.timer); alarms.delete(alarm); };
}

/** In seconds. */
const EVERY = 1;

/**
 * Calls `act` every second while the audio clock runs, also in a hidden tab, where browsers let timers go off only once a second,
 * or once a minute if there is nothing to hear. They don't hold back the end of a sound, so this plays one that is silent, again and again.
 * It needs no file of its own, unlike a worker, which the security policy of a page can refuse.
 */
export class Beat {
  private context: BaseAudioContext;
  private act: () => void;
  private source: ConstantSourceNode | null = null;

  constructor(context: BaseAudioContext, act: () => void) {
    this.context = context;
    this.act = act;
  }

  start() { if (!this.source) this.next(); }

  stop() {
    if (!this.source) return;
    this.source.onended = null;
    this.source.disconnect();
    this.source = null;
  }

  private next() {
    const source = this.source = this.context.createConstantSource();
    source.offset.value = 0;
    // Only what leads to the speakers is sure to be played, and so to end.
    source.connect(this.context.destination);
    source.onended = () => {
      source.disconnect();
      this.next();
      for (const alarm of [...alarms]) if (alarm.at <= performance.now()) ring(alarm);
      this.act();
    };
    source.start();
    source.stop(this.context.currentTime + EVERY);
  }
}
