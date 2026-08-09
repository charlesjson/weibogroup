<script setup lang="ts">
import { computed, onUnmounted, ref, watch, type ComputedRef, type Ref } from 'vue';
import {
  createAiSummarySchedule,
  deleteAiSummarySchedule,
  listAiSummaryScheduleRuns,
  listAiSummarySchedules,
  triggerAiSummarySchedule,
  updateAiSummarySchedule,
  type AiSummarySchedule,
  type AiSummaryScheduleRun,
} from '../api/ai';
import type { Account, Group } from '../types';
import { localizedError } from '../utils/api';
import AiAnswer from '../components/AiAnswer.vue';
import AccountGroupFilter from './AccountGroupFilter.vue';

interface AiSummaryScheduleDraft {
  time: string;
  timezone: string;
  prompt: string;
}

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();

const accountId: Ref<string> = ref('');
const groupId: Ref<string> = ref('');
const scheduleTime: Ref<string> = ref('00:10');
const scheduleTimezone: Ref<string> = ref('');
const schedulePrompt: Ref<string> = ref('');
const schedules: Ref<AiSummarySchedule[]> = ref([]);
const scheduleRuns: Ref<Record<string, AiSummaryScheduleRun[]>> = ref({});
const scheduleRunStates: Ref<Record<string, 'idle' | 'loading' | 'loaded'>> = ref({});
const scheduleDrafts: Ref<Record<string, AiSummaryScheduleDraft>> = ref({});
const loading: Ref<boolean> = ref(false);
const saving: Ref<boolean> = ref(false);
const errorMsg: Ref<string> = ref('');
const expandedRunScheduleIds = new Set<string>();
let loadRevision = 0;
let runLoadRevision = 0;

const selectedGroups: ComputedRef<Group[]> = computed(() => (
  accountId.value ? props.groupsByAccount.get(accountId.value) ?? [] : []
));

function accountLabel(id: string): string {
  const account = props.accounts.find((candidate) => candidate.accountId === id);
  return account?.screenName ?? account?.label ?? id;
}

function groupLabel(id: string): string {
  return selectedGroups.value.find((group) => group.groupId === id)?.name ?? id;
}

function resetScheduleDrafts(nextSchedules: readonly AiSummarySchedule[]): void {
  scheduleDrafts.value = Object.fromEntries(nextSchedules.map((schedule) => [
    schedule.id,
    { time: schedule.time, timezone: schedule.timezone, prompt: schedule.prompt ?? '' },
  ]));
}

function retainRunState(nextSchedules: readonly AiSummarySchedule[]): void {
  const scheduleIds = new Set(nextSchedules.map((schedule) => schedule.id));
  scheduleRuns.value = Object.fromEntries(
    Object.entries(scheduleRuns.value).filter(([scheduleId]) => scheduleIds.has(scheduleId)),
  );
  scheduleRunStates.value = Object.fromEntries(
    Object.entries(scheduleRunStates.value).filter(([scheduleId]) => scheduleIds.has(scheduleId)),
  );
  for (const scheduleId of expandedRunScheduleIds) {
    if (!scheduleIds.has(scheduleId)) expandedRunScheduleIds.delete(scheduleId);
  }
}

function resetRunState(): void {
  runLoadRevision += 1;
  scheduleRuns.value = {};
  scheduleRunStates.value = {};
  expandedRunScheduleIds.clear();
}

async function loadSchedules(): Promise<void> {
  const revision = ++loadRevision;
  errorMsg.value = '';
  if (!accountId.value || !groupId.value) {
    schedules.value = [];
    scheduleDrafts.value = {};
    return;
  }
  loading.value = true;
  try {
    const nextSchedules = await listAiSummarySchedules(accountId.value, groupId.value);
    if (revision !== loadRevision) return;
    schedules.value = nextSchedules;
    resetScheduleDrafts(nextSchedules);
    retainRunState(nextSchedules);
  } catch (error: unknown) {
    if (revision === loadRevision) errorMsg.value = localizedError(error, 'admin.ui.aiSchedules.error');
  } finally {
    if (revision === loadRevision) loading.value = false;
  }
}

async function loadScheduleRuns(scheduleId: string, force = false): Promise<void> {
  const currentState = scheduleRunStates.value[scheduleId] ?? 'idle';
  if (currentState === 'loading' || (currentState === 'loaded' && !force)) return;
  const revision = runLoadRevision;
  scheduleRunStates.value = { ...scheduleRunStates.value, [scheduleId]: 'loading' };
  try {
    const runs = await listAiSummaryScheduleRuns(scheduleId);
    if (revision !== runLoadRevision) return;
    scheduleRuns.value = { ...scheduleRuns.value, [scheduleId]: runs };
    scheduleRunStates.value = { ...scheduleRunStates.value, [scheduleId]: 'loaded' };
  } catch (error: unknown) {
    if (revision !== runLoadRevision) return;
    scheduleRunStates.value = { ...scheduleRunStates.value, [scheduleId]: 'idle' };
    errorMsg.value = localizedError(error, 'admin.ui.aiSchedules.error');
  }
}

function onRunsToggle(event: Event, scheduleId: string): void {
  const details = event.currentTarget;
  if (!(details instanceof HTMLDetailsElement)) return;
  if (!details.open) {
    expandedRunScheduleIds.delete(scheduleId);
    return;
  }
  expandedRunScheduleIds.add(scheduleId);
  void loadScheduleRuns(scheduleId);
}

async function runScheduleMutation(
  action: () => Promise<unknown>,
  afterSuccess?: () => void | Promise<void>,
): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  errorMsg.value = '';
  try {
    await action();
    await loadSchedules();
    await afterSuccess?.();
  } catch (error: unknown) {
    errorMsg.value = localizedError(error, 'admin.ui.aiSchedules.error');
  } finally {
    saving.value = false;
  }
}

async function createSchedule(): Promise<void> {
  if (!accountId.value || !groupId.value) return;
  await runScheduleMutation(
    () => createAiSummarySchedule({
      accountId: accountId.value,
      groupId: groupId.value,
      ...(scheduleTime.value.trim() ? { time: scheduleTime.value.trim() } : {}),
      ...(scheduleTimezone.value.trim() ? { timezone: scheduleTimezone.value.trim() } : {}),
      ...(schedulePrompt.value.trim() ? { prompt: schedulePrompt.value.trim() } : {}),
    }),
    () => { schedulePrompt.value = ''; },
  );
}

async function saveSchedule(schedule: AiSummarySchedule): Promise<void> {
  const draft = scheduleDrafts.value[schedule.id];
  if (!draft) return;
  await runScheduleMutation(() => updateAiSummarySchedule(schedule.id, {
    time: draft.time.trim(),
    timezone: draft.timezone.trim(),
    prompt: draft.prompt.trim() || null,
  }));
}

async function setScheduleEnabled(schedule: AiSummarySchedule, enabled: boolean): Promise<void> {
  await runScheduleMutation(() => updateAiSummarySchedule(schedule.id, { enabled }));
}

async function triggerSchedule(schedule: AiSummarySchedule): Promise<void> {
  if (!schedule.enabled) return;
  await runScheduleMutation(
    () => triggerAiSummarySchedule(schedule.id),
    async () => {
      scheduleRunStates.value = { ...scheduleRunStates.value, [schedule.id]: 'idle' };
      if (expandedRunScheduleIds.has(schedule.id)) await loadScheduleRuns(schedule.id, true);
    },
  );
}

async function removeSchedule(schedule: AiSummarySchedule): Promise<void> {
  await runScheduleMutation(() => deleteAiSummarySchedule(schedule.id));
}

watch(
  () => props.accounts.map((account) => account.accountId).join('\n'),
  () => {
    if (!props.accounts.some((account) => account.accountId === accountId.value)) {
      accountId.value = props.accounts[0]?.accountId ?? '';
    }
  },
  { immediate: true },
);

watch(
  [accountId, () => selectedGroups.value.map((group) => group.groupId).join('\n')],
  () => {
    if (!selectedGroups.value.some((group) => group.groupId === groupId.value)) {
      groupId.value = selectedGroups.value[0]?.groupId ?? '';
    }
  },
  { immediate: true },
);

watch([accountId, groupId], () => {
  resetRunState();
  void loadSchedules();
}, { immediate: true });
onUnmounted(() => {
  loadRevision += 1;
  runLoadRevision += 1;
});
</script>

<template>
  <div class="ai-schedules-admin">
    <header class="ai-schedules-heading">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.aiSchedules.kicker') }}</div>
        <h2>{{ $t('admin.ui.aiSchedules.title') }}</h2>
        <p>{{ $t('admin.ui.aiSchedules.help') }}</p>
      </div>
      <span class="schedule-count"><strong>{{ schedules.length }}</strong></span>
    </header>

    <form class="ai-schedule-create admin-form admin-form-card" @submit.prevent="createSchedule">
      <div class="admin-form-grid schedule-create-grid">
        <AccountGroupFilter
          v-model:account-id="accountId"
          v-model:group-id="groupId"
          :accounts="accounts"
          :groups-by-account="groupsByAccount"
          account-option-label="selectAccount"
          group-option-label="selectGroup"
          account-field-label="account"
          group-field-label="group"
          :account-required="true"
          :group-required="true"
        />
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.aiSchedules.time') }}</span>
          <input v-model="scheduleTime" class="admin-control" type="time" required :disabled="saving" />
        </label>
        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.aiSchedules.timezone') }}</span>
          <input
            v-model="scheduleTimezone"
            class="admin-control"
            type="text"
            :placeholder="$t('admin.ui.aiSchedules.timezoneDefault')"
            :disabled="saving"
          />
        </label>
        <label class="admin-field schedule-prompt-field">
          <span class="admin-field-label">{{ $t('admin.ui.aiSchedules.prompt') }}</span>
          <textarea
            v-model="schedulePrompt"
            class="admin-control"
            rows="3"
            maxlength="2000"
            :placeholder="$t('admin.ui.aiSchedules.promptHint')"
            :disabled="saving"
          />
        </label>
      </div>
      <div class="admin-form-actions create-actions">
        <button class="admin-btn" type="submit" :disabled="!accountId || !groupId || saving">
          {{ saving ? $t('admin.ui.aiSchedules.saving') : $t('admin.ui.aiSchedules.create') }}
        </button>
      </div>
    </form>

    <p v-if="errorMsg" class="admin-feedback error" role="alert">{{ errorMsg }}</p>
    <p v-else-if="loading" class="schedule-empty">{{ $t('common.loading') }}</p>
    <p v-else-if="!groupId" class="schedule-empty">{{ $t('admin.ui.selectGroup') }}</p>
    <p v-else-if="schedules.length === 0" class="schedule-empty">{{ $t('admin.ui.aiSchedules.empty') }}</p>

    <section v-else class="schedule-list" :aria-busy="saving">
      <article
        v-for="schedule in schedules"
        :key="schedule.id"
        class="ai-schedule-card admin-form-card"
        :class="{ disabled: !schedule.enabled }"
      >
        <header class="schedule-card-header">
          <div>
            <div class="schedule-scope">{{ accountLabel(schedule.accountId) }} · {{ groupLabel(schedule.groupId) }}</div>
            <strong>{{ schedule.enabled ? $t('admin.ui.aiSchedules.enabled') : $t('admin.ui.aiSchedules.disabled') }}</strong>
            <small>{{ $t('admin.ui.aiSchedules.nextRun', { date: schedule.nextRunDate }) }}</small>
          </div>
          <label class="schedule-switch">
            <input
              type="checkbox"
              :checked="schedule.enabled"
              :disabled="saving"
              @change="setScheduleEnabled(schedule, ($event.target as HTMLInputElement).checked)"
            />
            <span>{{ $t('admin.ui.aiSchedules.enabled') }}</span>
          </label>
        </header>

        <template v-if="scheduleDrafts[schedule.id]">
          <div class="admin-form-grid schedule-edit-grid">
            <label class="admin-field">
              <span class="admin-field-label">{{ $t('admin.ui.aiSchedules.time') }}</span>
              <input v-model="scheduleDrafts[schedule.id].time" class="admin-control" type="time" required :disabled="saving" />
            </label>
            <label class="admin-field">
              <span class="admin-field-label">{{ $t('admin.ui.aiSchedules.timezone') }}</span>
              <input v-model="scheduleDrafts[schedule.id].timezone" class="admin-control" type="text" required :disabled="saving" />
            </label>
            <label class="admin-field schedule-prompt-field">
              <span class="admin-field-label">{{ $t('admin.ui.aiSchedules.prompt') }}</span>
              <textarea v-model="scheduleDrafts[schedule.id].prompt" class="admin-control" rows="3" maxlength="2000" :disabled="saving" />
            </label>
          </div>
          <div class="admin-form-actions schedule-actions">
            <button class="admin-btn secondary" type="button" :disabled="saving || !schedule.enabled" @click="triggerSchedule(schedule)">
              {{ $t('admin.ui.aiSchedules.trigger') }}
            </button>
            <button class="admin-btn" type="button" :disabled="saving" @click="saveSchedule(schedule)">
              {{ $t('admin.ui.aiSchedules.save') }}
            </button>
            <button class="admin-btn danger" type="button" :disabled="saving" @click="removeSchedule(schedule)">
              {{ $t('admin.ui.aiSchedules.delete') }}
            </button>
          </div>
        </template>

        <details class="schedule-runs" @toggle="onRunsToggle($event, schedule.id)">
          <summary>{{ $t('admin.ui.aiSchedules.runs') }}</summary>
          <p v-if="scheduleRunStates[schedule.id] === 'loading'" class="runs-state">{{ $t('common.loading') }}</p>
          <p
            v-else-if="scheduleRunStates[schedule.id] === 'loaded' && !scheduleRuns[schedule.id]?.length"
            class="runs-state"
          >{{ $t('admin.ui.aiSchedules.runsEmpty') }}</p>
          <article v-for="run in scheduleRuns[schedule.id] ?? []" :key="run.id" class="schedule-run">
            <div class="schedule-run-heading">
              <strong>{{ run.summaryDate }}</strong>
              <small>{{ $t(`admin.ui.aiSchedules.runStatus.${run.status}`) }}</small>
            </div>
            <p v-if="run.error" class="run-error">{{ run.error }}</p>
            <p v-else-if="run.job?.error" class="run-error">{{ run.job.error }}</p>
            <div v-if="run.job?.content" class="run-answer">
              <AiAnswer :content="run.job.content" :account-id="schedule.accountId" :group-id="schedule.groupId" />
            </div>
          </article>
        </details>
      </article>
    </section>
  </div>
</template>

<style scoped>
.ai-schedules-admin { display: grid; gap: 16px; min-width: 0; }
.ai-schedules-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.ai-schedules-heading h2 { margin: 2px 0 5px; font-size: 22px; }
.ai-schedules-heading p { color: var(--color-muted); font-size: 12px; line-height: 1.55; }
.schedule-count { color: var(--color-muted); font-family: var(--font-family-mono); font-size: 12px; }
.schedule-count strong { color: var(--color-ink); font-size: 18px; }
.schedule-create-grid { grid-template-columns: repeat(4, minmax(150px, 1fr)); }
.schedule-prompt-field { grid-column: 1 / -1; }
.create-actions { justify-content: flex-start; }
.schedule-empty { padding: 42px 16px; border: 1px dashed var(--color-line); border-radius: 10px; color: var(--color-muted); text-align: center; }
.schedule-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 440px), 1fr)); gap: 14px; align-items: start; }
.ai-schedule-card { display: grid; gap: 16px; }
.ai-schedule-card.disabled { opacity: .68; }
.schedule-card-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
.schedule-card-header > div { display: grid; gap: 4px; }
.schedule-card-header small { color: var(--color-muted); font-size: 11px; }
.schedule-scope { color: var(--color-accent); font-size: 11px; font-weight: 700; }
.schedule-switch { display: flex; align-items: center; gap: 6px; color: var(--color-muted); font-size: 12px; white-space: nowrap; }
.schedule-edit-grid { grid-template-columns: minmax(130px, .7fr) minmax(220px, 1.3fr); }
.schedule-actions { justify-content: flex-start; }
.admin-btn.danger { border: 1px solid var(--color-danger); background: transparent; color: var(--color-danger); }
.admin-btn.danger:hover:not(:disabled) { background: var(--color-danger); color: #fff; }
.schedule-runs { border-top: 1px solid var(--color-line); padding-top: 12px; }
.schedule-runs summary { cursor: pointer; color: var(--color-muted); font-size: 12px; font-weight: 600; }
.runs-state { margin-top: 10px; color: var(--color-muted); font-size: 12px; }
.schedule-run { display: grid; gap: 8px; margin-top: 10px; padding: 10px 12px; border-left: 3px solid var(--color-line); background: var(--color-panel); }
.schedule-run-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.schedule-run-heading small { color: var(--color-muted); font-size: 11px; }
.run-error { color: var(--color-danger); font-size: 12px; }
.run-answer { max-height: 300px; overflow: auto; font-size: 12px; line-height: 1.6; }

@media (max-width: 960px) {
  .schedule-create-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (max-width: 720px) {
  .ai-schedules-heading { display: grid; }
  .schedule-create-grid, .schedule-edit-grid { grid-template-columns: 1fr; }
  .schedule-prompt-field { grid-column: auto; }
  .schedule-card-header { align-items: flex-start; flex-direction: column; }
}
</style>
