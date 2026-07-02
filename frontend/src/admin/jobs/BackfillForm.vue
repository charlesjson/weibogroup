<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account, Group } from '../../types';
import { listAccountGroups } from '../../api/accounts';
import { startBackfill } from '../../api/jobs';

defineProps<{ accounts: Account[] }>();

const emit = defineEmits<{
  /** A backfill job was created — parent should refresh the table. */
  started: [];
}>();

const accountId = ref('');
const groupId = ref('');
const groups = ref<Group[]>([]);
const busy = ref(false);
const message = ref('');
const requestCount = ref(20);
const intervalSeconds = ref(6);
const durationMinutes = ref(0);
const { t } = useI18n({ useScope: 'global' });

const configValid = computed(() => (
  Number.isInteger(requestCount.value)
  && requestCount.value >= 1
  && requestCount.value <= 100
  && Number.isInteger(intervalSeconds.value)
  && intervalSeconds.value >= 1
  && intervalSeconds.value <= 3600
  && Number.isInteger(durationMinutes.value)
  && durationMinutes.value >= 0
  && durationMinutes.value <= 10080
));

async function loadGroups(): Promise<void> {
  groupId.value = '';
  groups.value = [];
  if (!accountId.value) return;
  try {
    groups.value = (await listAccountGroups(accountId.value)).filter((g) => g.tracked ?? true);
  } catch {
    groups.value = [];
  }
}

watch(accountId, loadGroups);

async function start(): Promise<void> {
  if (!accountId.value || !groupId.value || !configValid.value || busy.value) return;
  busy.value = true;
  message.value = '';
  try {
    await startBackfill({
      accountId: accountId.value,
      groupId: groupId.value,
      count: requestCount.value,
      intervalSeconds: intervalSeconds.value,
      durationMinutes: durationMinutes.value,
    });
    message.value = t('admin.ui.backfillStarted');
    emit('started');
  } catch (err) {
    message.value = err instanceof Error ? err.message : t('admin.ui.startFailed');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="start-bar">
    <span class="start-label">{{ $t('admin.ui.startBackfill') }}</span>
    <select v-model="accountId" class="filter-select">
      <option value="">{{ $t('admin.ui.chooseAccount') }}</option>
      <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
        {{ a.screenName ?? a.label ?? a.accountId }}
      </option>
    </select>
    <select v-model="groupId" class="filter-select" :disabled="!accountId">
      <option value="">{{ $t('admin.ui.chooseGroup') }}</option>
      <option v-for="g in groups" :key="g.groupId" :value="g.groupId">
        {{ g.name ?? g.groupId }}
      </option>
    </select>
    <label class="config-field">
      <span>{{ $t('admin.ui.batchSize') }}</span>
      <input v-model.number="requestCount" class="config-input" type="number" min="1" max="100">
    </label>
    <label class="config-field">
      <span>{{ $t('admin.ui.intervalSeconds') }}</span>
      <input v-model.number="intervalSeconds" class="config-input" type="number" min="1" max="3600">
    </label>
    <label class="config-field">
      <span>{{ $t('admin.ui.durationMinutes') }}</span>
      <input v-model.number="durationMinutes" class="config-input config-input-wide" type="number" min="0" max="10080">
    </label>
    <button
      class="start-btn"
      :disabled="!accountId || !groupId || !configValid || busy"
      @click="start"
    >{{ busy ? $t('admin.ui.starting') : $t('admin.ui.startBackfillAction') }}</button>
    <span v-if="message" class="start-msg">{{ message }}</span>
  </div>
</template>

<style scoped>
.start-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-wash);
}

.start-label { font-size: 13px; font-weight: 600; color: var(--color-ink); }

.config-field {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--color-muted);
  font-size: 12px;
  white-space: nowrap;
}

.config-input {
  width: 64px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 5px 7px;
  font-size: 13px;
}
.config-input-wide { width: 78px; }

.filter-select {
  border: 1px solid var(--color-line);
  border-radius: 7px; background: var(--color-panel);
  color: var(--color-ink); padding: 5px 10px; font-size: 13px;
}

.start-btn {
  border: none;
  border-radius: 7px;
  background: var(--color-ink);
  color: var(--color-panel);
  padding: 5px 14px; font-size: 13px; font-weight: 500;
  transition: opacity 120ms;
}
.start-btn:hover:not(:disabled) { opacity: 0.85; }
.start-btn:disabled { opacity: 0.5; }

.start-msg { font-size: 12px; color: var(--color-muted); }
</style>
