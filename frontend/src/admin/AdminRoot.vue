<script setup lang="ts">
import AuthGate from '../auth/AuthGate.vue';
import AdminApp from './AdminApp.vue';
</script>

<template><AuthGate><AdminApp /></AuthGate></template>
