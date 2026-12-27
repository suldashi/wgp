<script setup lang="ts">
defineProps<{ title: string; status: string }>();
</script>

<template>
  <div>
    <h1>{{ title }}</h1>
    <p role="status">{{ status }}</p>
  </div>
</template>

<style scoped>
h1 { margin: 0; font-size: 1.75rem; line-height: 1.2; letter-spacing: -.02em; overflow-wrap: anywhere; }
p { margin: .25rem 0 0; min-height: 1.5em; color: var(--dim); }
</style>
