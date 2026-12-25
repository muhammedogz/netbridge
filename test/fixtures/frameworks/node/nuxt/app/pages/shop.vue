<script setup lang="ts">
const app = 'shop';
const origin = import.meta.server ? process.env.ORIGIN : '';
const { data } = await useAsyncData(async () => {
  const first = await $fetch(`${origin}/json?call=first`); // first
  const second = await $fetch(`${origin}/json?call=second`); // second
  return { first, second };
});
</script>

<template>
  <pre id="shop" :data-app="app">{{ JSON.stringify(data) }}</pre>
</template>
