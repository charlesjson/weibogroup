<script setup lang="ts">
import CalendarDate from '../components/CalendarDate.vue';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group } from '../types';
import AccountGroupFilter from './AccountGroupFilter.vue';
import ExportJobsList from './ExportJobsList.vue';
import {
  createMessageExportJob,
  createUserExportJob,
  estimateExport,
  statsUsers,
  type ExportEstimateResponse,
  type ExportJob,
} from '../api/admin';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';
import { formatNumber } from '../utils/format';
import { useExportSubmission } from '../composables/useExportSubmission';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();
const { locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

type DatePreset = 'all' | 'today' | '7d' | '30d' | 'month' | '90d';

const DATE_PRESETS: ReadonlyArray<readonly [DatePreset, string]> = [
  ['all', 'admin.ui.exportDateAll'],
  ['today', 'admin.ui.exportDateToday'],
  ['7d', 'admin.ui.exportDate7d'],
  ['30d', 'admin.ui.exportDate30d'],
  ['month', 'admin.ui.exportDateMonth'],
  ['90d', 'admin.ui.exportDate90d'],
];

interface FormatCardSpec {
  id: 'xlsx' | 'csv' | 'json';
  badge: string;
  label: string;
  tagKey: string;
  hintKey: string;
}

const FORMAT_CARDS: readonly FormatCardSpec[] = [
  {
    id: 'xlsx',
    badge: 'XLSX',
    label: 'Excel (.xlsx)',
    tagKey: 'admin.ui.exportFormatTagXlsx',
    hintKey: 'admin.ui.exportFormatHintXlsx',
  },
  {
    id: 'csv',
    badge: 'CSV',
    label: 'CSV (.csv)',
    tagKey: 'admin.ui.exportFormatTagCsv',
    hintKey: 'admin.ui.exportFormatHintCsv',
  },
  {
    id: 'json',
    badge: 'JSON',
    label: 'JSON (.json)',
    tagKey: 'admin.ui.exportFormatTagJson',
    hintKey: 'admin.ui.exportFormatHintJson',
  },
];

function formatLocalIsoDate(date: Date): string {
  const y: number = date.getFullYear();
  const m: string = String(date.getMonth() + 1).padStart(2, '0');
  const d: string = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function localIsoDateOffset(offsetDays: number): string {
  const now: Date = new Date();
  return formatLocalIsoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays));
}

function monthStartIsoDate(): string {
  const now: Date = new Date();
  return formatLocalIsoDate(new Date(now.getFullYear(), now.getMonth(), 1));
}

function detectDatePreset(from: string, to: string): DatePreset | null {
  if (!from && !to) return 'all';
  const today: string = localIsoDateOffset(0);
  if (to !== today) return null;
  if (from === today) return 'today';
  if (from === localIsoDateOffset(-6)) return '7d';
  if (from === localIsoDateOffset(-29)) return '30d';
  if (from === monthStartIsoDate()) return 'month';
  if (from === localIsoDateOffset(-89)) return '90d';
  return null;
}

function applyPresetRange(preset: DatePreset): { from: string; to: string } {
  if (preset === 'all') return { from: '', to: '' };
  const today: string = localIsoDateOffset(0);
  if (preset === 'today') return { from: today, to: today };
  if (preset === '7d') return { from: localIsoDateOffset(-6), to: today };
  if (preset === '30d') return { from: localIsoDateOffset(-29), to: today };
  if (preset === '90d') return { from: localIsoDateOffset(-89), to: today };
  return { from: monthStartIsoDate(), to: today };
}

function resolveAccountLabel(accounts: Account[], id: string): string {
  if (!id) return '';
  const match: Account | undefined = accounts.find((account) => account.accountId === id);
  return match?.screenName ?? match?.label ?? id;
}

function resolveGroupLabel(groupsByAccount: Map<string, Group[]>, accId: string, grpId: string): string {
  if (!accId || !grpId) return '';
  return groupsByAccount.get(accId)?.find((group) => group.groupId === grpId)?.name ?? grpId;
}

const messageFormRef = ref<HTMLFormElement | null>(null);
const userFormRef = ref<HTMLFormElement | null>(null);

const accountId = ref<string>('');
const groupId = ref<string>('');
const keyword = ref<string>('');
const fromDate = ref<string>('');
const toDate = ref<string>('');
const format = ref<'csv' | 'xlsx' | 'json'>('xlsx');
const exportRefreshKey = ref<number>(0);
const lastQueuedJobId = ref<string | null>(null);

const onQueued = (created?: ExportJob): void => {
  exportRefreshKey.value++;
  if (created?.id) lastQueuedJobId.value = created.id;
};

const {
  submitting,
  feedback,
  feedbackIsError,
  clearFeedback,
  submit,
}: ReturnType<typeof useExportSubmission<ExportJob>> = useExportSubmission<ExportJob>(onQueued);

// ── URL query prefill (?accountId=...&groupId=...) ──────────────────────────
const pendingUrlAccountId = ref<string>('');
const pendingUrlGroupId = ref<string>('');

function tryApplyUrlScope(): void {
  if (pendingUrlAccountId.value && !accountId.value) {
    if (props.accounts.some((acc) => acc.accountId === pendingUrlAccountId.value)) {
      accountId.value = pendingUrlAccountId.value;
      pendingUrlAccountId.value = '';
    }
  }
  if (pendingUrlGroupId.value && accountId.value && !groupId.value) {
    const groups: Group[] | undefined = props.groupsByAccount.get(accountId.value);
    if (groups?.some((grp) => grp.groupId === pendingUrlGroupId.value)) {
      groupId.value = pendingUrlGroupId.value;
      pendingUrlGroupId.value = '';
    }
  }
}

onMounted(() => {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  const qAccount: string = params.get('accountId')?.trim() ?? '';
  const qGroup: string = params.get('groupId')?.trim() ?? '';
  if (qAccount) pendingUrlAccountId.value = qAccount;
  if (qGroup) pendingUrlGroupId.value = qGroup;
  tryApplyUrlScope();
});

watch(
  [() => props.accounts, () => props.groupsByAccount, accountId],
  () => {
    tryApplyUrlScope();
  },
  { deep: true },
);

watch([accountId, groupId, keyword, fromDate, toDate, format], clearFeedback);

const exportKeywordTerms = computed<string[]>(() => {
  const seen: Set<string> = new Set();
  for (const raw of keyword.value.split(/[,\n，、;；]/u)) {
    const trimmed: string = raw.trim();
    if (trimmed) seen.add(trimmed);
  }
  return Array.from(seen);
});

const exportHasFilters = computed<boolean>(() =>
  Boolean(keyword.value.trim() || fromDate.value || toDate.value),
);

const activeDatePreset = computed<DatePreset | null>(() => detectDatePreset(fromDate.value, toDate.value));

function setMessageDatePreset(preset: DatePreset): void {
  const range = applyPresetRange(preset);
  fromDate.value = range.from;
  toDate.value = range.to;
}

function removeKeywordTerm(target: string): void {
  const remaining: string[] = exportKeywordTerms.value.filter((term) => term !== target);
  keyword.value = remaining.join(', ');
}

function resetExportFilters(): void {
  keyword.value = '';
  fromDate.value = '';
  toDate.value = '';
  format.value = 'xlsx';
}

const messageScopeLabel = computed<string>(() => {
  if (!accountId.value || !groupId.value) return '';
  return `${resolveAccountLabel(props.accounts, accountId.value)} · ${resolveGroupLabel(props.groupsByAccount, accountId.value, groupId.value)}`;
});

const dateRangeInvalid = computed<boolean>(() =>
  Boolean(fromDate.value && toDate.value && toDate.value < fromDate.value),
);

function normalizeEstimate(res: ExportEstimateResponse | null): ExportEstimateResponse | null {
  if (!res || typeof res.estimatedRows !== 'number' || !Number.isFinite(res.estimatedRows)) {
    return null;
  }
  return {
    estimatedRows: Math.max(0, Math.floor(res.estimatedRows)),
    truncated: Boolean(res.truncated),
    limit: typeof res.limit === 'number' && Number.isFinite(res.limit) ? res.limit : 0,
    estimatedImages:
      typeof res.estimatedImages === 'number' && Number.isFinite(res.estimatedImages)
        ? Math.max(0, Math.floor(res.estimatedImages))
        : undefined,
    durationMs: typeof res.durationMs === 'number' && Number.isFinite(res.durationMs) ? res.durationMs : 0,
  };
}

// ── Live pre-export estimate (messages) ─────────────────────────────────────
const messageEstimate = ref<ExportEstimateResponse | null>(null);
const messageEstimating = ref<boolean>(false);
let messageEstimateTimer: ReturnType<typeof setTimeout> | undefined;

const messageEstimateTask = createLatestTask<ExportEstimateResponse | null>({
  load: async (signal) => {
    if (!accountId.value || !groupId.value || dateRangeInvalid.value) return null;
    return estimateExport(
      {
        kind: 'messages',
        accountId: accountId.value,
        groupId: groupId.value,
        from: fromDate.value || undefined,
        to: toDate.value || undefined,
        keyword: keyword.value.trim() || undefined,
      },
      signal,
    );
  },
  commit: (res) => {
    messageEstimate.value = normalizeEstimate(res);
  },
  error: () => {
    // Gracefully hide estimate if endpoint is unavailable or fails.
    messageEstimate.value = null;
  },
  pending: (value) => {
    messageEstimating.value = value;
  },
});

watch([accountId, groupId, keyword, fromDate, toDate], () => {
  clearTimeout(messageEstimateTimer);
  messageEstimateTimer = undefined;
  messageEstimateTask.cancel();
  messageEstimate.value = null;
  if (!accountId.value || !groupId.value || dateRangeInvalid.value) return;
  messageEstimateTimer = setTimeout(() => {
    messageEstimateTimer = undefined;
    void messageEstimateTask.run();
  }, 350);
});

async function onSubmit(): Promise<void> {
  const validationError: 'admin.ui.exportRequired' | 'admin.ui.dateRangeInvalid' | undefined =
    !accountId.value || !groupId.value
      ? 'admin.ui.exportRequired'
      : dateRangeInvalid.value
        ? 'admin.ui.dateRangeInvalid'
        : undefined;
  await submit(
    () =>
      createMessageExportJob({
        accountId: accountId.value,
        groupId: groupId.value,
        format: format.value,
        locale: String(locale.value),
        keyword: keyword.value.trim() || undefined,
        from: fromDate.value || undefined,
        to: toDate.value || undefined,
      }),
    validationError,
  );
}

// ── Per-user export ──────────────────────────────────────────────────────────

interface SenderOption {
  uid: string;
  screenName: string | null;
  msgCount: number;
}

const SENDER_PAGE_STEP = 80;

const userAccountId = ref<string>('');
const userGroupId = ref<string>('');
const senderUid = ref<string>('');
const senderQuery = ref<string>('');
const debouncedSenderQuery = ref<string>('');
const senderVisibleLimit = ref<number>(SENDER_PAGE_STEP);
const senderActiveIdx = ref<number>(-1);
const senderListboxRef = ref<HTMLElement | null>(null);
const senderOptions = ref<SenderOption[]>([]);
const sendersLoading = ref<boolean>(false);
const sendersError = ref<string>('');
const manualUidMode = ref<boolean>(false);
const manualUid = ref<string>('');
const userFromDate = ref<string>('');
const userToDate = ref<string>('');

const {
  submitting: userSubmitting,
  feedback: userFeedback,
  feedbackIsError: userFeedbackIsError,
  clearFeedback: clearUserFeedback,
  submit: submitUser,
}: ReturnType<typeof useExportSubmission<ExportJob>> = useExportSubmission<ExportJob>(onQueued);

let senderQueryTimer: ReturnType<typeof setTimeout> | undefined;
watch(senderQuery, (val) => {
  clearTimeout(senderQueryTimer);
  senderVisibleLimit.value = SENDER_PAGE_STEP;
  senderActiveIdx.value = -1;
  if (!val.trim() || senderOptions.value.length <= 200) {
    debouncedSenderQuery.value = val;
    return;
  }
  senderQueryTimer = setTimeout(() => {
    debouncedSenderQuery.value = val;
  }, 120);
});

const senderRequest = createLatestTask<SenderOption[]>({
  load: async (signal) => {
    const targetAccountId: string = userAccountId.value;
    const targetGroupId: string = userGroupId.value;
    if (!targetAccountId || !targetGroupId) return [];
    const params: URLSearchParams = new URLSearchParams({ accountId: targetAccountId });
    if (targetGroupId) params.set('groupId', targetGroupId);
    const users = await statsUsers<SenderOption>(params, signal);
    return users.filter((user) => user.uid);
  },
  commit: (users) => {
    senderOptions.value = users;
  },
  error: (error) => {
    senderOptions.value = [];
    sendersError.value = localizedError(error, 'admin.ui.userStatsLoadFailed');
  },
  pending: (value) => {
    sendersLoading.value = value;
    if (value) sendersError.value = '';
  },
});

const userDateRangeInvalid = computed<boolean>(() =>
  Boolean(userFromDate.value && userToDate.value && userToDate.value < userFromDate.value),
);

const activeUserDatePreset = computed<DatePreset | null>(() =>
  detectDatePreset(userFromDate.value, userToDate.value),
);

function setUserDatePreset(preset: DatePreset): void {
  const range = applyPresetRange(preset);
  userFromDate.value = range.from;
  userToDate.value = range.to;
}

const canSyncScopeFromMessages = computed<boolean>(() =>
  Boolean(
    accountId.value &&
    groupId.value &&
    (userAccountId.value !== accountId.value || userGroupId.value !== groupId.value),
  ),
);

function syncScopeFromMessages(): void {
  if (!accountId.value || !groupId.value) return;
  const targetGroup: string = groupId.value;
  userAccountId.value = accountId.value;
  userGroupId.value = targetGroup;
}

const userHasFilters = computed<boolean>(() =>
  Boolean(
    senderUid.value ||
    senderQuery.value.trim() ||
    manualUid.value.trim() ||
    userFromDate.value ||
    userToDate.value,
  ),
);

function resetUserFilters(): void {
  senderUid.value = '';
  senderQuery.value = '';
  debouncedSenderQuery.value = '';
  manualUid.value = '';
  userFromDate.value = '';
  userToDate.value = '';
  senderActiveIdx.value = -1;
}

const effectiveSenderUid = computed<string>(() => {
  if (manualUidMode.value) return manualUid.value.trim();
  return senderUid.value;
});

const filteredSenders = computed<SenderOption[]>(() => {
  const query: string = debouncedSenderQuery.value.trim().toLowerCase();
  if (!query) return senderOptions.value;
  return senderOptions.value.filter(
    (option) =>
      option.uid.toLowerCase().includes(query) || (option.screenName ?? '').toLowerCase().includes(query),
  );
});

const visibleSenders = computed<SenderOption[]>(() =>
  filteredSenders.value.slice(0, senderVisibleLimit.value),
);

const hiddenSendersCount = computed<number>(() =>
  Math.max(0, filteredSenders.value.length - visibleSenders.value.length),
);

const maxSenderMsgCount = computed<number>(() => {
  let max = 1;
  for (const option of senderOptions.value) {
    if (option.msgCount > max) max = option.msgCount;
  }
  return max;
});

const selectedSenderOption = computed<SenderOption | null>(() => {
  if (!senderUid.value) return null;
  return senderOptions.value.find((option) => option.uid === senderUid.value) ?? null;
});

const userScopeLabel = computed<string>(() => {
  if (!userAccountId.value || !userGroupId.value) return '';
  return `${resolveAccountLabel(props.accounts, userAccountId.value)} · ${resolveGroupLabel(props.groupsByAccount, userAccountId.value, userGroupId.value)}`;
});

const userSenderSummaryLabel = computed<string>(() => {
  if (manualUidMode.value) return manualUid.value.trim() ? `UID ${manualUid.value.trim()}` : '';
  if (!selectedSenderOption.value) return senderUid.value ? `UID ${senderUid.value}` : '';
  return selectedSenderOption.value.screenName || selectedSenderOption.value.uid;
});

function selectSenderOption(option: SenderOption, index: number): void {
  senderUid.value = option.uid;
  senderActiveIdx.value = index;
}

function showMoreSenders(): void {
  senderVisibleLimit.value += SENDER_PAGE_STEP;
}

function scrollSenderOptionIntoView(index: number): void {
  const listEl = senderListboxRef.value;
  if (!listEl) return;
  const items = listEl.querySelectorAll<HTMLElement>('[role="option"]');
  items[index]?.scrollIntoView({ block: 'nearest' });
}

function onSenderKeydown(event: KeyboardEvent): void {
  const list = visibleSenders.value;
  if (!list.length) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    const next = senderActiveIdx.value < 0 ? 0 : Math.min(list.length - 1, senderActiveIdx.value + 1);
    senderActiveIdx.value = next;
    scrollSenderOptionIntoView(next);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    const prev = senderActiveIdx.value <= 0 ? 0 : senderActiveIdx.value - 1;
    senderActiveIdx.value = prev;
    scrollSenderOptionIntoView(prev);
  } else if (event.key === 'Home') {
    event.preventDefault();
    senderActiveIdx.value = 0;
    scrollSenderOptionIntoView(0);
  } else if (event.key === 'End') {
    event.preventDefault();
    senderActiveIdx.value = list.length - 1;
    scrollSenderOptionIntoView(list.length - 1);
  } else if (event.key === 'Enter' && senderActiveIdx.value >= 0 && list[senderActiveIdx.value]) {
    event.preventDefault();
    selectSenderOption(list[senderActiveIdx.value], senderActiveIdx.value);
  }
}

// ── Live pre-export estimate (per-user) ─────────────────────────────────────
const userEstimate = ref<ExportEstimateResponse | null>(null);
const userEstimating = ref<boolean>(false);
let userEstimateTimer: ReturnType<typeof setTimeout> | undefined;

const userEstimateTask = createLatestTask<ExportEstimateResponse | null>({
  load: async (signal) => {
    if (!userAccountId.value || !userGroupId.value || !effectiveSenderUid.value || userDateRangeInvalid.value) {
      return null;
    }
    return estimateExport(
      {
        kind: 'user',
        accountId: userAccountId.value,
        groupId: userGroupId.value,
        senderUid: effectiveSenderUid.value,
        from: userFromDate.value || undefined,
        to: userToDate.value || undefined,
      },
      signal,
    );
  },
  commit: (res) => {
    userEstimate.value = normalizeEstimate(res);
  },
  error: () => {
    userEstimate.value = null;
  },
  pending: (value) => {
    userEstimating.value = value;
  },
});

watch([userAccountId, userGroupId, effectiveSenderUid, userFromDate, userToDate], () => {
  clearTimeout(userEstimateTimer);
  userEstimateTimer = undefined;
  userEstimateTask.cancel();
  userEstimate.value = null;
  if (!userAccountId.value || !userGroupId.value || !effectiveSenderUid.value || userDateRangeInvalid.value) {
    return;
  }
  userEstimateTimer = setTimeout(() => {
    userEstimateTimer = undefined;
    void userEstimateTask.run();
  }, 350);
});

let skipNextSenderReset = false;

watch([userAccountId, userGroupId], () => {
  if (!skipNextSenderReset) {
    senderUid.value = '';
    senderQuery.value = '';
    debouncedSenderQuery.value = '';
  }
  skipNextSenderReset = false;
  senderVisibleLimit.value = SENDER_PAGE_STEP;
  senderActiveIdx.value = -1;
  senderOptions.value = [];
  sendersError.value = '';
  clearUserFeedback();
  void loadSenders();
});

watch([senderUid, manualUid, manualUidMode, userFromDate, userToDate], clearUserFeedback);

async function loadSenders(): Promise<void> {
  await senderRequest.run();
}

async function onUserSubmit(): Promise<void> {
  const validationError:
    | 'admin.ui.exportRequired'
    | 'admin.ui.dateRangeInvalid'
    | 'admin.ui.userExportSenderRequired'
    | undefined =
    !userAccountId.value || !userGroupId.value
      ? 'admin.ui.exportRequired'
      : !effectiveSenderUid.value
        ? 'admin.ui.userExportSenderRequired'
        : userDateRangeInvalid.value
          ? 'admin.ui.dateRangeInvalid'
          : undefined;
  await submitUser(
    () =>
      createUserExportJob({
        accountId: userAccountId.value,
        groupId: userGroupId.value,
        senderUid: effectiveSenderUid.value,
        format: 'zip',
        locale: String(locale.value),
        from: userFromDate.value || undefined,
        to: userToDate.value || undefined,
      }),
    validationError,
  );
}

// ── Reuse historical job settings ───────────────────────────────────────────
function onReuseJob(job: ExportJob): void {
  const params = job.params ?? {};
  if (job.kind === 'user') {
    skipNextSenderReset = true;
    userAccountId.value = job.accountId;
    userGroupId.value = job.groupId;
    userFromDate.value = params.from ?? '';
    userToDate.value = params.to ?? '';
    if (params.senderUid) {
      manualUidMode.value = true;
      manualUid.value = params.senderUid;
      senderUid.value = params.senderUid;
    }
    void nextTick(() => userFormRef.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
    return;
  }

  accountId.value = job.accountId;
  groupId.value = job.groupId;
  keyword.value = params.keyword ?? '';
  fromDate.value = params.from ?? '';
  toDate.value = params.to ?? '';
  if (job.format === 'csv' || job.format === 'xlsx' || job.format === 'json') {
    format.value = job.format;
  }
  void nextTick(() => messageFormRef.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
}

onUnmounted(() => {
  clearTimeout(messageEstimateTimer);
  clearTimeout(userEstimateTimer);
  clearTimeout(senderQueryTimer);
  messageEstimateTask.cancel();
  userEstimateTask.cancel();
  senderRequest.cancel();
});
</script>

<template>
  <div class="export-panels">
    <div class="export-forms-column">
      <form ref="messageFormRef" class="export-panel admin-form admin-form-card" @submit.prevent="onSubmit">
        <header class="panel-heading">
          <div class="panel-heading-copy">
            <div class="panel-kicker">{{ $t('admin.ui.exportDataKicker') }}</div>
            <div class="panel-title">{{ $t('admin.ui.exportMessages') }}</div>
            <p class="panel-description">{{ $t('admin.ui.exportDataDescription') }}</p>
          </div>
          <div class="panel-heading-actions">
            <span class="panel-status" :class="{ filtered: exportHasFilters }">
              <span class="status-dot" aria-hidden="true"></span>
              {{
                exportHasFilters ? $t('admin.ui.exportFilteredMessages') : $t('admin.ui.exportAllMessages')
              }}
            </span>
            <button
              type="button"
              class="admin-btn secondary reset-btn"
              :disabled="!exportHasFilters && format === 'xlsx'"
              @click="resetExportFilters"
            >
              {{ $t('admin.ui.resetExportFilters') }}
            </button>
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
            <span id="export-keyword-hint" class="admin-field-hint">{{
              $t('admin.ui.exportKeywordHint')
            }}</span>
            <div v-if="exportKeywordTerms.length" class="keyword-preview" aria-live="polite">
              <span class="keyword-preview-label">{{ $t('admin.ui.exportKeywordPreview') }}</span>
              <button
                v-for="term in exportKeywordTerms"
                :key="term"
                type="button"
                class="keyword-chip"
                :title="$t('admin.ui.exportKeywordRemove', { term })"
                @click="removeKeywordTerm(term)"
              >
                {{ term
                }}<svg
                  class="chip-remove-icon"
                  viewBox="0 0 12 12"
                  width="10"
                  height="10"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  aria-hidden="true"
                >
                  <path d="M3 3l6 6M9 3 3 9" />
                </svg>
              </button>
            </div>
          </label>

          <div class="preset-row">
            <span class="admin-field-label">{{ $t('admin.ui.exportDatePresets') }}</span>
            <div class="date-presets" role="group" :aria-label="$t('admin.ui.exportDatePresets')">
              <button
                v-for="[preset, labelKey] in DATE_PRESETS"
                :key="preset"
                type="button"
                class="preset-pill"
                :class="{ active: activeDatePreset === preset }"
                @click="setMessageDatePreset(preset)"
              >
                {{ $t(labelKey) }}
              </button>
            </div>
          </div>

          <label class="admin-field">
            <span class="admin-field-label">{{ $t('admin.ui.fromDate') }}</span>
            <CalendarDate
              v-model="fromDate"
              :label="$t('admin.ui.fromDate')"
              :max="toDate || undefined"
              :aria-invalid="dateRangeInvalid"
            />
          </label>

          <label class="admin-field">
            <span class="admin-field-label">{{ $t('admin.ui.toDate') }}</span>
            <CalendarDate
              v-model="toDate"
              :label="$t('admin.ui.toDate')"
              :min="fromDate || undefined"
              :aria-invalid="dateRangeInvalid"
            />
          </label>

          <fieldset class="admin-fieldset format-field">
            <legend>{{ $t('admin.ui.format') }}</legend>
            <div class="format-cards" role="group" :aria-label="$t('admin.ui.format')">
              <button
                v-for="card in FORMAT_CARDS"
                :key="card.id"
                type="button"
                class="format-card"
                :class="[{ active: format === card.id }, `card-${card.id}`]"
                :aria-pressed="format === card.id"
                @click="format = card.id"
              >
                <span class="format-card-head">
                  <span class="format-card-title">{{ card.label }}</span>
                  <span class="format-card-tag">{{ $t(card.tagKey) }}</span>
                </span>
                <span class="format-card-desc">{{ $t(card.hintKey) }}</span>
              </button>
            </div>
          </fieldset>
        </div>

        <p v-if="dateRangeInvalid" class="admin-feedback error" role="alert">
          {{ $t('admin.ui.dateRangeInvalid') }}
        </p>

        <div class="export-summary">
          <span class="summary-chip" :class="{ muted: !messageScopeLabel }">
            {{ messageScopeLabel || $t('admin.ui.exportSummaryScopeEmpty') }}
          </span>
          <span class="summary-chip">
            {{ fromDate || toDate ? `${fromDate || '…'} ~ ${toDate || '…'}` : $t('admin.ui.unlimited') }}
          </span>
          <span v-if="exportKeywordTerms.length" class="summary-chip accent">
            {{ $t('admin.ui.exportSummaryKeywords', { count: exportKeywordTerms.length }) }}
          </span>
          <span class="summary-chip mono">{{ format.toUpperCase() }}</span>

          <span v-if="messageEstimating" class="summary-chip muted estimate-chip">
            <span class="mini-spinner" aria-hidden="true"></span>
            {{ $t('admin.ui.exportEstimateLoading') }}
          </span>
          <template v-else-if="messageEstimate">
            <span
              class="summary-chip estimate-chip"
              :class="messageEstimate.estimatedRows === 0 ? 'warn' : 'ok'"
            >
              {{
                messageEstimate.estimatedRows === 0
                  ? $t('admin.ui.exportEstimateEmpty')
                  : $t('admin.ui.exportEstimateRows', { count: formatNumber(messageEstimate.estimatedRows) })
              }}
            </span>
            <span v-if="messageEstimate.truncated" class="summary-chip warn estimate-chip">
              {{ $t('admin.ui.exportEstimateTruncated', { limit: formatNumber(messageEstimate.limit) }) }}
            </span>
          </template>
        </div>

        <div class="form-footer admin-form-actions">
          <button
            class="download-btn admin-btn"
            type="submit"
            :disabled="!accountId || !groupId || dateRangeInvalid || submitting"
            :aria-busy="submitting"
          >
            <span v-if="submitting" class="button-spinner" aria-hidden="true"></span>
            {{
              submitting
                ? $t('admin.ui.exportSubmitting')
                : $t('admin.ui.exportCreate', { format: format.toUpperCase() })
            }}
          </button>
          <span
            v-if="feedback"
            class="feedback admin-feedback"
            :class="{ error: feedbackIsError, success: !feedbackIsError }"
            role="status"
            aria-live="polite"
          >
            {{ feedback }}
          </span>
        </div>

        <div class="export-hint">
          {{ $t('admin.ui.exportHint') }}
        </div>
      </form>

      <form ref="userFormRef" class="export-panel admin-form admin-form-card" @submit.prevent="onUserSubmit">
        <header class="panel-heading">
          <div class="panel-heading-copy">
            <div class="panel-kicker">{{ $t('admin.ui.userExportKicker') }}</div>
            <div class="panel-title">{{ $t('admin.ui.userExportTitle') }}</div>
            <p class="panel-description">{{ $t('admin.ui.userExportDescription') }}</p>
          </div>
          <div class="panel-heading-actions">
            <button
              v-if="canSyncScopeFromMessages"
              type="button"
              class="admin-btn secondary reset-btn"
              @click="syncScopeFromMessages"
            >
              {{ $t('admin.ui.exportSyncScope') }}
            </button>
            <button
              type="button"
              class="admin-btn secondary reset-btn"
              :disabled="!userHasFilters"
              @click="resetUserFilters"
            >
              {{ $t('admin.ui.exportClearUserFilters') }}
            </button>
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

          <div v-if="!manualUidMode" class="admin-field sender-field">
            <div class="sender-field-header">
              <label for="user-export-sender-search" class="admin-field-label">{{
                $t('admin.ui.userExportSender')
              }}</label>
              <button type="button" class="mode-toggle-btn" @click="manualUidMode = !manualUidMode">
                {{ $t('admin.ui.userExportEnterUid') }}
              </button>
            </div>
            <div class="sender-search-row">
              <input
                id="user-export-sender-search"
                v-model="senderQuery"
                type="text"
                class="form-input admin-control"
                :disabled="!userAccountId || !userGroupId || sendersLoading"
                :placeholder="$t('admin.ui.userExportSenderSearch')"
                @keydown="onSenderKeydown"
              />
              <span v-if="senderOptions.length" class="sender-count-badge">
                {{
                  senderQuery.trim()
                    ? $t('admin.ui.userExportSenderMatched', {
                        matched: filteredSenders.length,
                        total: senderOptions.length,
                      })
                    : $t('admin.ui.userExportSenderCount', { count: senderOptions.length })
                }}
              </span>
            </div>

            <div
              ref="senderListboxRef"
              class="sender-listbox"
              role="listbox"
              tabindex="0"
              :aria-label="$t('admin.ui.userExportSender')"
              @keydown="onSenderKeydown"
            >
              <div v-if="!userAccountId || !userGroupId" class="sender-listbox-empty">
                {{ $t('admin.ui.userExportSelectScopeFirst') }}
              </div>
              <div v-else-if="sendersLoading" class="sender-listbox-skeleton" aria-busy="true">
                <div v-for="n in 4" :key="n" class="admin-skeleton sender-skeleton-row"></div>
              </div>
              <div v-else-if="debouncedSenderQuery.trim() && !filteredSenders.length" class="sender-listbox-empty">
                {{ $t('admin.ui.userExportNoSenderMatch') }}
              </div>
              <div v-else-if="!filteredSenders.length" class="sender-listbox-empty">
                {{ $t('admin.ui.userExportNoSenders') }}
              </div>
              <template v-else>
                <button
                  v-for="(option, index) in visibleSenders"
                  :key="option.uid"
                  type="button"
                  role="option"
                  class="sender-option"
                  :class="{
                    selected: senderUid === option.uid,
                    active: senderActiveIdx === index,
                  }"
                  :aria-selected="senderUid === option.uid"
                  @click="selectSenderOption(option, index)"
                >
                  <span
                    class="sender-option-bar"
                    :style="{ width: `${Math.max(4, Math.round((option.msgCount / maxSenderMsgCount) * 100))}%` }"
                    aria-hidden="true"
                  ></span>
                  <span class="sender-option-main">
                    <span class="sender-option-name">{{ option.screenName || option.uid }}</span>
                    <span v-if="option.screenName" class="sender-option-uid">{{ option.uid }}</span>
                  </span>
                  <span class="sender-option-count">{{ formatNumber(option.msgCount) }}</span>
                </button>
                <button
                  v-if="hiddenSendersCount > 0"
                  type="button"
                  class="sender-show-more"
                  @click="showMoreSenders"
                >
                  {{ $t('admin.ui.userExportShowMoreSenders', { count: formatNumber(hiddenSendersCount) }) }}
                </button>
              </template>
            </div>

            <div v-if="selectedSenderOption" class="selected-sender-pill">
              <span class="selected-sender-label">{{ $t('admin.ui.userExportSelectedSender') }}:</span>
              <strong>{{ selectedSenderOption.screenName || selectedSenderOption.uid }}</strong>
              <span class="selected-sender-uid">({{ selectedSenderOption.uid }})</span>
            </div>
            <span v-if="sendersError" class="sender-error" role="alert">{{ sendersError }}</span>
          </div>

          <div v-else class="admin-field sender-field">
            <div class="sender-field-header">
              <label for="user-export-manual-uid" class="admin-field-label">{{
                $t('admin.ui.userExportSenderUid')
              }}</label>
              <button type="button" class="mode-toggle-btn" @click="manualUidMode = !manualUidMode">
                {{ $t('admin.ui.userExportPickFromList') }}
              </button>
            </div>
            <input
              id="user-export-manual-uid"
              v-model="manualUid"
              type="text"
              class="form-input admin-control"
              :placeholder="$t('admin.ui.userExportSenderUidPlaceholder')"
              required
            />
          </div>

          <div class="preset-row">
            <span class="admin-field-label">{{ $t('admin.ui.exportDatePresets') }}</span>
            <div class="date-presets" role="group" :aria-label="$t('admin.ui.exportDatePresets')">
              <button
                v-for="[preset, labelKey] in DATE_PRESETS"
                :key="preset"
                type="button"
                class="preset-pill"
                :class="{ active: activeUserDatePreset === preset }"
                @click="setUserDatePreset(preset)"
              >
                {{ $t(labelKey) }}
              </button>
            </div>
          </div>

          <label class="admin-field">
            <span class="admin-field-label">{{ $t('admin.ui.fromDate') }}</span>
            <CalendarDate
              v-model="userFromDate"
              :label="$t('admin.ui.fromDate')"
              :max="userToDate || undefined"
              :aria-invalid="userDateRangeInvalid"
            />
          </label>

          <label class="admin-field">
            <span class="admin-field-label">{{ $t('admin.ui.toDate') }}</span>
            <CalendarDate
              v-model="userToDate"
              :label="$t('admin.ui.toDate')"
              :min="userFromDate || undefined"
              :aria-invalid="userDateRangeInvalid"
            />
          </label>
        </div>

        <p v-if="userDateRangeInvalid" class="admin-feedback error" role="alert">
          {{ $t('admin.ui.dateRangeInvalid') }}
        </p>

        <div class="export-summary">
          <span class="summary-chip" :class="{ muted: !userScopeLabel }">
            {{ userScopeLabel || $t('admin.ui.exportSummaryScopeEmpty') }}
          </span>
          <span class="summary-chip" :class="userSenderSummaryLabel ? 'accent' : 'muted'">
            {{ userSenderSummaryLabel || $t('admin.ui.userExportSummarySenderEmpty') }}
          </span>
          <span class="summary-chip">
            {{
              userFromDate || userToDate
                ? `${userFromDate || '…'} ~ ${userToDate || '…'}`
                : $t('admin.ui.unlimited')
            }}
          </span>
          <span class="summary-chip mono">ZIP</span>

          <span v-if="userEstimating" class="summary-chip muted estimate-chip">
            <span class="mini-spinner" aria-hidden="true"></span>
            {{ $t('admin.ui.exportEstimateLoading') }}
          </span>
          <template v-else-if="userEstimate">
            <span
              class="summary-chip estimate-chip"
              :class="userEstimate.estimatedRows === 0 ? 'warn' : 'ok'"
            >
              {{
                userEstimate.estimatedRows === 0
                  ? $t('admin.ui.exportEstimateEmpty')
                  : $t('admin.ui.exportEstimateRows', { count: formatNumber(userEstimate.estimatedRows) })
              }}
            </span>
            <span v-if="(userEstimate.estimatedImages ?? 0) > 0" class="summary-chip estimate-chip">
              {{ $t('admin.ui.exportEstimateImages', { count: formatNumber(userEstimate.estimatedImages ?? 0) }) }}
            </span>
            <span v-if="userEstimate.truncated" class="summary-chip warn estimate-chip">
              {{ $t('admin.ui.exportEstimateTruncated', { limit: formatNumber(userEstimate.limit) }) }}
            </span>
          </template>
        </div>

        <div class="form-footer admin-form-actions">
          <button
            class="download-btn admin-btn"
            type="submit"
            :disabled="
              !userAccountId || !userGroupId || !effectiveSenderUid || userDateRangeInvalid || userSubmitting
            "
            :aria-busy="userSubmitting"
          >
            <span v-if="userSubmitting" class="button-spinner" aria-hidden="true"></span>
            {{ userSubmitting ? $t('admin.ui.exportSubmitting') : $t('admin.ui.userExportDownload') }}
          </button>
          <span
            v-if="userFeedback"
            class="feedback admin-feedback"
            :class="{ error: userFeedbackIsError, success: !userFeedbackIsError }"
            role="status"
            aria-live="polite"
          >
            {{ userFeedback }}
          </span>
        </div>

        <div class="export-hint">
          {{ $t('admin.ui.userExportHint') }}
        </div>
      </form>
    </div>

    <div class="export-history-column">
      <ExportJobsList
        :refresh-key="exportRefreshKey"
        :groups-by-account="groupsByAccount"
        :highlight-job-id="lastQueuedJobId"
        @reuse-job="onReuseJob"
      />
    </div>
  </div>
</template>

<style scoped>
.export-panels {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 18px;
  width: 100%;
  max-width: 1320px;
  align-items: start;
}

.export-forms-column {
  display: grid;
  gap: 18px;
  min-width: 0;
}

.export-history-column {
  min-width: 0;
}

@media (min-width: 1100px) {
  .export-panels {
    grid-template-columns: minmax(0, 1.35fr) minmax(320px, 0.9fr);
  }

  .export-history-column {
    position: sticky;
    top: 0;
  }
}

.export-panel {
  max-width: none;
  min-width: 0;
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
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.format-field,
.keyword-field,
.sender-field,
.preset-row {
  grid-column: 1 / -1;
  min-width: 0;
}

.preset-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-wash);
}

.date-presets {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.preset-pill {
  border: 1px solid var(--color-line);
  border-radius: 999px;
  padding: 4px 10px;
  background: var(--color-panel);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
  transition:
    border-color 120ms ease,
    background-color 120ms ease,
    color 120ms ease;
}

.preset-pill:hover {
  border-color: var(--color-muted);
  color: var(--color-ink);
}

.preset-pill.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.keyword-input {
  min-height: 72px;
  resize: vertical;
}

.keyword-preview {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 2px;
}

.keyword-preview-label {
  color: var(--color-muted);
  font-size: 11px;
}

.keyword-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  overflow: hidden;
  padding: 3px 8px;
  border: 1px solid var(--color-accent-soft);
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  transition:
    border-color 120ms ease,
    background-color 120ms ease;
}

.keyword-chip:hover {
  border-color: var(--color-accent);
}

.chip-remove-icon {
  flex-shrink: 0;
  opacity: 0.75;
}

.keyword-chip:hover .chip-remove-icon {
  opacity: 1;
}

/* Format comparison cards */
.format-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.format-card {
  display: grid;
  align-content: start;
  gap: 6px;
  min-width: 0;
  padding: 11px 12px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background-color 140ms ease,
    box-shadow 140ms ease;
}

.format-card:hover:not(.active) {
  border-color: color-mix(in srgb, var(--color-muted) 55%, var(--color-line));
  background: var(--color-wash);
}

.format-card.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-accent) 18%, transparent);
}

.format-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.format-card-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--color-ink);
}

.format-card.active .format-card-title {
  color: var(--color-accent);
}

.format-card-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}

.format-card.active .format-card-tag {
  background: color-mix(in srgb, var(--color-accent) 18%, transparent);
  color: var(--color-accent);
}

.format-card-desc {
  font-size: 11px;
  line-height: 1.45;
  color: var(--color-muted);
}

.button-spinner,
.mini-spinner {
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

.mini-spinner {
  width: 10px;
  height: 10px;
  margin-right: 4px;
  border-width: 1.6px;
  vertical-align: middle;
}

@keyframes export-spin {
  to {
    transform: rotate(360deg);
  }
}

.export-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
}

.summary-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-ink);
  font-size: 11px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.summary-chip.muted {
  color: var(--color-muted);
  font-weight: 500;
}

.summary-chip.accent {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.summary-chip.ok {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.summary-chip.warn {
  background: color-mix(in srgb, var(--color-warn) 14%, transparent);
  color: var(--color-warn);
}

.summary-chip.mono {
  font-family: var(--font-family-mono);
}

.form-footer {
  justify-content: flex-start;
}

.feedback {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 5px 11px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
}

.feedback.success {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.feedback.error {
  background: color-mix(in srgb, var(--color-danger) 12%, transparent);
  color: var(--color-danger);
}

.export-hint {
  padding-top: 14px;
  border-top: 1px solid var(--color-line);
  font-size: 12px;
  color: var(--color-muted);
  line-height: 1.5;
}

.sender-field {
  display: grid;
  gap: 7px;
}

.sender-field-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.mode-toggle-btn {
  border: 1px solid var(--color-line);
  border-radius: 999px;
  padding: 3px 10px;
  background: var(--color-panel);
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition:
    border-color 120ms ease,
    background-color 120ms ease;
}

.mode-toggle-btn:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.sender-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sender-search-row > input {
  flex: 1;
  min-width: 0;
}

.sender-count-badge {
  flex-shrink: 0;
  padding: 4px 8px;
  border-radius: 999px;
  background: var(--color-wash);
  border: 1px solid var(--color-line);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

/* Styled searchable sender listbox */
.sender-listbox {
  display: grid;
  align-content: start;
  gap: 2px;
  max-height: 204px;
  min-height: 112px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
}

.sender-listbox:focus-visible {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}

.sender-listbox-empty {
  display: grid;
  place-items: center;
  min-height: 98px;
  padding: 12px;
  color: var(--color-muted);
  font-size: 12px;
  text-align: center;
}

.sender-listbox-skeleton {
  display: grid;
  gap: 6px;
  padding: 6px;
}

.sender-skeleton-row {
  height: 28px;
}

.sender-option {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 9px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--color-ink);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition:
    background-color 110ms ease,
    border-color 110ms ease;
}

.sender-option-bar {
  position: absolute;
  inset: 0 auto 0 0;
  background: color-mix(in srgb, var(--color-accent) 7%, transparent);
  pointer-events: none;
}

.sender-option:hover,
.sender-option.active {
  background: var(--color-wash);
}

.sender-option.selected {
  border-color: color-mix(in srgb, var(--color-accent) 45%, transparent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.sender-option-main {
  position: relative;
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.sender-option-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sender-option-uid {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 11px;
  flex-shrink: 0;
}

.sender-option.selected .sender-option-uid {
  color: var(--color-accent);
  opacity: 0.85;
}

.sender-option-count {
  position: relative;
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 600;
}

.sender-option.selected .sender-option-count {
  background: color-mix(in srgb, var(--color-accent) 18%, transparent);
  color: var(--color-accent);
}

.sender-show-more {
  margin-top: 2px;
  padding: 6px 10px;
  border: 1px dashed var(--color-line);
  border-radius: 6px;
  background: var(--color-wash);
  color: var(--color-accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.sender-show-more:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.selected-sender-pill {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 12px;
}

.selected-sender-label {
  opacity: 0.85;
}

.selected-sender-uid {
  font-family: var(--font-family-mono);
  font-size: 11px;
  opacity: 0.85;
}

.sender-error {
  color: var(--color-warn);
  font-size: 12px;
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

  .form-grid {
    grid-template-columns: 1fr;
  }

  .format-field,
  .keyword-field,
  .sender-field,
  .preset-row {
    grid-column: auto;
  }

  .format-cards {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 420px) {
  .panel-heading-actions {
    align-items: stretch;
    flex-direction: column;
  }

  .panel-status,
  .reset-btn {
    justify-content: center;
    width: 100%;
  }

  .sender-search-row {
    flex-direction: column;
    align-items: stretch;
  }

  .sender-count-badge {
    align-self: flex-start;
  }
}
</style>
