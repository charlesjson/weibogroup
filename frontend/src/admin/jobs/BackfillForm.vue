<script setup lang="ts">
import { computed, inject, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group } from '../../types';
import { listAccountGroups } from '../../api/accounts';
import { startBackfill } from '../../api/jobs';
import { groupDirectoryKey } from '../../composables/group-directory';
import { createLatestTask } from '../../utils/latest-task';
import { localizedError } from '../../utils/api';

defineProps<{ accounts: Account[] }>();

const emit = defineEmits<{
  /** A backfill job was created — parent should refresh the table. */
  started: [];
}>();

const accountId = ref<string>('');
const groupId = ref<string>('');
const groups = ref<Group[]>([]);
const busy = ref<boolean>(false);
const message = ref<string>('');
const messageIsError = ref<boolean>(false);
const requestCount = ref<number>(20);
const intervalSeconds = ref<number>(6);
const durationMinutes = ref<number>(0);
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const configValid = computed<boolean>(
  () =>
    Number.isInteger(requestCount.value) &&
    requestCount.value >= 1 &&
    requestCount.value <= 100 &&
    Number.isInteger(intervalSeconds.value) &&
    intervalSeconds.value >= 1 &&
    intervalSeconds.value <= 3600 &&
    Number.isInteger(durationMinutes.value) &&
    durationMinutes.value >= 0 &&
    durationMinutes.value <= 10080,
);

const directory = inject(groupDirectoryKey, undefined);

const groupRequest = createLatestTask<Group[]>({
  load: async (signal) => {
    const id = accountId.value;
    if (!id) return [];
    if (!directory) return listAccountGroups(id, signal);
    await directory.ensure(id);
    return directory.groups.value.get(id) ?? [];
  },
  commit: (list) => {
    groups.value = list.filter((g) => g.tracked ?? true);
  },
  error: () => {
    groups.value = [];
  },
});

watch(accountId, () => {
  groupId.value = '';
  groups.value = [];
  void groupRequest.run();
});

onUnmounted(groupRequest.cancel);

async function start(): Promise<void> {
  if (!accountId.value || !groupId.value || !configValid.value || busy.value) return;
  busy.value = true;
  message.value = '';
  messageIsError.value = false;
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
  } catch (err: unknown) {
    message.value = localizedError(err, 'admin.ui.startFailed');
    messageIsError.value = true;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form class="start-bar admin-form-card" @submit.prevent="start">
    <div class="start-heading">
      <span class="start-label">{{ $t('admin.ui.startBackfill') }}</span>
    </div>
    <label class="admin-field account-field">
      <span class="admin-field-label">{{ $t('admin.ui.accountSection') }}</span>
      <select v-model="accountId" class="filter-select admin-control" required>
        <option value="" disabled>{{ $t('admin.ui.chooseAccount') }}</option>
        <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
          {{ a.screenName ?? a.label ?? a.accountId }}
        </option>
      </select>
    </label>
    <label class="admin-field group-field">
      <span class="admin-field-label">{{ $t('admin.ui.groupSection') }}</span>
      <select v-model="groupId" class="filter-select admin-control" :disabled="!accountId" required>
        <option value="" disabled>{{ $t('admin.ui.chooseGroup') }}</option>
        <option v-for="g in groups" :key="g.groupId" :value="g.groupId">
          {{ g.name ?? g.groupId }}
        </option>
      </select>
    </label>
    <label class="config-field">
      <span class="admin-field-label">{{ $t('admin.ui.batchSize') }}</span>
      <input
        v-model.number="requestCount"
        class="config-input admin-control"
        type="number"
        min="1"
        max="100"
        step="1"
        required
      />
    </label>
    <label class="config-field">
      <span class="admin-field-label">{{ $t('admin.ui.intervalSeconds') }}</span>
      <input
        v-model.number="intervalSeconds"
        class="config-input admin-control"
        type="number"
        min="1"
        max="3600"
        step="1"
        required
      />
    </label>
    <label class="config-field">
      <span class="admin-field-label">{{ $t('admin.ui.durationMinutes') }}</span>
      <input
        v-model.number="durationMinutes"
        class="config-input config-input-wide admin-control"
        type="number"
        min="0"
        max="10080"
        step="1"
        required
      />
    </label>
    <button
      class="start-btn admin-btn"
      type="submit"
      :disabled="!accountId || !groupId || !configValid || busy"
    >
      {{ busy ? $t('admin.ui.starting') : $t('admin.ui.startBackfillAction') }}
    </button>
    <span
      v-if="message"
      class="start-msg admin-feedback"
      :class="{ error: messageIsError }"
      role="status"
      aria-live="polite"
      >{{ message }}</span
    >
  </form>
</template>

<style scoped>
.start-bar {
  display: grid;
  grid-template-columns:
    auto minmax(160px, 1.2fr) minmax(160px, 1.2fr) minmax(92px, 0.55fr) minmax(110px, 0.65fr)
    minmax(150px, 0.8fr) auto;
  align-items: end;
  gap: 12px;
}

.start-heading {
  align-self: center;
  padding-right: 4px;
}
.start-label {
  font-size: 14px;
  font-weight: 700;
  color: var(--color-ink);
  white-space: nowrap;
}

.config-field {
  display: grid;
  min-width: 0;
  gap: 7px;
}

.config-input {
  width: 100%;
}

.start-btn {
  white-space: nowrap;
}

.start-msg {
  grid-column: 2 / -1;
  min-height: auto;
}

@media (max-width: 1280px) {
  .start-bar {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .start-heading {
    grid-column: 1 / -1;
  }
  .start-btn {
    width: 100%;
  }
  .start-msg {
    grid-column: 1 / -1;
  }
}

@media (max-width: 720px) {
  .start-bar {
    grid-template-columns: 1fr;
  }
  .start-heading,
  .start-msg {
    grid-column: auto;
  }
}
</style>
