<script setup lang="ts">
defineProps<{ playing: boolean; empty: boolean; last: boolean }>();
const emit = defineEmits<{ previous: []; play: []; pause: []; next: [] }>();
</script>

<template>
  <div class="controls">
    <button :disabled="empty" aria-label="Previous song" @click="emit('previous')">
      <svg viewBox="0 0 24 24"><path d="M5 5h3v14H5zM20 5v14L9 12z" /></svg>
    </button>
    <button class="play" :disabled="empty" :aria-label="playing ? 'Pause' : 'Play'" @click="playing ? emit('pause') : emit('play')">
      <svg viewBox="0 0 24 24"><path :d="playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M7 4v16l13-8z'" /></svg>
    </button>
    <button :disabled="last" aria-label="Next song" @click="emit('next')">
      <svg viewBox="0 0 24 24"><path d="M16 5h3v14h-3zM4 5v14l11-7z" /></svg>
    </button>
  </div>
</template>

<style scoped>
.controls { display: flex; justify-content: center; align-items: center; gap: .75rem; }
button { width: 3.25rem; height: 3.25rem; padding: 0; display: grid; place-items: center; border-radius: 50%; }
button:hover:enabled { background: var(--line); }
svg { width: 1.5rem; fill: currentColor; }
.play, .play:hover:enabled { width: 4.5rem; height: 4.5rem; background: var(--accent); color: var(--on-accent); }
</style>
