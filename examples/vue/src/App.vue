<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Player } from '@suldashi/wgp';
import { manifestUrl, uploadSong, type Song } from './api.ts';
import NowPlaying from './components/NowPlaying.vue';
import PlayerControls from './components/PlayerControls.vue';
import SeekBar from './components/SeekBar.vue';
import SongList from './components/SongList.vue';
import SpeedPicker from './components/SpeedPicker.vue';
import UploadButton from './components/UploadButton.vue';
import { usePlayer } from './usePlayer.ts';

const props = defineProps<{ player: Player; songs: Song[] }>();
const { player } = props;
const { state, track, position, duration, playing, error } = usePlayer(player);

/** In the same order as the player's playlist, which knows how long they are. */
const songs = ref([...props.songs]);
const list = computed(() => songs.value.map((song, n) => {
  const { totalSamples, sampleRate } = player.tracks[n]!;
  return { ...song, duration: totalSamples / sampleRate * 1000 };
}));

function play() {
  // So an iPhone on silent plays it too, like a music app.
  if ('audioSession' in navigator) (navigator.audioSession as { type: string }).type = 'playback';
  player.play();
}

function choose(n: number) {
  player.select(n);
  play();
}

const speed = ref(player.speed);
watch(speed, value => { player.speed = value; });

/** Back to the start of the song first, like most players. */
function previous() {
  if (player.position > 3000 || player.track === 0) player.seek(0);
  else player.previous();
}

async function upload(file: File) {
  const song = await uploadSong(file);
  await player.add(manifestUrl(song));
  songs.value.push(song);
}
</script>

<template>
  <main>
    <section aria-label="Player">
      <NowPlaying :title="songs[track]?.title ?? 'Add a song to start'" :status="error || (state === 'buffering' ? 'Loading' : '')" />
      <SeekBar :position="position" :duration="duration" :disabled="track < 0" @scrub="ms => player.scrub(ms)" @release="player.endScrub()" />
      <PlayerControls :playing="playing" :empty="track < 0" :last="track >= songs.length - 1"
        @previous="previous" @play="play" @pause="player.pause()" @next="player.next()" />
      <SpeedPicker v-model="speed" />
    </section>
    <SongList v-if="list.length" :songs="list" :current="track" @choose="choose" />
    <UploadButton :upload="upload" />
  </main>
</template>

<style scoped>
main { display: grid; gap: 1.75rem; }
section { display: grid; gap: .75rem; }
</style>
