<script setup lang="ts">
import { time } from '../time.ts';

/** In milliseconds. */
defineProps<{ position: number; duration: number; disabled: boolean }>();
/** `scrub` for every place you drag to, and `release` when you let go. */
const emit = defineEmits<{ scrub: [ms: number]; release: [] }>();
</script>

<template>
  <div>
    <!-- There is no `change` if you let go exactly where you started, so the pointer events release it too. -->
    <input type="range" min="0" :max="duration" step="any" :value="position" :disabled="disabled"
      aria-label="Position" :aria-valuetext="`${time(position)} of ${time(duration)}`"
      @input="emit('scrub', Number(($event.target as HTMLInputElement).value))"
      @change="emit('release')" @pointerup="emit('release')" @pointercancel="emit('release')">
    <div class="times"><span>{{ time(position) }}</span><span>{{ time(duration) }}</span></div>
  </div>
</template>

<style scoped>
input { width: 100%; margin: 0; accent-color: var(--accent); touch-action: pan-y; }
.times { display: flex; justify-content: space-between; color: var(--dim); font-size: .85rem; font-variant-numeric: tabular-nums; }
</style>
