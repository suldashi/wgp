<script setup lang="ts">
/** 1 is normal. */
const speed = defineModel<number>({ required: true });

const SPEEDS = [[.25, '¼'], [.5, '½'], [.75, '¾'], [1, '1'], [1.25, '1¼'], [1.5, '1½'], [2, '2'], [3, '3'], [4, '4']] as const;
</script>

<template>
  <!-- Ordinary radio buttons, with only their labels to see. -->
  <div class="speed" role="radiogroup" aria-label="Speed">
    <label v-for="[value, text] in SPEEDS" :key="value"><input v-model="speed" type="radio" name="speed" :value="value">{{ text }}×</label>
  </div>
</template>

<style scoped>
.speed { display: flex; width: 100%; max-width: 27rem; margin: 0 auto; padding: 3px; border: 1.5px solid var(--line); border-radius: 99px; }
label { position: relative; flex: 1 1 auto; padding: .3rem 0; border-radius: 99px; text-align: center; font-size: .875rem; line-height: 1.3; color: var(--dim); cursor: pointer; user-select: none; -webkit-user-select: none; }
label:hover { color: var(--ink); }
label:has(:checked) { background: var(--ink); color: var(--paper); font-weight: 650; }
label:has(:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
</style>
