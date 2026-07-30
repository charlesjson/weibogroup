<script setup lang="ts">
import AuthGate from '../auth/AuthGate.vue';
import AdminApp from './AdminApp.vue';
</script>

<template>
  <AuthGate v-slot="{ user }">
    <AdminApp :current-user="user" />
  </AuthGate>
</template>
