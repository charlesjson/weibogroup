<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account, Group } from '../types';
import { listTrash, purgeTrash, restoreTrash, type MessageKey, type TrashMessage } from '../api/trash';
import { formatTime } from '../utils/format';

const props = defineProps<{ accounts: Account[]; groupsByAccount: Map<string, Group[]> }>();
const { t } = useI18n({ useScope: 'global' });
const accountId = ref('');
const groupId = ref('');
const messages = ref<TrashMessage[]>([]);
const total = ref(0);
const page = ref(0);
const loading = ref(false);
const busy = ref(false);
const errorMsg = ref('');
const selected = ref<Set<string>>(new Set());
const PAGE_SIZE = 50;

const groups = computed(() => props.groupsByAccount.get(accountId.value) ?? []);
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));
const allPageSelected = computed(() => messages.value.length > 0 && messages.value.every((message) => selected.value.has(keyOf(message))));

function keyOf(message: MessageKey): string {
  return `${message.accountId}\0${message.groupId}\0${message.messageId}`;
}

function asKey(message: TrashMessage): MessageKey {
  return { accountId: message.accountId, groupId: message.groupId, messageId: message.messageId };
}

async function load(): Promise<void> {
  loading.value = true;
  errorMsg.value = '';
  selected.value = new Set();
  try {
    const result = await listTrash({
      accountId: accountId.value || undefined,
      groupId: groupId.value || undefined,
      limit: PAGE_SIZE,
      offset: page.value * PAGE_SIZE,
    });
    messages.value = result.messages;
    total.value = result.total;
    if (page.value >= totalPages.value) page.value = totalPages.value - 1;
  } catch (error) {
    messages.value = [];
    total.value = 0;
    errorMsg.value = error instanceof Error ? error.message : t('admin.ui.trash.loadFailed');
  } finally {
    loading.value = false;
  }
}

function toggle(message: TrashMessage): void {
  const next = new Set(selected.value);
  const key = keyOf(message);
  if (next.has(key)) next.delete(key); else next.add(key);
  selected.value = next;
}

function togglePage(): void {
  const next = new Set(selected.value);
  for (const message of messages.value) {
    if (allPageSelected.value) next.delete(keyOf(message)); else next.add(keyOf(message));
  }
  selected.value = next;
}

function selectedKeys(): MessageKey[] {
  return messages.value.filter((message) => selected.value.has(keyOf(message))).map(asKey);
}

async function restoreSelected(): Promise<void> {
  const keys = selectedKeys();
  if (keys.length === 0) return;
  busy.value = true;
  try {
    await restoreTrash({ keys });
    await load();
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : t('admin.ui.trash.restoreFailed');
  } finally {
    busy.value = false;
  }
}

async function purgeSelected(): Promise<void> {
  const keys = selectedKeys();
  if (keys.length === 0 || !window.confirm(t('admin.ui.trash.confirmPurgeSelected', { count: keys.length }))) return;
  busy.value = true;
  try {
    await purgeTrash({ keys });
    await load();
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : t('admin.ui.trash.purgeFailed');
  } finally {
    busy.value = false;
  }
}

async function restoreScope(): Promise<void> {
  if (!accountId.value || !window.confirm(t('admin.ui.trash.confirmRestoreScope'))) return;
  busy.value = true;
  try {
    await restoreTrash({ accountId: accountId.value, groupId: groupId.value || undefined });
    await load();
  } finally {
    busy.value = false;
  }
}

async function purgeScope(): Promise<void> {
  if (!accountId.value || !window.confirm(t('admin.ui.trash.confirmPurgeScope'))) return;
  busy.value = true;
  try {
    await purgeTrash({ accountId: accountId.value, groupId: groupId.value || undefined });
    await load();
  } finally {
    busy.value = false;
  }
}

watch(accountId, () => { groupId.value = ''; page.value = 0; void load(); });
watch(groupId, () => { page.value = 0; void load(); });
onMounted(load);
</script>

<template>
  <section class="trash-manager">
    <header class="trash-head">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.trash.kicker') }}</div>
        <h2>{{ $t('admin.ui.trash.title') }}</h2>
        <p>{{ $t('admin.ui.trash.description') }}</p>
      </div>
      <span class="trash-total">{{ $t('admin.ui.totalItems', { count: total.toLocaleString() }) }}</span>
    </header>

    <div class="trash-controls admin-form-card">
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.account') }}</span>
        <select v-model="accountId" class="admin-control">
          <option value="">{{ $t('admin.ui.allAccounts') }}</option>
          <option v-for="account in accounts" :key="account.accountId" :value="account.accountId">
            {{ account.screenName ?? account.label ?? account.accountId }}
          </option>
        </select>
      </label>
      <label class="admin-field">
        <span class="admin-field-label">{{ $t('admin.ui.group') }}</span>
        <select v-model="groupId" class="admin-control" :disabled="!accountId">
          <option value="">{{ $t('admin.ui.allGroups') }}</option>
          <option v-for="group in groups" :key="group.groupId" :value="group.groupId">{{ group.name }}</option>
        </select>
      </label>
      <button class="admin-btn secondary" type="button" :disabled="loading" @click="load">{{ $t('admin.ui.refresh') }}</button>
      <button class="admin-btn secondary" type="button" :disabled="busy || selected.size === 0" @click="restoreSelected">{{ $t('admin.ui.trash.restoreSelected') }}</button>
      <button class="trash-danger" type="button" :disabled="busy || selected.size === 0" @click="purgeSelected">{{ $t('admin.ui.trash.purgeSelected') }}</button>
      <button class="admin-btn secondary" type="button" :disabled="busy || !accountId || total === 0" @click="restoreScope">{{ $t('admin.ui.trash.restoreScope') }}</button>
      <button class="trash-danger" type="button" :disabled="busy || !accountId || total === 0" @click="purgeScope">{{ $t('admin.ui.trash.purgeScope') }}</button>
    </div>

    <div v-if="errorMsg" class="trash-state error">{{ errorMsg }}</div>
    <div v-else-if="loading" class="trash-state">{{ $t('common.loading') }}</div>
    <div v-else-if="messages.length === 0" class="trash-state">{{ $t('admin.ui.trash.empty') }}</div>
    <div v-else class="trash-table-wrap">
      <table class="trash-table">
        <thead>
          <tr>
            <th><input type="checkbox" :checked="allPageSelected" :aria-label="$t('admin.ui.trash.selectPage')" @change="togglePage" /></th>
            <th>{{ $t('admin.ui.deletedAt') }}</th>
            <th>{{ $t('admin.ui.account') }}</th>
            <th>{{ $t('admin.ui.group') }}</th>
            <th>{{ $t('viewer.sender') }}</th>
            <th>{{ $t('common.messages') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="message in messages" :key="keyOf(message)">
            <td><input type="checkbox" :checked="selected.has(keyOf(message))" @change="toggle(message)" /></td>
            <td class="nowrap">{{ formatTime(message.deletedAt) }}</td>
            <td><code>{{ message.accountId }}</code></td>
            <td>{{ message.groupName ?? message.groupId }}</td>
            <td>{{ message.senderName ?? message.senderUid ?? '—' }}</td>
            <td class="content-cell" :title="message.content ?? ''">{{ message.content || '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="totalPages > 1" class="trash-pager">
      <button :disabled="page === 0" @click="page--; load()">{{ $t('admin.ui.previous') }}</button>
      <span>{{ page + 1 }} / {{ totalPages }}</span>
      <button :disabled="page >= totalPages - 1" @click="page++; load()">{{ $t('admin.ui.next') }}</button>
    </div>
  </section>
</template>

<style scoped>
.trash-manager { display: grid; gap: 14px; }
.trash-head { display: flex; justify-content: space-between; gap: 20px; align-items: flex-start; }
.trash-head p { color: var(--color-muted); font-size: 12px; margin-top: 5px; }
.trash-total { color: var(--color-muted); font-size: 12px; white-space: nowrap; }
.trash-controls { display: flex; gap: 8px; align-items: end; flex-wrap: wrap; }
.trash-controls .admin-field { min-width: 180px; flex: 1 1 180px; }
.trash-danger { border: 1px solid var(--color-danger); border-radius: 7px; background: transparent; color: var(--color-danger); padding: 8px 12px; }
.trash-danger:disabled { opacity: .45; }
.trash-state { padding: 42px; border: 1px dashed var(--color-line); text-align: center; color: var(--color-muted); }
.trash-state.error { color: var(--color-danger); }
.trash-table-wrap { overflow-x: auto; border: 1px solid var(--color-line); border-radius: 9px; }
.trash-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.trash-table th, .trash-table td { padding: 9px 10px; border-bottom: 1px solid var(--color-line); text-align: left; }
.trash-table th { color: var(--color-muted); background: var(--color-wash); white-space: nowrap; }
.nowrap { white-space: nowrap; color: var(--color-muted); }
.content-cell { max-width: 420px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.trash-pager { display: flex; justify-content: center; align-items: center; gap: 12px; color: var(--color-muted); font-size: 12px; }
.trash-pager button { border: 1px solid var(--color-line); background: var(--color-panel); border-radius: 6px; padding: 5px 12px; }
@media (max-width: 760px) { .trash-controls { align-items: stretch; } .trash-controls > * { width: 100%; } }
</style>
