<script setup lang="ts">
import CalendarDate from '../components/CalendarDate.vue';
import { computed, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group } from '../types';
import AccountGroupFilter from './AccountGroupFilter.vue';
import ExportJobsList from './ExportJobsList.vue';
import { createMessageExportJob, createUserExportJob, statsUsers } from '../api/admin';
import { localizedError } from '../utils/api';
import { formatNumber } from '../utils/format';
import { useExportSubmission } from '../composables/useExportSubmission';

const props = defineProps<{
  accounts: Account[];
  groupsByAccount: Map<string, Group[]>;
}>();
const { locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

type DatePreset = 'all' | '7d' | '30d' | 'month';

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
  if (from === localIsoDateOffset(-6)) return '7d';
  if (from === localIsoDateOffset(-29)) return '30d';
  if (from === monthStartIsoDate()) return 'month';
  return null;
}

function applyPresetRange(preset: DatePreset): { from: string; to: string } {
  if (preset === 'all') return { from: '', to: '' };
  const today: string = localIsoDateOffset(0);
  if (preset === '7d') return { from: localIsoDateOffset(-6), to: today };
  if (preset === '30d') return { from: localIsoDateOffset(-29), to: today };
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

const accountId = ref<string>('');
const groupId = ref<string>('');
const keyword = ref<string>('');
const fromDate = ref<string>('');
const toDate = ref<string>('');
const format = ref<'csv' | 'xlsx' | 'json'>('xlsx');
const exportRefreshKey = ref<number>(0);
const onQueued = (): void => {
  exportRefreshKey.value++;
};
const {
  submitting,
  feedback,
  feedbackIsError,
  clearFeedback,
  submit,
}: ReturnType<typeof useExportSubmission> = useExportSubmission(onQueued);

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

const formatHintKey = computed<
  'admin.ui.exportFormatHintXlsx' | 'admin.ui.exportFormatHintCsv' | 'admin.ui.exportFormatHintJson'
>(() => {
  if (format.value === 'csv') return 'admin.ui.exportFormatHintCsv';
  if (format.value === 'json') return 'admin.ui.exportFormatHintJson';
  return 'admin.ui.exportFormatHintXlsx';
});

const messageScopeLabel = computed<string>(() => {
  if (!accountId.value || !groupId.value) return '';
  return `${resolveAccountLabel(props.accounts, accountId.value)} · ${resolveGroupLabel(props.groupsByAccount, accountId.value, groupId.value)}`;
});

const dateRangeInvalid = computed<boolean>(() =>
  Boolean(fromDate.value && toDate.value && toDate.value < fromDate.value),
);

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

const userAccountId = ref<string>('');
const userGroupId = ref<string>('');
const senderUid = ref<string>('');
const senderQuery = ref<string>('');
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
}: ReturnType<typeof useExportSubmission> = useExportSubmission(onQueued);

let senderLoadGeneration: number = 0;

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
  manualUid.value = '';
  userFromDate.value = '';
  userToDate.value = '';
}

const effectiveSenderUid = computed<string>(() => {
  if (manualUidMode.value) return manualUid.value.trim();
  return senderUid.value;
});

const filteredSenders = computed<SenderOption[]>(() => {
  const query: string = senderQuery.value.trim().toLowerCase();
  if (!query) return senderOptions.value;
  return senderOptions.value.filter(
    (option) =>
      option.uid.toLowerCase().includes(query) || (option.screenName ?? '').toLowerCase().includes(query),
  );
});

const selectedSenderOption = computed<SenderOption | null>(() => {
  if (!senderUid.value) return null;
  return senderOptions.value.find((option) => option.uid === senderUid.value) ?? null;
});

watch([userAccountId, userGroupId], () => {
  senderUid.value = '';
  senderQuery.value = '';
  senderOptions.value = [];
  sendersError.value = '';
  clearUserFeedback();
  void loadSenders();
});

watch([senderUid, manualUid, manualUidMode, userFromDate, userToDate], clearUserFeedback);

async function loadSenders(): Promise<void> {
  const targetAccountId: string = userAccountId.value;
  const targetGroupId: string = userGroupId.value;
  const generation: number = ++senderLoadGeneration;
  if (!targetAccountId || !targetGroupId) {
    senderOptions.value = [];
    sendersLoading.value = false;
    return;
  }
  sendersLoading.value = true;
  sendersError.value = '';
  try {
    const params: URLSearchParams = new URLSearchParams({ accountId: targetAccountId });
    if (targetGroupId) params.set('groupId', targetGroupId);
    const users = await statsUsers<SenderOption>(params);
    if (generation !== senderLoadGeneration) return;
    senderOptions.value = users.filter((user) => user.uid);
  } catch (error: unknown) {
    if (generation !== senderLoadGeneration) return;
    senderOptions.value = [];
    sendersError.value = localizedError(error, 'admin.ui.userStatsLoadFailed');
  } finally {
    if (generation === senderLoadGeneration) sendersLoading.value = false;
  }
}

function senderLabel(option: SenderOption): string {
  const name: string = option.screenName ?? '';
  const count: string = formatNumber(option.msgCount);
  return name ? `${name} (${option.uid}) · ${count}` : `${option.uid} · ${count}`;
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
</script>

<template>
  <div class="export-panels">
    <div class="export-forms-column">
      <form class="export-panel admin-form admin-form-card" @submit.prevent="onSubmit">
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
                type="button"
                class="preset-pill"
                :class="{ active: activeDatePreset === 'all' }"
                @click="setMessageDatePreset('all')"
              >
                {{ $t('admin.ui.exportDateAll') }}
              </button>
              <button
                type="button"
                class="preset-pill"
                :class="{ active: activeDatePreset === '7d' }"
                @click="setMessageDatePreset('7d')"
              >
                {{ $t('admin.ui.exportDate7d') }}
              </button>
              <button
                type="button"
                class="preset-pill"
                :class="{ active: activeDatePreset === '30d' }"
                @click="setMessageDatePreset('30d')"
              >
                {{ $t('admin.ui.exportDate30d') }}
              </button>
              <button
                type="button"
                class="preset-pill"
                :class="{ active: activeDatePreset === 'month' }"
                @click="setMessageDatePreset('month')"
              >
                {{ $t('admin.ui.exportDateMonth') }}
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
            <div class="format-switch admin-segmented">
              <button
                type="button"
                :class="{ active: format === 'xlsx' }"
                :aria-pressed="format === 'xlsx'"
                @click="format = 'xlsx'"
              >
                Excel (.xlsx)
              </button>
              <button
                type="button"
                :class="{ active: format === 'csv' }"
                :aria-pressed="format === 'csv'"
                @click="format = 'csv'"
              >
                CSV (.csv)
              </button>
              <button
                type="button"
                :class="{ active: format === 'json' }"
                :aria-pressed="format === 'json'"
                @click="format = 'json'"
              >
                JSON (.json)
              </button>
            </div>
            <span class="admin-field-hint">{{ $t(formatHintKey) }}</span>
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

      <form class="export-panel admin-form admin-form-card" @submit.prevent="onUserSubmit">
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
            <select
              v-model="senderUid"
              class="form-select admin-control sender-select"
              :aria-label="$t('admin.ui.userExportSender')"
              :disabled="!userAccountId || !userGroupId || sendersLoading"
              required
              size="6"
            >
              <option v-if="!userAccountId || !userGroupId" value="" disabled>
                {{ $t('admin.ui.userExportSelectScopeFirst') }}
              </option>
              <option v-else-if="sendersLoading" value="" disabled>{{ $t('common.loading') }}</option>
              <option v-else-if="senderQuery.trim() && !filteredSenders.length" value="" disabled>
                {{ $t('admin.ui.userExportNoSenderMatch') }}
              </option>
              <option v-else-if="!filteredSenders.length" value="" disabled>
                {{ $t('admin.ui.userExportNoSenders') }}
              </option>
              <option v-for="option in filteredSenders" :key="option.uid" :value="option.uid">
                {{ senderLabel(option) }}
              </option>
            </select>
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
                type="button"
                class="preset-pill"
                :class="{ active: activeUserDatePreset === 'all' }"
                @click="setUserDatePreset('all')"
              >
                {{ $t('admin.ui.exportDateAll') }}
              </button>
              <button
                type="button"
                class="preset-pill"
                :class="{ active: activeUserDatePreset === '7d' }"
                @click="setUserDatePreset('7d')"
              >
                {{ $t('admin.ui.exportDate7d') }}
              </button>
              <button
                type="button"
                class="preset-pill"
                :class="{ active: activeUserDatePreset === '30d' }"
                @click="setUserDatePreset('30d')"
              >
                {{ $t('admin.ui.exportDate30d') }}
              </button>
              <button
                type="button"
                class="preset-pill"
                :class="{ active: activeUserDatePreset === 'month' }"
                @click="setUserDatePreset('month')"
              >
                {{ $t('admin.ui.exportDateMonth') }}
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
      <ExportJobsList :refresh-key="exportRefreshKey" :groups-by-account="groupsByAccount" />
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
  to {
    transform: rotate(360deg);
  }
}

.format-switch {
  width: fit-content;
  max-width: 100%;
}

.format-switch button {
  min-width: 128px;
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

.sender-select {
  height: auto;
  padding: 4px;
}

.sender-select option {
  padding: 5px 8px;
  border-radius: 5px;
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

  .format-switch {
    width: 100%;
  }

  .format-switch button {
    min-width: 0;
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
