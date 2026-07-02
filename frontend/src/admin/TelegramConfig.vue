<script setup lang="ts">
// Orchestrator for the Telegram admin section: owns the bots/routes state and
// feedback line; the per-concern UI lives in ./telegram/* components.
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account } from '../types';
import { listBots, listRoutes } from '../api/telegram';
import type { BotEntry, RouteEntry } from './telegram/model';
import BotCard from './telegram/BotCard.vue';
import BotForm from './telegram/BotForm.vue';
import DeliveryLog from './telegram/DeliveryLog.vue';
import NotifyPhase1 from './telegram/NotifyPhase1.vue';
import './telegram/telegram.css';

defineProps<{ accounts: Account[] }>();

const bots = ref<BotEntry[]>([]);
const routes = ref<RouteEntry[]>([]);
const loading = ref(false);
const feedback = ref('');
const { t } = useI18n({ useScope: 'global' });

const botFormOpen = ref(false);
const botEditing = ref<BotEntry | null>(null);

const routesByBot = computed(() => {
  const grouped = new Map<number, RouteEntry[]>();
  for (const route of routes.value) {
    const bucket = grouped.get(route.botId) ?? [];
    bucket.push(route);
    grouped.set(route.botId, bucket);
  }
  return grouped;
});

const botCount = computed(() => bots.value.length);
const routeCount = computed(() => routes.value.length);

async function loadConfig(): Promise<void> {
  loading.value = true;
  try {
    const [botData, routeData] = await Promise.all([listBots(), listRoutes()]);
    bots.value = botData;
    routes.value = routeData;
    feedback.value = '';
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : t('admin.ui.telegram.loadFailed');
  } finally {
    loading.value = false;
  }
}

function openCreateBot(): void {
  botEditing.value = null;
  botFormOpen.value = true;
}

function openEditBot(bot: BotEntry): void {
  botEditing.value = bot;
  botFormOpen.value = true;
}

function closeBotForm(): void {
  botFormOpen.value = false;
  botEditing.value = null;
}

async function onBotSaved(): Promise<void> {
  closeBotForm();
  await loadConfig();
}

async function onChanged(): Promise<void> {
  // A bot deletion may orphan the edit form — close it if its target is gone.
  await loadConfig();
  if (botEditing.value && !bots.value.some((b) => b.id === botEditing.value?.id)) closeBotForm();
}

onMounted(loadConfig);
</script>

<template>
  <div class="tg-config">
    <div class="tg-hero">
      <div class="hero-copy">
        <div class="tg-kicker">{{ $t('admin.ui.telegram.kicker') }}</div>
        <h2>{{ $t('admin.ui.telegram.title') }}</h2>
        <p>{{ $t('admin.ui.telegram.description') }}</p>
      </div>
      <div class="hero-side">
        <div class="tg-stats">
          <div><strong>{{ botCount }}</strong><span>{{ $t('admin.ui.telegram.bots') }}</span></div>
          <div><strong>{{ routeCount }}</strong><span>{{ $t('admin.ui.telegram.routes') }}</span></div>
        </div>
        <button class="tg-btn" @click="openCreateBot">{{ $t('admin.ui.telegram.addBot') }}</button>
      </div>
    </div>

    <div v-if="feedback" class="feedback">{{ feedback }}</div>

    <BotForm
      v-if="botFormOpen"
      :bot="botEditing"
      @saved="onBotSaved"
      @cancel="closeBotForm"
      @feedback="feedback = $event"
    />

    <DeliveryLog @feedback="feedback = $event" />

    <NotifyPhase1
      v-if="bots.length"
      :bots="bots"
      @feedback="feedback = $event"
    />

    <div v-if="loading" class="empty">{{ $t('common.loading') }}</div>
    <div v-else-if="!bots.length" class="empty">
      {{ $t('admin.ui.telegram.empty') }}
      <button class="tg-btn ghost inline-btn" @click="openCreateBot">{{ $t('admin.ui.telegram.addFirstBot') }}</button>
    </div>

    <div v-else class="bot-list">
      <BotCard
        v-for="bot in bots"
        :key="bot.id"
        :bot="bot"
        :routes="routesByBot.get(bot.id) ?? []"
        :accounts="accounts"
        @changed="onChanged"
        @edit="openEditBot"
        @feedback="feedback = $event"
      />
    </div>
  </div>
</template>
