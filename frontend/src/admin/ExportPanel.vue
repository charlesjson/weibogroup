<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account, Group } from '../types';
import AccountGroupFilter from './AccountGroupFilter.vue';
import { createMessageExportJob, createUserExportJob, downloadExportJob, listExportJobs, statsUsers, type ExportJob } from '../api/admin';
import { localizedError } from '../utils/api';
import { downloadBlob } from '../utils/download';
import { formatTime } from '../utils/format';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();
const { t, locale } = useI18n({ useScope: 'global' });

const accountId = ref('');
const groupId = ref('');
const keyword = ref('');
const fromDate = ref('');
const toDate = ref('');
const format = ref<'csv' | 'xlsx' | 'json'>('xlsx');
const downloading = ref(false);
const feedback = ref('');
const feedbackIsError = ref(false);
const jobs = ref<ExportJob[]>([]);
const jobsError = ref('');
const downloadingJobId = ref<string | null>(null);
let jobsPollTimer: ReturnType<typeof setInterval> | undefined;

async function refreshJobs(): Promise<void> {
  try { jobs.value = await listExportJobs(); jobsError.value = ''; }
  catch (error) { jobsError.value = localizedError(error); }
}

onMounted(() => {
  void refreshJobs();
  jobsPollTimer = setInterval(() => { void refreshJobs(); }, 5000);
});
onUnmounted(() => { if (jobsPollTimer) clearInterval(jobsPollTimer); });

function jobTime(value: number | null): string {
  return value === null ? '' : formatTime(value / 1000);
}

async function onJobDownload(job: ExportJob): Promise<void> {
  downloadingJobId.value = job.id;
  jobsError.value = '';
  try {
    const result = await downloadExportJob(job.id);
    downloadBlob(result.blob, filenameFromDisposition(result, job.format));
  } catch (error) { jobsError.value = localizedError(error, 'admin.ui.downloadFailed'); }
  finally { downloadingJobId.value = null; }
}

watch([accountId, groupId, keyword, fromDate, toDate, format], () => {
  feedback.value = '';
  feedbackIsError.value = false;
});

const exportKeywordTerms = computed<string[]>(() => (
  keyword.value
    .split(/[,\n，、;；]/u)
    .map((term) => term.trim())
    .filter(Boolean)
));
const exportHasFilters = computed(() => Boolean(
  keyword.value.trim() || fromDate.value || toDate.value,
));

function resetExportFilters(): void {
  keyword.value = '';
  fromDate.value = '';
  toDate.value = '';
  format.value = 'xlsx';
}

const dateRangeInvalid = computed(() => Boolean(
  fromDate.value && toDate.value && toDate.value < fromDate.value,
));

function filenameFromDisposition(result: { contentDisposition: string | null }, fallbackExt: string): string {
  const disp = result.contentDisposition ?? '';
  const match = disp.match(/filename\*?=(?:UTF-8'')?([^;]+)/i);
  return match
    ? decodeURIComponent(match[1].trim().replace(/^["']|["']$/g, ''))
    : `export.${fallbackExt}`;
}

async function onDownload() {
  if (!accountId.value || !groupId.value) {
    feedback.value = t('admin.ui.exportRequired');
    feedbackIsError.value = true;
    return;
  }
  if (dateRangeInvalid.value) {
    feedback.value = t('admin.ui.dateRangeInvalid');
    feedbackIsError.value = true;
    return;
  }
  feedback.value = '';
  feedbackIsError.value = false;
  downloading.value = true;
  try {
    await createMessageExportJob({
      accountId: accountId.value,
      groupId: groupId.value,
      format: format.value,
      locale: String(locale.value),
      keyword: keyword.value.trim() || undefined,
      from: fromDate.value || undefined,
      to: toDate.value || undefined,
    });
    await refreshJobs();
    feedback.value = t('admin.ui.exportQueued');
  } catch (error) {
    feedback.value = localizedError(error, 'admin.ui.downloadFailed');
    feedbackIsError.value = true;
  } finally {
    downloading.value = false;
  }
}

// ── Per-user export ──────────────────────────────────────────────────────────

interface SenderOption {
  uid: string;
  screenName: string | null;
  msgCount: number;
}

const userAccountId = ref('');
const userGroupId = ref('');
const senderUid = ref('');
const senderQuery = ref('');
const senderOptions = ref<SenderOption[]>([]);
const sendersLoading = ref(false);
const sendersError = ref('');
const manualUidMode = ref(false);
const manualUid = ref('');
const userFromDate = ref('');
const userToDate = ref('');
const userFormat = ref<'pdf' | 'zip'>('zip');
const userDownloading = ref(false);
const userFeedback = ref('');
const userFeedbackIsError = ref(false);

let senderLoadGeneration = 0;

const userDateRangeInvalid = computed(() => Boolean(
  userFromDate.value && userToDate.value && userToDate.value < userFromDate.value,
));

const selectedSender = computed<SenderOption | null>(() => (
  senderOptions.value.find((option) => option.uid === senderUid.value) ?? null
));

const effectiveSenderUid = computed<string>(() => {
  if (manualUidMode.value) return manualUid.value.trim();
  return senderUid.value;
});

const filteredSenders = computed<SenderOption[]>(() => {
  const query = senderQuery.value.trim().toLowerCase();
  if (!query) return senderOptions.value;
  return senderOptions.value.filter((option) => (
    option.uid.toLowerCase().includes(query)
      || (option.screenName ?? '').toLowerCase().includes(query)
  ));
});

watch([userAccountId, userGroupId], () => {
  senderUid.value = '';
  senderOptions.value = [];
  sendersError.value = '';
  userFeedback.value = '';
  userFeedbackIsError.value = false;
  void loadSenders();
});

watch([senderUid, manualUid, manualUidMode, userFromDate, userToDate, userFormat], () => {
  userFeedback.value = '';
  userFeedbackIsError.value = false;
});

async function loadSenders(): Promise<void> {
  const accountId = userAccountId.value;
  const groupId = userGroupId.value;
  const generation = ++senderLoadGeneration;
  if (!accountId || !groupId) {
    senderOptions.value = [];
    sendersLoading.value = false;
    return;
  }
  sendersLoading.value = true;
  sendersError.value = '';
  try {
    const params = new URLSearchParams({ accountId });
    if (groupId) params.set('groupId', groupId);
    const users = await statsUsers<SenderOption>(params);
    if (generation !== senderLoadGeneration) return;
    senderOptions.value = users.filter((user) => user.uid);
  } catch (error) {
    if (generation !== senderLoadGeneration) return;
    senderOptions.value = [];
    sendersError.value = localizedError(error, 'admin.ui.userStatsLoadFailed');
  } finally {
    if (generation === senderLoadGeneration) sendersLoading.value = false;
  }
}

function senderLabel(option: SenderOption): string {
  const name = option.screenName ?? '';
  return name ? `${name} (${option.uid}) · ${option.msgCount}` : `${option.uid} · ${option.msgCount}`;
}

async function onUserDownload() {
  if (!userAccountId.value || !userGroupId.value) {
    userFeedback.value = t('admin.ui.exportRequired');
    userFeedbackIsError.value = true;
    return;
  }
  if (!effectiveSenderUid.value) {
    userFeedback.value = t('admin.ui.userExportSenderRequired');
    userFeedbackIsError.value = true;
    return;
  }
  if (userDateRangeInvalid.value) {
    userFeedback.value = t('admin.ui.dateRangeInvalid');
    userFeedbackIsError.value = true;
    return;
  }
  userFeedback.value = '';
  userFeedbackIsError.value = false;
  userDownloading.value = true;
  try {
    await createUserExportJob({
      accountId: userAccountId.value,
      groupId: userGroupId.value,
      senderUid: effectiveSenderUid.value,
      format: userFormat.value,
      locale: String(locale.value),
      from: userFromDate.value || undefined,
      to: userToDate.value || undefined,
    });
    await refreshJobs();
    userFeedback.value = t('admin.ui.exportQueued');
  } catch (error) {
    userFeedback.value = localizedError(error, 'admin.ui.downloadFailed');
    userFeedbackIsError.value = true;
  } finally {
    userDownloading.value = false;
  }
}
</script>

<template>
  <div class="export-panels">
    <form class="export-panel admin-form admin-form-card" @submit.prevent="onDownload">
      <header class="panel-heading">
        <div class="panel-heading-copy">
          <div class="panel-kicker">{{ $t('admin.ui.exportDataKicker') }}</div>
          <div class="panel-title">{{ $t('admin.ui.exportMessages') }}</div>
          <p class="panel-description">{{ $t('admin.ui.exportDataDescription') }}</p>
        </div>
        <div class="panel-heading-actions">
          <span class="panel-status" :class="{ filtered: exportHasFilters }">
            <span class="status-dot" aria-hidden="true"></span>
            {{ exportHasFilters ? $t('admin.ui.exportFilteredMessages') : $t('admin.ui.exportAllMessages') }}
          </span>
          <button
            type="button"
            class="admin-btn secondary reset-btn"
            :disabled="!exportHasFilters && format === 'xlsx'"
            @click="resetExportFilters"
          >{{ $t('admin.ui.resetExportFilters') }}</button>
        </div>
      </header>

      <div class="form-grid admin-form-grid">
        <AccountGroupFilter
          v-model:account-id="accountId"
          v-model:group-id="groupId"
          :accounts="accounts"
          :groups-by-account="groupsByAccount"
          account-option-label="selectAccount"
          group-option-label="selectGroup"
          :account-required="true"
          :group-required="true"
          field-class="admin-field"
          label-class="admin-field-label"
          control-class="form-select admin-control"
        />

        <label class="admin-field keyword-field">
          <span class="admin-field-label">{{ $t('admin.ui.exportKeyword') }}</span>
          <textarea
            v-model="keyword"
            class="form-input admin-control keyword-input"
            rows="2"
            maxlength="1000"
            aria-describedby="export-keyword-hint"
            :placeholder="$t('admin.ui.exportKeywordPlaceholder')"
          />
          <span id="export-keyword-hint" class="admin-field-hint">{{ $t('admin.ui.exportKeywordHint') }}</span>
          <div v-if="exportKeywordTerms.length" class="keyword-preview" aria-live="polite">
            <span class="keyword-preview-label">{{ $t('admin.ui.exportKeywordPreview') }}</span>
            <span v-for="term in exportKeywordTerms" :key="term" class="keyword-chip">{{ term }}</span>
          </div>
        </label>

        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.fromDate') }}</span>
          <input v-model="fromDate" type="date" class="form-input admin-control" :max="toDate || undefined" :aria-invalid="dateRangeInvalid" />
        </label>

        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.toDate') }}</span>
          <input v-model="toDate" type="date" class="form-input admin-control" :min="fromDate || undefined" :aria-invalid="dateRangeInvalid" />
        </label>

        <fieldset class="admin-fieldset format-field">
          <legend>{{ $t('admin.ui.format') }}</legend>
          <div class="format-switch admin-segmented">
            <button type="button" :class="{ active: format === 'xlsx' }" :aria-pressed="format === 'xlsx'" @click="format = 'xlsx'">Excel (.xlsx)</button>
            <button type="button" :class="{ active: format === 'csv' }" :aria-pressed="format === 'csv'" @click="format = 'csv'">CSV (.csv)</button>
            <button type="button" :class="{ active: format === 'json' }" :aria-pressed="format === 'json'" @click="format = 'json'">JSON (.json)</button>
          </div>
        </fieldset>
      </div>

      <p v-if="dateRangeInvalid" class="admin-feedback error" role="alert">{{ $t('admin.ui.dateRangeInvalid') }}</p>

      <div class="form-footer admin-form-actions">
        <button
          class="download-btn admin-btn"
          type="submit"
          :disabled="!accountId || !groupId || dateRangeInvalid || downloading"
          :aria-busy="downloading"
        >
          <span v-if="downloading" class="button-spinner" aria-hidden="true"></span>
          {{ downloading ? $t('admin.ui.exportSubmitting') : $t('admin.ui.exportCreate', { format: format.toUpperCase() }) }}
        </button>
        <span v-if="feedback" class="feedback admin-feedback" :class="{ error: feedbackIsError }" role="status" aria-live="polite">
          {{ feedback }}
        </span>
      </div>

      <div class="export-hint">
        {{ $t('admin.ui.exportHint') }}
      </div>
    </form>

    <form class="export-panel admin-form admin-form-card" @submit.prevent="onUserDownload">
      <header class="panel-heading">
        <div class="panel-heading-copy">
          <div class="panel-kicker">{{ $t('admin.ui.userExportKicker') }}</div>
          <div class="panel-title">{{ $t('admin.ui.userExportTitle') }}</div>
          <p class="panel-description">{{ $t('admin.ui.userExportDescription') }}</p>
        </div>
      </header>

      <div class="form-grid admin-form-grid">
        <AccountGroupFilter
          v-model:account-id="userAccountId"
          v-model:group-id="userGroupId"
          :accounts="accounts"
          :groups-by-account="groupsByAccount"
          account-option-label="selectAccount"
          group-option-label="selectGroup"
          :account-required="true"
          :group-required="true"
          field-class="admin-field"
          label-class="admin-field-label"
          control-class="form-select admin-control"
        />

        <label v-if="!manualUidMode" class="admin-field sender-field">
          <span class="admin-field-label">{{ $t('admin.ui.userExportSender') }}</span>
          <input
            v-model="senderQuery"
            type="text"
            class="form-input admin-control"
            :placeholder="$t('admin.ui.userExportSenderSearch')"
          />
          <select
            v-model="senderUid"
            class="form-select admin-control sender-select"
            :disabled="!userAccountId || !userGroupId || sendersLoading"
            required
            size="8"
          >
            <option v-if="sendersLoading" value="" disabled>{{ $t('common.loading') }}</option>
            <option v-else-if="!filteredSenders.length" value="" disabled>{{ $t('admin.ui.userExportNoSenders') }}</option>
            <option v-for="option in filteredSenders" :key="option.uid" :value="option.uid">
              {{ senderLabel(option) }}
            </option>
          </select>
          <span v-if="sendersError" class="sender-error" role="alert">{{ sendersError }}</span>
        </label>

        <label v-else class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.userExportSenderUid') }}</span>
          <input
            v-model="manualUid"
            type="text"
            class="form-input admin-control"
            :placeholder="$t('admin.ui.userExportSenderUidPlaceholder')"
            required
          />
        </label>

        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.fromDate') }}</span>
          <input v-model="userFromDate" type="date" class="form-input admin-control" :max="userToDate || undefined" :aria-invalid="userDateRangeInvalid" />
        </label>

        <label class="admin-field">
          <span class="admin-field-label">{{ $t('admin.ui.toDate') }}</span>
          <input v-model="userToDate" type="date" class="form-input admin-control" :min="userFromDate || undefined" :aria-invalid="userDateRangeInvalid" />
        </label>

        <fieldset class="admin-fieldset format-field">
          <legend>{{ $t('admin.ui.format') }}</legend>
          <div class="format-switch admin-segmented">
            <button type="button" :class="{ active: userFormat === 'zip' }" :aria-pressed="userFormat === 'zip'" @click="userFormat = 'zip'">{{ $t('admin.ui.userExportFormatZip') }}</button>
            <button type="button" :class="{ active: userFormat === 'pdf' }" :aria-pressed="userFormat === 'pdf'" @click="userFormat = 'pdf'">{{ $t('admin.ui.userExportFormatPdf') }}</button>
          </div>
        </fieldset>
      </div>

      <p v-if="userDateRangeInvalid" class="admin-feedback error" role="alert">{{ $t('admin.ui.dateRangeInvalid') }}</p>

      <div class="form-footer admin-form-actions">
        <button
          class="download-btn admin-btn"
          type="submit"
          :disabled="!userAccountId || !userGroupId || !effectiveSenderUid || userDateRangeInvalid || userDownloading"
          :aria-busy="userDownloading"
        >
          <span v-if="userDownloading" class="button-spinner" aria-hidden="true"></span>
          {{ userDownloading ? $t('admin.ui.exportSubmitting') : $t('admin.ui.userExportDownload') }}
        </button>
        <button
          type="button"
          class="admin-btn secondary-btn"
          @click="manualUidMode = !manualUidMode"
        >
          {{ manualUidMode ? $t('admin.ui.userExportPickFromList') : $t('admin.ui.userExportEnterUid') }}
        </button>
        <span v-if="userFeedback" class="feedback admin-feedback" :class="{ error: userFeedbackIsError }" role="status" aria-live="polite">
          {{ userFeedback }}
        </span>
      </div>

      <div class="export-hint">
        {{ $t('admin.ui.userExportHint') }}
      </div>
    </form>

    <section class="export-panel admin-form-card" aria-labelledby="export-jobs-heading">
      <header class="panel-heading">
        <div class="panel-heading-copy">
          <h3 id="export-jobs-heading" class="panel-title">{{ $t('admin.ui.exportJobsTitle') }}</h3>
          <p class="panel-description">{{ $t('admin.ui.exportJobsHint') }}</p>
        </div>
        <button type="button" class="admin-btn secondary-btn" @click="refreshJobs">{{ $t('admin.ui.exportRefresh') }}</button>
      </header>
      <p v-if="jobsError" class="admin-feedback error" role="alert">{{ jobsError }}</p>
      <p v-if="!jobs.length" class="panel-description">{{ $t('admin.ui.exportJobsEmpty') }}</p>
      <ul v-else class="export-job-list">
        <li v-for="job in jobs" :key="job.id" class="export-job">
          <div>
            <strong>{{ job.filename || `${job.groupId} · ${job.format.toUpperCase()}` }}</strong>
            <div class="panel-description">{{ jobTime(job.createdAt) }} · {{ job.kind === 'user' ? $t('admin.ui.userExportTitle') : $t('admin.ui.exportMessages') }}</div>
            <div v-if="job.expiresAt" class="panel-description">{{ $t('admin.ui.exportExpires', { time: jobTime(job.expiresAt) }) }}</div>
          </div>
          <div class="export-job-actions">
            <span class="panel-status">{{ $t(`admin.ui.exportStatus.${job.status}`) }}</span>
            <button v-if="job.status === 'ready'" type="button" class="admin-btn secondary-btn" :disabled="downloadingJobId === job.id" @click="onJobDownload(job)">
              {{ downloadingJobId === job.id ? $t('admin.ui.exportDownloading') : $t('admin.ui.exportDownload') }}
            </button>
            <span v-else-if="job.errorCode === 'NO_MESSAGES'" class="panel-description">{{ $t('admin.ui.exportNoMessages') }}</span>
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.export-panels {
  display: grid;
  gap: 18px;
  width: 100%;
  max-width: 880px;
}

.export-job-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.export-job { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px; border: 1px solid var(--color-border); border-radius: 8px; }
.export-job strong { overflow-wrap: anywhere; }
.export-job-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.export-panel {
  max-width: none;
}

.panel-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--color-line);
}

.panel-heading-copy {
  min-width: 0;
}

.panel-kicker {
  margin-bottom: 4px;
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.16em;
  line-height: 1.2;
  text-transform: uppercase;
}

.panel-title {
  font-weight: 700;
  font-size: 15px;
}

.panel-description {
  margin-top: 4px;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.45;
}

.panel-heading-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.panel-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 6px 9px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.panel-status.filtered {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.reset-btn {
  min-height: 32px;
  padding: 6px 10px;
  font-size: 12px;
}

.form-grid {
  grid-template-columns: repeat(2, minmax(220px, 1fr));
}

.format-field { grid-column: 1 / -1; }

.keyword-field { grid-column: 1 / -1; }

.keyword-input {
  min-height: 72px;
  resize: vertical;
}

.keyword-preview {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: -1px;
}

.keyword-preview-label {
  color: var(--color-muted);
  font-size: 11px;
}

.keyword-chip {
  max-width: 100%;
  overflow: hidden;
  padding: 3px 8px;
  border: 1px solid var(--color-accent-soft);
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 11px;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.button-spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  margin-right: 7px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  vertical-align: -2px;
  animation: export-spin 700ms linear infinite;
}

@keyframes export-spin {
  to { transform: rotate(360deg); }
}

.format-switch {
  width: fit-content;
}

.format-switch button {
  min-width: 128px;
}

.form-footer {
  justify-content: flex-start;
}

.feedback {
  min-height: auto;
}

.feedback.error { color: var(--color-danger); }

.export-hint {
  padding-top: 14px;
  border-top: 1px solid var(--color-line);
  font-size: 12px;
  color: var(--color-muted);
  line-height: 1.5;
}

.sender-field {
  display: grid;
  gap: 6px;
}

.sender-select {
  height: auto;
  padding: 4px;
}

.sender-error {
  color: var(--color-warn);
  font-size: 12px;
}

.secondary-btn {
  background: var(--color-wash);
  color: var(--color-ink);
}

@media (max-width: 720px) {
  .panel-heading {
    flex-direction: column;
    gap: 12px;
  }

  .panel-heading-actions {
    width: 100%;
    justify-content: space-between;
  }

  .form-grid { grid-template-columns: 1fr; }
  .format-field { grid-column: auto; }
  .format-switch { width: 100%; }
  .format-switch button { min-width: 0; }
}

@media (max-width: 420px) {
  .panel-heading-actions {
    align-items: stretch;
    flex-direction: column;
  }

  .panel-status,
  .reset-btn { justify-content: center; width: 100%; }
}
</style>
