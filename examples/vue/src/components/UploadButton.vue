<script setup lang="ts">
import { shallowRef } from 'vue';

/** `upload` gets one file at a time. If it rejects, the button shows why. A prop and not an event, so the button knows when it is done. */
const props = defineProps<{ upload: (file: File) => Promise<void> }>();
const busy = shallowRef(''), problem = shallowRef('');

async function choose(event: Event) {
  const input = event.target as HTMLInputElement, files = [...input.files!];
  input.value = ''; // so the same file can be chosen again
  problem.value = '';
  for (const file of files) {
    busy.value = file.name;
    try {
      await props.upload(file);
    } catch (error) {
      problem.value = `${file.name}: ${(error as Error).message}`;
    }
  }
  busy.value = '';
}
</script>

<template>
  <div>
    <label :class="{ busy }">
      <input type="file" accept="audio/*" multiple :disabled="!!busy" @change="choose">
      {{ busy ? `Preparing ${busy}` : 'Add songs' }}
    </label>
    <p v-if="problem" class="problem" role="alert">{{ problem }}</p>
  </div>
</template>

<style scoped>
label { position: relative; display: inline-block; max-width: 100%; padding: .5rem 1.1rem; border: 1.5px solid; border-radius: 99px; font-weight: 600; cursor: pointer; overflow-wrap: anywhere; }
label:has(:focus-visible) { outline: 2px solid var(--accent); outline-offset: 3px; }
.busy { color: var(--dim); cursor: progress; }
input { position: absolute; inset: 0; opacity: 0; pointer-events: none; }
.problem { margin: 1rem 0 0; color: var(--accent); }
</style>
