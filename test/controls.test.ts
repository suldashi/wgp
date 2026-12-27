import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { MediaControls, type MediaControlsOptions } from '../src/controls.ts';
import type { Player, State } from '../src/player.ts';

const order: string[] = [], handlers = new Map<string, Function>();
let position: MediaPositionState | undefined, element: { src: string; loop: boolean; paused: boolean; onseeked?: () => void };
const mediaSession = {
  metadata: null as { title?: string } | null, playbackState: 'none',
  setActionHandler(action: string, act: Function | null) {
    if (action === 'hangup') throw new TypeError('unknown action');
    if (act) handlers.set(action, act); else handlers.delete(action);
  },
  setPositionState(state?: MediaPositionState) {
    if (state) assert.ok(state.position! <= state.duration!, 'browsers throw for a position past the end');
    position = state;
  },
};
const browser: Record<string, unknown> = {};
Object.defineProperty(globalThis, 'navigator', { value: browser, configurable: true });
Object.assign(globalThis, {
  MediaMetadata: class { constructor(init: object) { Object.assign(this, init); } },
  Audio: class {
    loop = false; paused = true; src: string;
    constructor(src: string) { this.src = src; element = this; }
    async play() { order.push('element'); this.paused = false; }
    pause() { if (!this.paused) order.push('element stops'); this.paused = true; }
  },
});

/** Only what the controls use. `go` changes the state, like the real one does. */
function fakePlayer(songs = 2) {
  const listeners = { state: new Set<Function>(), track: new Set<Function>() };
  const player = {
    state: 'paused' as State, track: songs ? 0 : -1, position: 0, duration: songs && 60_000, manifest: songs ? {} : undefined, blocked: false,
    on(event: 'state' | 'track', listener: Function) { listeners[event].add(listener); return () => { listeners[event].delete(listener); }; },
    go(to: State) { const from = player.state; player.state = to; for (const listener of listeners.state) listener({ from, to }); },
    play() { order.push('player'); if (player.blocked || !songs) return; player.output.context.state = 'running'; player.go('playing'); },
    pause() { player.go('paused'); },
    seek(ms: number) { player.position = ms; },
    next() { player.track++; for (const listener of listeners.track) listener({}); },
    previous() { player.track--; for (const listener of listeners.track) listener({}); },
    output: { context: { state: 'running' } },
    listening: () => listeners.state.size + listeners.track.size,
  };
  return player;
}
const open = (player: ReturnType<typeof fakePlayer>, options?: MediaControlsOptions) => new MediaControls(player as unknown as Player, options);
const press = (action: string, details = {}) => handlers.get(action)!({ action, ...details });

beforeEach(() => {
  order.length = 0; handlers.clear(); position = undefined;
  Object.assign(mediaSession, { metadata: null, playbackState: 'none' });
  browser.mediaSession = mediaSession;
  delete browser.audioSession;
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
});
afterEach(() => mock.timers.reset());

test('shows the song, and the next one when that starts', () => {
  const player = fakePlayer();
  open(player, { metadata: track => ({ title: `Song ${track + 1}` }) });
  assert.equal(mediaSession.metadata!.title, 'Song 1');
  player.next();
  assert.equal(mediaSession.metadata!.title, 'Song 2');
});

test('the buttons control the player, and the position follows', () => {
  const player = fakePlayer(), controls = open(player);
  press('play');
  assert.deepEqual([player.state, element.paused, mediaSession.playbackState], ['playing', false, 'playing']);
  player.position = 1500;
  press('pause');
  assert.deepEqual([player.state, element.paused, mediaSession.playbackState, position!.position], ['paused', true, 'paused', 1.5]);
  press('seekto', { seekTime: 20 });
  assert.deepEqual([player.position, position!.position, position!.duration], [20_000, 20, 60]);
  press('nexttrack');
  assert.equal(player.track, 1);
  press('previoustrack');
  assert.equal(player.track, 0);
  player.position = 60_001; // rounding
  press('play');
  assert.equal(position!.position, 60);
  controls.close();
});

test('the silent element starts in the click, and again once the context runs', () => {
  browser.audioSession = { type: 'auto' };
  const player = fakePlayer(), controls = open(player);
  player.state = 'suspended';
  player.output.context.state = 'suspended';
  player.blocked = true;
  controls.play();
  assert.deepEqual([order, element.loop, element.paused], [['player', 'element'], true, false]);
  assert.equal((browser.audioSession as { type: string }).type, 'playback');
  player.go('playing');
  assert.deepEqual(order, ['player', 'element', 'element stops', 'element'], 'an iPhone gives the buttons to what started last');
});

test('on an iPhone, the element plays on during a pause, so the page stays awake', () => {
  browser.audioSession = { type: 'auto' };
  const player = fakePlayer();
  open(player);
  press('play');
  player.position = 1500;
  press('pause');
  assert.deepEqual([player.state, element.paused, mediaSession.playbackState], ['paused', false, 'paused']);
  assert.ok(position!.position === 1.5 && position!.playbackRate! < .001, 'the time stands still');
  mock.timers.tick(29 * 60_000);
  press('play');
  assert.deepEqual([player.state, position!.playbackRate], ['playing', 1]);
  mock.timers.tick(5 * 60_000);
  assert.equal(element.paused, false, 'the pause before no longer counts');
  press('pause');
  mock.timers.tick(30 * 60_000);
  assert.equal(element.paused, true, 'not for ever');
  press('play');
  assert.deepEqual([player.state, element.paused], ['playing', false]);
});

test('on an iPhone, one button for play and pause does both', () => {
  browser.audioSession = { type: 'auto' };
  const player = fakePlayer();
  open(player);
  press('play');
  press('pause'); // it says pause every time, because the element plays
  assert.equal(player.state, 'paused');
  order.length = 0;
  press('pause');
  assert.equal(player.state, 'playing');
  mock.timers.tick(200);
  assert.deepEqual([order, element.paused], [['player', 'element stops', 'element'], false], 'so the phone knows that it plays');
});

test('a new round of silence doesn\'t change the time shown', () => {
  const player = fakePlayer();
  open(player);
  player.position = 42_000;
  position = { duration: 60, position: 0 }; // what an iPhone makes of it
  element.onseeked!();
  assert.equal(position.position, 42);
});

test('the element only plays while the player does', () => {
  const player = fakePlayer();
  open(player);
  for (const [state, plays] of [['playing', true], ['suspended', false], ['buffering', true], ['failed', false], ['scrubbing', true], ['paused', false]] as const) {
    player.go(state);
    assert.equal(!element.paused, plays, state);
  }
  const empty = fakePlayer(0), controls = open(empty);
  controls.play();
  assert.deepEqual([element.paused, mediaSession.metadata, position], [true, null, undefined]);
});

test('scrubbing and winding leave the play button as it was', () => {
  const player = fakePlayer();
  open(player);
  player.go('playing'); player.go('scrubbing');
  assert.equal(mediaSession.playbackState, 'playing');
  player.go('paused'); player.go('winding');
  assert.equal(mediaSession.playbackState, 'paused');
});

test('a seek while it plays is shown within a second', () => {
  const player = fakePlayer();
  open(player);
  player.go('playing');
  player.seek(30_000);
  mock.timers.tick(1000);
  assert.equal(position!.position, 30);
});

test('an app can replace, add and remove buttons, and unknown ones do no harm', () => {
  const previoustrack = mock.fn(), seekforward = mock.fn();
  open(fakePlayer(), { actions: { previoustrack, seekforward, seekto: null, hangup: () => {} } as MediaControlsOptions['actions'] });
  press('previoustrack'); press('seekforward');
  assert.deepEqual([previoustrack.mock.callCount(), seekforward.mock.callCount()], [1, 1]);
  assert.deepEqual([...handlers.keys()].sort(), ['nexttrack', 'pause', 'play', 'previoustrack', 'seekforward']);
});

test('closing takes everything back, and the player plays on', () => {
  const player = fakePlayer(), controls = open(player, { metadata: () => ({ title: 'x' }) });
  controls.play();
  controls.close(); controls.close();
  assert.deepEqual([player.state, element.paused, handlers.size, player.listening()], ['playing', true, 0, 0]);
  assert.deepEqual([mediaSession.metadata, mediaSession.playbackState, position], [null, 'none', undefined]);
});

test('works without Media Session', () => {
  delete browser.mediaSession; delete browser.audioSession;
  const player = fakePlayer(), controls = open(player, { metadata: () => ({ title: 'x' }) });
  controls.play();
  assert.equal(player.state, 'playing');
  controls.close();
});
