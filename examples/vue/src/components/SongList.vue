<script setup lang="ts">
import { time } from '../time.ts';

defineProps<{ songs: { id: string; title: string; duration: number }[]; current: number }>();
const emit = defineEmits<{ choose: [n: number] }>();
</script>

<template>
  <ol>
    <li v-for="(song, n) in songs" :key="song.id">
      <button :aria-current="n === current" @click="emit('choose', n)">
        <span class="title">{{ song.title }}</span><span>{{ time(song.duration) }}</span>
      </button>
    </li>
  </ol>
</template>

<style scoped>
ol { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
li { border-bottom: 1px solid var(--line); }
button { width: 100%; display: flex; justify-content: space-between; gap: 1rem; padding: .75rem .5rem; text-align: left; font-variant-numeric: tabular-nums; }
button:hover { background: var(--line); }
button[aria-current=true] { color: var(--accent); font-weight: 650; }
.title { overflow-wrap: anywhere; }
</style>
