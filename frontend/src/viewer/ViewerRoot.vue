<script setup lang="ts">
import AuthGate from '../auth/AuthGate.vue';
import ViewerApp from './ViewerApp.vue';
</script>

<template>
  <AuthGate><ViewerApp /></AuthGate>
</template>
