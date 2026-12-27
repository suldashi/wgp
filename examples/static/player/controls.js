/** A WAV file of 10 seconds without sound. Browsers show no controls for a very short one. */
function silentFile() {
    const rate = 8000, size = rate * 10, file = new DataView(new ArrayBuffer(44 + size));
    const text = (at, letters) => { for (let n = 0; n < letters.length; n++)
        file.setUint8(at + n, letters.charCodeAt(n)); };
    text(0, 'RIFF');
    file.setUint32(4, 36 + size, true);
    text(8, 'WAVEfmt ');
    file.setUint32(16, 16, true);
    file.setUint16(20, 1, true);
    file.setUint16(22, 1, true);
    file.setUint32(24, rate, true);
    file.setUint32(28, rate, true);
    file.setUint16(32, 1, true);
    file.setUint16(34, 8, true);
    text(36, 'data');
    file.setUint32(40, size, true);
    new Uint8Array(file.buffer, 44).fill(128); // the middle, so no sound
    return new Blob([file], { type: 'audio/wav' });
}
/**
 * Shows the song on the lock screen, in a car and on media keys, and lets their buttons control the player. Make one for a page.
 * Browsers only pass those buttons on while an audio element plays, so this plays a silent one next to the player.
 */
export class MediaControls {
    player;
    options;
    silence;
    actions = [];
    stops = [];
    closed = false;
    constructor(player, options = {}) {
        this.player = player;
        this.options = options;
        this.silence = new Audio(URL.createObjectURL(silentFile()));
        this.silence.loop = true;
        const actions = {
            play: () => this.play(),
            pause: () => player.pause(),
            previoustrack: () => player.previous(),
            nexttrack: () => player.next(),
            seekto: ({ seekTime }) => player.seek((seekTime ?? NaN) * 1000),
            ...options.actions,
        };
        for (const [action, act] of Object.entries(actions)) {
            if (act)
                this.handle(action, details => { act(details); this.showPosition(); });
        }
        const timer = setInterval(() => { if (player.state === 'playing')
            this.showPosition(); }, 1000); // a seek isn't always another state
        this.stops.push(() => clearInterval(timer), player.on('track', () => this.update()), player.on('state', () => this.follow()));
        this.update();
    }
    /** Plays, like `player.play`. Call this one from the first click or tap, because browsers only let the silent element start from one. */
    play() {
        if (this.closed)
            return;
        // Otherwise an iPhone on silent mutes the player, and may stop it when the screen is locked.
        const { audioSession } = navigator;
        if (audioSession)
            audioSession.type = 'playback';
        this.player.play();
        // After the player: an iPhone gives the buttons to whatever started last.
        if (this.player.state !== 'paused' && this.player.state !== 'failed')
            this.start();
    }
    /** Asks `metadata` about the current song again, for example once its title has been loaded. */
    update() {
        const { track, manifest } = this.player, { mediaSession } = navigator;
        if (this.closed || !mediaSession)
            return;
        mediaSession.metadata = manifest && this.options.metadata ? new MediaMetadata(this.options.metadata(track, manifest)) : null;
        this.showPosition();
    }
    /** Takes everything back. The player plays on. */
    close() {
        if (this.closed)
            return;
        this.closed = true;
        for (const stop of this.stops)
            stop();
        this.silence.pause();
        URL.revokeObjectURL(this.silence.src);
        if (!navigator.mediaSession)
            return;
        for (const action of this.actions)
            navigator.mediaSession.setActionHandler(action, null);
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
        navigator.mediaSession.setPositionState?.();
    }
    handle(action, act) {
        if (!navigator.mediaSession)
            return;
        try {
            navigator.mediaSession.setActionHandler(action, act);
            this.actions.push(action);
        }
        catch { } // Browsers refuse the ones they don't know.
    }
    start() {
        if (this.silence.paused)
            this.silence.play().catch(() => { }); // Not from a click, so there are no buttons yet.
    }
    follow() {
        const { state } = this.player;
        if (state === 'paused' || state === 'failed' || state === 'suspended')
            this.silence.pause();
        else
            this.start();
        this.showPosition();
    }
    showPosition() {
        const { state, position, duration } = this.player, { mediaSession } = navigator;
        if (this.closed || !mediaSession)
            return;
        // Winding and scrubbing go back to what it was before, so leave the button as it is.
        if (state !== 'winding' && state !== 'scrubbing')
            mediaSession.playbackState = state === 'playing' || state === 'buffering' ? 'playing' : 'paused';
        if (duration)
            mediaSession.setPositionState?.({ duration: duration / 1000, position: Math.min(position, duration) / 1000 });
        else
            mediaSession.setPositionState?.();
    }
}
