<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account } from '../../types';
import { deleteBot, deleteRoute, testBot, updateBot } from '../../api/telegram';
import {
  formatTime, isValidAllowlistEntry, normalizeAllowlistEntry, parseAllowlistEntries,
  summarize, summarizeConditions, type BotEntry, type RouteEntry,
} from './model';
import RouteForm from './RouteForm.vue';

const props = defineProps<{
  bot: BotEntry;
  routes: RouteEntry[];
  accounts: Account[];
}>();

const emit = defineEmits<{
  /** Bots/routes changed on the server — parent should reload. */
  changed: [];
  edit: [bot: BotEntry];
  feedback: [message: string];
}>();

const testing = ref(false);
const routeFormOpen = ref(false);
const routeEditing = ref<RouteEntry | null>(null);
const { t } = useI18n({ useScope: 'global' });

function openCreateRoute(): void {
  routeEditing.value = null;
  routeFormOpen.value = true;
}

function openEditRoute(route: RouteEntry): void {
  routeEditing.value = route;
  routeFormOpen.value = true;
}

function closeRouteForm(): void {
  routeFormOpen.value = false;
  routeEditing.value = null;
}

function onRouteSaved(): void {
  closeRouteForm();
  emit('changed');
}

async function toggleEnabled(): Promise<void> {
  try {
    await updateBot(props.bot.id, { label: props.bot.label, enabled: props.bot.enabled !== 1 });
    emit('feedback', props.bot.enabled === 1 ? t('admin.ui.telegram.botDisabled') : t('admin.ui.telegram.botEnabled'));
    emit('changed');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.toggleFailed'));
  }
}

async function runTest(): Promise<void> {
  testing.value = true;
  emit('feedback', '');
  try {
    const result = await testBot(props.bot.id);
    emit('feedback', result.ok
      ? `✅ ${t('admin.ui.telegramBotAvailableSafe', { username: result.botUsername ? `@${result.botUsername}` : '', name: result.botName ? ` (${result.botName})` : '' })}`
      : `❌ ${t('admin.ui.telegram.testFailed', { reason: result.reason || result.error || t('admin.ui.telegram.unknownError') })}`);
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.testBotFailed'));
  } finally {
    testing.value = false;
  }
}

async function remove(): Promise<void> {
  if (!confirm(t('admin.ui.telegram.deleteBotConfirm', { label: props.bot.label }))) return;
  try {
    await deleteBot(props.bot.id);
    emit('feedback', t('admin.ui.telegram.botDeleted'));
    emit('changed');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.deleteBotFailed'));
  }
}

// ── Command allowlist (chat ids / @usernames), edited as chips and saved on
//    every add/remove so "把 @某人 加进白名单" is a single action. ──────────────
const allowlistEntries = computed(() => parseAllowlistEntries(props.bot.adminChatIds ?? ''));
const allowlistDraft = ref('');
const allowlistError = ref('');

async function saveAllowlist(entries: string[], okMessage: string): Promise<void> {
  const previous = props.bot.adminChatIds;
  props.bot.adminChatIds = entries.join(', ');
  try {
    await updateBot(props.bot.id, { label: props.bot.label, adminChatIds: props.bot.adminChatIds });
    emit('feedback', okMessage);
  } catch (error) {
    props.bot.adminChatIds = previous;
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.allowlistFailed'));
  }
}

async function addAllowlistEntry(): Promise<void> {
  const raw = allowlistDraft.value.trim();
  if (!raw) return;
  if (!isValidAllowlistEntry(raw)) {
    allowlistError.value = t('admin.ui.telegramInvalidAllowlistSafe');
    return;
  }
  allowlistError.value = '';
  const entry = normalizeAllowlistEntry(raw);
  if (allowlistEntries.value.some((e) => e.toLowerCase() === entry.toLowerCase())) {
    allowlistDraft.value = '';
    return;
  }
  await saveAllowlist([...allowlistEntries.value, entry], t('admin.ui.telegram.allowlistAdded', { entry }));
  allowlistDraft.value = '';
}

async function removeAllowlistEntry(entry: string): Promise<void> {
  await saveAllowlist(allowlistEntries.value.filter((e) => e !== entry), t('admin.ui.telegram.allowlistRemoved', { entry }));
}

async function removeRoute(routeId: number): Promise<void> {
  if (!confirm(t('admin.ui.telegram.deleteRouteConfirm'))) return;
  try {
    await deleteRoute(routeId);
    if (routeEditing.value?.id === routeId) closeRouteForm();
    emit('changed');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.deleteRouteFailed'));
  }
}
</script>

<template>
  <section class="panel bot-card">
    <div class="bot-header">
      <div>
        <div class="panel-title">
          {{ bot.label }}
          <span :class="['tag', bot.enabled ? 'tag-ok' : 'tag-off']">{{ bot.enabled ? $t('admin.ui.telegram.enabled') : $t('admin.ui.telegram.disabled') }}</span>
        </div>
        <div class="muted">{{ bot.botToken }}</div>
        <div class="muted">{{ $t('admin.ui.telegram.rulesCreated', { count: routes.length, time: formatTime(bot.createdAt) }) }}</div>
      </div>
      <div class="row actions">
        <button class="tg-btn ghost" :disabled="testing" @click="runTest">
          {{ testing ? $t('admin.ui.telegram.testing') : $t('admin.ui.telegram.test') }}
        </button>
        <button class="tg-btn ghost" @click="toggleEnabled">{{ bot.enabled ? $t('admin.ui.telegram.disabled') : $t('admin.ui.telegram.enabled') }}</button>
        <button class="tg-btn ghost" @click="emit('edit', bot)">{{ $t('admin.ui.telegram.edit') }}</button>
        <button class="tg-btn danger" @click="remove">{{ $t('admin.ui.delete') }}</button>
        <button class="tg-btn" @click="openCreateRoute">{{ $t('admin.ui.telegram.addRoute') }}</button>
      </div>
    </div>

    <div class="admin-allowlist">
      <label :for="`admins-${bot.id}`" class="admin-allowlist-label">
        {{ $t('admin.ui.telegram.commandAllowlist') }}
        <span class="muted">{{ $t('admin.ui.telegramCommandHelpSafe') }}</span>
      </label>
      <div class="allowlist-chips">
        <span v-for="entry in allowlistEntries" :key="entry" class="allowlist-chip">
          {{ entry }}
          <button
            type="button"
            class="chip-remove"
            :aria-label="$t('admin.ui.telegram.removeAllowlist', { entry })"
            @click="removeAllowlistEntry(entry)"
          >×</button>
        </span>
        <form class="chip-add" @submit.prevent="addAllowlistEntry">
          <input
            :id="`admins-${bot.id}`"
            v-model="allowlistDraft"
            class="tg-input"
            :placeholder="$t('admin.ui.telegramAllowlistPlaceholderSafe')"
            @keydown.enter.prevent="addAllowlistEntry"
          />
          <button type="submit" class="tg-btn ghost">{{ $t('admin.ui.telegram.add') }}</button>
        </form>
      </div>
      <div v-if="allowlistError" class="allowlist-error">{{ allowlistError }}</div>
      <div class="muted allowlist-hint">{{ $t('admin.ui.telegram.allowlistHint') }}</div>
    </div>

    <div v-if="!routes.length" class="muted empty-inline">{{ $t('admin.ui.telegram.noRoutes') }}</div>
    <div v-else class="route-list">
      <div v-for="route in routes" :key="route.id" class="route-card">
        <div class="route-top">
          <div>
            <strong>{{ route.label }}</strong>
            <span v-if="route.filterSenderUids || route.filterSenderNames" class="tag">{{ $t('admin.ui.telegram.senderWatch') }}</span>
            <span v-if="route.enabled !== 1" class="tag tag-off">{{ $t('admin.ui.telegram.disabled') }}</span>
          </div>
          <div class="row actions">
            <button class="tg-btn ghost" @click="openEditRoute(route)">{{ $t('admin.ui.telegram.editRoute') }}</button>
            <button class="tg-btn danger" @click="removeRoute(route.id)">{{ $t('admin.ui.delete') }}</button>
          </div>
        </div>
        <div class="route-meta">
          <span><strong>{{ $t('admin.ui.telegram.target') }}</strong>{{ summarize(route.targetChats, $t('admin.ui.telegram.notConfigured')) }}</span>
          <span><strong>{{ $t('admin.ui.telegram.conditions') }}</strong>{{ summarizeConditions(route) }}</span>
          <span><strong>{{ $t('admin.ui.telegram.accounts') }}</strong>{{ summarize(route.filterAccounts, $t('admin.ui.allAccounts')) }}</span>
          <span><strong>{{ $t('admin.ui.telegram.groups') }}</strong>{{ summarize(route.filterGroups, $t('admin.ui.allGroups')) }}</span>
        </div>
      </div>
    </div>

    <RouteForm
      v-if="routeFormOpen"
      :bot-id="bot.id"
      :route="routeEditing"
      :accounts="accounts"
      @saved="onRouteSaved"
      @cancel="closeRouteForm"
      @feedback="emit('feedback', $event)"
    />
  </section>
</template>
