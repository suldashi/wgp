import { onScopeDispose, shallowRef } from 'vue';
import type { Player, State } from '@suldashi/wgp';

/** What a page shows of the player, as values Vue can watch. To control it, call the player itself. */
export function usePlayer(player: Player) {
  const state = shallowRef<State>('paused'), track = shallowRef(-1), position = shallowRef(0), duration = shallowRef(0);
  /** Is it playing, or about to? While scrubbing or winding this is what it goes back to. */
  const playing = shallowRef(false);
  const error = shallowRef('');

  const stopErrors = player.on('error', problem => {
    console.error(problem);
    error.value = 'A part of this song is missing.';
  });

  // Vue only updates the page for values that changed, so this costs next to nothing while the player stands still.
  let frame = 0;
  (function update() {
    state.value = player.state;
    track.value = player.track;
    position.value = player.position;
    duration.value = player.duration;
    if (state.value !== 'scrubbing' && state.value !== 'winding') playing.value = state.value === 'playing' || state.value === 'buffering';
    if (state.value !== 'failed') error.value = '';
    frame = requestAnimationFrame(update);
  })();

  onScopeDispose(() => {
    cancelAnimationFrame(frame);
    stopErrors();
  });

  return { state, track, position, duration, playing, error };
}
