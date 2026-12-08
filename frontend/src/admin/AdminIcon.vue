<script setup lang="ts">
import type { AdminIconName } from './navigation';
defineProps<{ name: AdminIconName | 'cloud' }>();
</script>

<template>
  <svg
    class="admin-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <template v-if="name === 'account'">
      <circle cx="12" cy="8" r="3" />
      <path d="M5.5 20c.7-4 2.9-6 6.5-6s5.8 2 6.5 6" />
    </template>
    <template v-else-if="name === 'people'">
      <path d="M16 19c-.4-3.3-2-5-4.7-5H8.7C6 14 4.4 15.7 4 19" />
      <circle cx="10" cy="8" r="3" />
      <path d="M15 6.5a2.7 2.7 0 0 1 0 5.1M16.5 14.5c2 .7 3.1 2.2 3.5 4.5" />
    </template>
    <template v-else-if="name === 'job'">
      <rect x="4" y="5" width="16" height="15" rx="2" />
      <path d="M8 3v4m8-4v4M8 11h8m-8 4h5" />
    </template>
    <template v-else-if="name === 'trash'">
      <path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" />
    </template>
    <template v-else-if="name === 'filter'">
      <path d="M4 5h16l-6 7v6l-4 2v-8L4 5Z" />
    </template>
    <template v-else-if="name === 'star'">
      <path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.9L12 3Z" />
    </template>
    <template v-else-if="name === 'chart'"><path d="M4 20V10m6 10V4m6 16v-7m4 7H2" /></template>
    <template v-else-if="name === 'export'"><path d="M12 3v12m-4-4 4 4 4-4M5 18v2h14v-2" /></template>
    <template v-else-if="name === 'ai'">
      <path d="m12 3 1.4 4.1L17.5 8.5l-4.1 1.4L12 14l-1.4-4.1-4.1-1.4 4.1-1.4L12 3Z" />
      <path d="m18 14 .8 2.2L21 17l-2.2.8L18 20l-.8-2.2L15 17l2.2-.8L18 14Z" />
    </template>
    <template v-else-if="name === 'notify'">
      <path d="M6 9a6 6 0 0 1 12 0c0 6 2 6 2 8H4c0-2 2-2 2-8m4 11h4" />
    </template>
    <template v-else-if="name === 'shield'">
      <path d="M12 3 5 6v5c0 4.6 2.5 7.8 7 10 4.5-2.2 7-5.4 7-10V6l-7-3Z" />
      <path d="m9 12 2 2 4-5" />
    </template>
    <template v-else-if="name === 'key'">
      <circle cx="8" cy="15" r="4" />
      <path d="m11 12 8-8m-3 3 2 2m-5 1 2 2" />
    </template>
    <template v-else-if="name === 'model'">
      <path d="m12 3 8 4-8 4-8-4 8-4Zm-8 9 8 4 8-4m-16 5 8 4 8-4" />
    </template>
    <template v-else-if="name === 'cloud'">
      <path d="M7.5 18h9.2a3.8 3.8 0 0 0 .5-7.6A5.2 5.2 0 0 0 7 9a4 4 0 0 0 .5 9Z" />
    </template>
  </svg>
</template>

<style scoped>
.admin-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}
</style>
