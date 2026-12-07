<script setup lang="ts">
import type { Account } from '../types';
import NotifyPhase1 from './telegram/NotifyPhase1.vue';
import './telegram/telegram.css';

defineProps<{ accounts: Account[] }>();
</script>

<template>
  <div class="tg-config"><NotifyPhase1 :accounts="accounts" /></div>
</template>
