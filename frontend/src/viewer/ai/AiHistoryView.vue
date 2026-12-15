<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  deleteAiHistory,
  getAiHistoryDetail,
  listAiHistory,
  type AiAnalysisJobKind,
  type AiHistoryDetail,
  type AiHistoryItem,
  type AiHistoryQuery,
} from '../../api/ai';
import { localizedAiErrorCode, localizedError } from '../../utils/api';
import { copyToClipboard } from '../../utils/clipboard';
import { formatNumber, formatTime } from '../../utils/format';
import AiAnswer from '../../components/AiAnswer.vue';
import ThinkingTraceCard from './ThinkingTraceCard.vue';

const props = withDefaults(
  defineProps<{
    accountId: string | null;
    groupId: string | null;
    refreshToken?: number;
  }>(),
  {
    refreshToken: 0,
  },
);

const emit = defineEmits<{
  close: [];
  reask: [payload: { question: string; accountId: string; groupId: string }];
  resummarize: [
    payload: {
      fromDate: string;
      toDate: string;
      isUnread: boolean;
      accountId: string;
      groupId: string;
    },
  ];
}>();

const { t } = useI18n({ useScope: 'global' });

const PAGE_SIZE = 20;
const KNOWN_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'max']);

const hasCurrentGroup = computed<boolean>(() => Boolean(props.accountId && props.groupId));
const scope = ref<'current' | 'all'>(hasCurrentGroup.value ? 'current' : 'all');
const kindFilter = ref<'' | AiAnalysisJobKind>('');
const searchInput = ref<string>('');
const debouncedQuery = ref<string>('');

const items = ref<AiHistoryItem[]>([]);
const total = ref<number>(0);
const listLoading = ref<boolean>(false);
const loadingMore = ref<boolean>(false);
const listError = ref<string>('');

const selectedId = ref<string | null>(null);
const detail = ref<AiHistoryDetail | null>(null);
const detailLoading = ref<boolean>(false);
const detailError = ref<string>('');

const confirmDelete = ref<boolean>(false);
const deleting = ref<boolean>(false);
const deleteError = ref<string>('');

const copied = ref<boolean>(false);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let listRequestId = 0;
let detailRequestId = 0;

const hasMore = computed<boolean>(() => items.value.length < total.value);
const hasActiveFilters = computed<boolean>(
  () => Boolean(kindFilter.value || debouncedQuery.value.trim()),
);

const isDetailActiveJob = computed<boolean>(
  () => detail.value?.status === 'queued' || detail.value?.status === 'running',
);

function buildQuery(offset: number): AiHistoryQuery {
  const query: AiHistoryQuery = {
    limit: PAGE_SIZE,
    offset,
  };
  if (scope.value === 'current' && props.accountId && props.groupId) {
    query.accountId = props.accountId;
    query.groupId = props.groupId;
  }
  if (kindFilter.value) {
    query.kind = kindFilter.value;
  }
  const q = debouncedQuery.value.trim();
  if (q) {
    query.q = q;
  }
  return query;
}

async function fetchList(append = false): Promise<void> {
  const reqId = ++listRequestId;
  const offset = append ? items.value.length : 0;
  if (append) {
    loadingMore.value = true;
  } else {
    listLoading.value = true;
    listError.value = '';
  }
  try {
    const res = await listAiHistory(buildQuery(offset));
    if (reqId !== listRequestId) return;
    if (append) {
      const seen = new Set(items.value.map((row) => row.id));
      const next = res.items.filter((row) => !seen.has(row.id));
      items.value = [...items.value, ...next];
    } else {
      items.value = res.items;
    }
    total.value = res.total;
  } catch (error: unknown) {
    if (reqId !== listRequestId) return;
    listError.value = localizedError(error, 'viewer.ai.historyLoadError');
    if (!append) {
      items.value = [];
      total.value = 0;
    }
  } finally {
    if (reqId === listRequestId) {
      listLoading.value = false;
      loadingMore.value = false;
    }
  }
}

async function openDetail(id: string): Promise<void> {
  const reqId = ++detailRequestId;
  selectedId.value = id;
  detail.value = null;
  detailError.value = '';
  deleteError.value = '';
  confirmDelete.value = false;
  detailLoading.value = true;
  try {
    const res = await getAiHistoryDetail(id);
    if (reqId !== detailRequestId) return;
    detail.value = res;
  } catch (error: unknown) {
    if (reqId !== detailRequestId) return;
    detailError.value = localizedError(error, 'viewer.ai.historyDetailError');
  } finally {
    if (reqId === detailRequestId) {
      detailLoading.value = false;
    }
  }
}

function closeDetail(): void {
  detailRequestId += 1;
  selectedId.value = null;
  detail.value = null;
  detailError.value = '';
  deleteError.value = '';
  confirmDelete.value = false;
  detailLoading.value = false;
}

async function handleDeleteDetail(): Promise<void> {
  const current = detail.value;
  if (!current || deleting.value || isDetailActiveJob.value) return;
  deleting.value = true;
  deleteError.value = '';
  try {
    await deleteAiHistory(current.id);
    items.value = items.value.filter((item) => item.id !== current.id);
    total.value = Math.max(0, total.value - 1);
    closeDetail();
  } catch (error: unknown) {
    deleteError.value = localizedError(error, 'viewer.ai.historyDeleteError');
  } finally {
    deleting.value = false;
  }
}

async function handleCopyDetail(): Promise<void> {
  const text = detail.value?.content?.trim();
  if (!text) return;
  try {
    await copyToClipboard(text);
    copied.value = true;
    if (copiedTimer !== null) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copied.value = false;
      copiedTimer = null;
    }, 1800);
  } catch {
    // ignore clipboard errors when blocked by browser permissions
  }
}

function handleReaskOrResummarize(): void {
  const current = detail.value;
  if (!current) return;
  if (current.kind === 'ask' && current.question?.trim()) {
    emit('reask', {
      question: current.question.trim(),
      accountId: current.accountId,
      groupId: current.groupId,
    });
  } else {
    emit('resummarize', {
      fromDate: current.fromDate,
      toDate: current.toDate,
      isUnread: current.isUnread,
      accountId: current.accountId,
      groupId: current.groupId,
    });
  }
}

function clearSearch(): void {
  searchInput.value = '';
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  debouncedQuery.value = '';
}

function clearAllFilters(): void {
  kindFilter.value = '';
  clearSearch();
}

function kindBadgeLabel(item: Pick<AiHistoryItem, 'kind' | 'isUnread' | 'isScheduled'>): string {
  if (item.kind === 'ask') return t('viewer.ai.historyKindAsk');
  if (item.isUnread) return t('viewer.ai.historyKindUnread');
  if (item.isScheduled) return t('viewer.ai.historyKindScheduled');
  return t('viewer.ai.historyKindSummary');
}

function kindBadgeClass(item: Pick<AiHistoryItem, 'kind' | 'isUnread' | 'isScheduled'>): string {
  if (item.kind === 'ask') return 'kind-ask';
  if (item.isUnread) return 'kind-unread';
  if (item.isScheduled) return 'kind-scheduled';
  return 'kind-summary';
}

function statusBadgeLabel(status: AiHistoryItem['status']): string {
  if (status === 'queued') return t('viewer.ai.historyStatusQueued');
  if (status === 'running') return t('viewer.ai.historyStatusRunning');
  if (status === 'failed') return t('viewer.ai.historyStatusFailed');
  return t('viewer.ai.historyStatusSucceeded');
}

function formatDateRange(fromDate: string, toDate: string): string {
  return fromDate === toDate ? fromDate : `${fromDate} — ${toDate}`;
}

function itemTitle(item: Pick<AiHistoryItem, 'kind' | 'question' | 'fromDate' | 'toDate'>): string {
  if (item.kind === 'ask' && item.question?.trim()) {
    return item.question.trim();
  }
  if (item.fromDate === item.toDate) {
    return t('viewer.ai.historySameDaySummaryTitle', { date: item.fromDate });
  }
  return t('viewer.ai.historySummaryRangeTitle', { from: item.fromDate, to: item.toDate });
}

function formatDurationSeconds(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 100) return null;
  return (ms / 1000).toFixed(1);
}

function formatRelativeTime(epochSeconds: number): string {
  if (!epochSeconds) return formatTime(epochSeconds);
  const tsMs = epochSeconds > 1e11 ? epochSeconds : epochSeconds * 1000;
  const diffSec = Math.floor((Date.now() - tsMs) / 1000);
  if (diffSec < 0 || diffSec > 7 * 86400) {
    return formatTime(epochSeconds > 1e11 ? Math.floor(epochSeconds / 1000) : epochSeconds);
  }
  if (diffSec < 60) return t('viewer.ai.historyJustNow');
  if (diffSec < 3600) return t('viewer.ai.historyMinutesAgo', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('viewer.ai.historyHoursAgo', { n: Math.floor(diffSec / 3600) });
  return t('viewer.ai.historyDaysAgo', { n: Math.floor(diffSec / 86400) });
}

function effortLabel(effort: string | null | undefined): string | null {
  if (!effort || effort === 'off') return null;
  return KNOWN_EFFORTS.has(effort) ? t(`viewer.ai.efforts.${effort}`) : effort;
}

watch(searchInput, (value) => {
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    debouncedQuery.value = value;
  }, 250);
});

watch([scope, kindFilter, debouncedQuery], () => {
  void fetchList(false);
});

watch(
  [() => props.accountId, () => props.groupId],
  () => {
    if (!hasCurrentGroup.value && scope.value === 'current') {
      scope.value = 'all';
      return;
    }
    if (scope.value === 'current') {
      void fetchList(false);
    }
  },
);

watch(
  () => props.refreshToken,
  (next, prev) => {
    if (next !== prev) {
      void fetchList(false);
    }
  },
);

onMounted(() => {
  void fetchList(false);
});

onBeforeUnmount(() => {
  listRequestId += 1;
  detailRequestId += 1;
  if (searchTimer !== null) clearTimeout(searchTimer);
  if (copiedTimer !== null) clearTimeout(copiedTimer);
});

function handleEscape(): boolean {
  if (selectedId.value !== null) {
    closeDetail();
    return true;
  }
  return false;
}

defineExpose({
  handleEscape,
});
</script>

<template>
  <section class="ai-history-view" data-testid="ai-history-view" :aria-label="$t('viewer.ai.historyTitle')">
    <!-- DETAIL VIEW -->
    <template v-if="selectedId !== null">
      <div class="history-detail-bar">
        <button
          type="button"
          class="history-back-btn"
          data-testid="ai-history-back-list"
          @click="closeDetail"
        >
          ← {{ $t('viewer.ai.historyBackToList') }}
        </button>
        <div v-if="detail" class="history-detail-badges">
          <span class="history-kind-pill" :class="kindBadgeClass(detail)">
            {{ kindBadgeLabel(detail) }}
          </span>
          <span
            v-if="detail.status !== 'succeeded'"
            class="history-status-pill"
            :class="`status-${detail.status}`"
          >
            {{ statusBadgeLabel(detail.status) }}
          </span>
        </div>
      </div>

      <div v-if="detailLoading" class="history-state-box">
        {{ $t('viewer.ai.historyLoadingDetail') }}
      </div>
      <div v-else-if="detailError" class="history-state-box history-state-error" role="alert">
        <p>{{ detailError }}</p>
        <button type="button" class="history-btn" @click="openDetail(selectedId)">
          {{ $t('viewer.ai.historyRetry') }}
        </button>
      </div>
      <div v-else-if="detail" class="history-detail-body" data-testid="ai-history-detail">
        <div class="history-detail-meta">
          <span v-if="detail.groupName" class="history-meta-pill history-meta-group">
            {{ detail.groupName }}
          </span>
          <span class="history-meta-pill mono">
            {{ formatDateRange(detail.fromDate, detail.toDate) }}
          </span>
          <span class="history-meta-pill mono">
            {{ formatTime(detail.createdAt) }}
          </span>
          <span v-if="detail.model" class="history-meta-pill mono">
            {{ detail.model }}
          </span>
          <span v-if="effortLabel(detail.reasoningEffort)" class="history-meta-pill history-meta-effort">
            {{ $t('viewer.ai.effortBadge', { level: effortLabel(detail.reasoningEffort) }) }}
          </span>
          <span v-if="formatDurationSeconds(detail.thinkingDurationMs)" class="history-meta-pill history-meta-effort">
            {{
              $t('viewer.ai.historyThinkingWithDuration', {
                seconds: formatDurationSeconds(detail.thinkingDurationMs),
              })
            }}
          </span>
          <span class="history-meta-pill mono">
            {{
              $t('viewer.ai.historyMessagesMeta', {
                used: formatNumber(detail.usedMessageCount),
                total: formatNumber(detail.messageCount),
              })
            }}
          </span>
        </div>

        <div v-if="detail.kind === 'ask' && detail.question" class="history-question-callout">
          <div class="history-callout-label">{{ $t('viewer.ai.historyQuestionLabel') }}</div>
          <div class="history-callout-text">{{ detail.question }}</div>
        </div>

        <div v-if="detail.summaryPrompt" class="history-question-callout">
          <div class="history-callout-label">{{ $t('viewer.ai.historySummaryPromptLabel') }}</div>
          <div class="history-callout-text">{{ detail.summaryPrompt }}</div>
        </div>

        <ThinkingTraceCard
          v-if="detail.reasoningContent"
          :key="`history-thinking-${detail.id}`"
          :content="detail.reasoningContent"
          :effort="detail.reasoningEffort"
          :duration-ms="detail.thinkingDurationMs"
          :partial="detail.status === 'failed'"
        />

        <div v-if="detail.status === 'failed' && (detail.errorCode || detail.error)" class="history-error-callout" role="alert">
          <div class="history-callout-label">{{ $t('viewer.ai.historyErrorLabel') }}</div>
          <p class="history-error-text">
            {{ detail.errorCode ? localizedAiErrorCode(detail.errorCode) : detail.error }}
          </p>
        </div>

        <div class="history-detail-answer">
          <div v-if="detail.content" class="history-answer-card">
            <AiAnswer
              :content="detail.content"
              :account-id="detail.accountId"
              :group-id="detail.groupId"
            />
          </div>
          <p v-else class="history-empty-content">{{ $t('viewer.ai.historyNoContent') }}</p>
        </div>

        <div v-if="deleteError" class="history-inline-error" role="alert">
          {{ deleteError }}
        </div>

        <div class="history-detail-actions">
          <button
            type="button"
            class="history-btn"
            :disabled="!detail.content"
            @click="handleCopyDetail"
          >
            {{ copied ? `✓ ${$t('viewer.ai.copied')}` : $t('viewer.ai.historyCopyContent') }}
          </button>

          <button
            type="button"
            class="history-btn history-btn-primary"
            data-testid="ai-history-reask"
            @click="handleReaskOrResummarize"
          >
            {{
              detail.kind === 'ask'
                ? $t('viewer.ai.historyReask')
                : $t('viewer.ai.historyResummarize')
            }}
          </button>

          <div class="history-delete-group">
            <template v-if="!confirmDelete">
              <button
                type="button"
                class="history-btn history-btn-danger"
                data-testid="ai-history-delete"
                :disabled="isDetailActiveJob || deleting"
                :title="isDetailActiveJob ? $t('viewer.ai.historyDeleteActiveTooltip') : undefined"
                @click="confirmDelete = true"
              >
                {{ $t('viewer.ai.historyDelete') }}
              </button>
            </template>
            <template v-else>
              <button
                type="button"
                class="history-btn history-btn-danger-solid"
                data-testid="ai-history-delete-confirm"
                :disabled="deleting"
                @click="handleDeleteDetail"
              >
                {{ $t('viewer.ai.historyDeleteConfirm') }}
              </button>
              <button
                type="button"
                class="history-btn"
                :disabled="deleting"
                @click="confirmDelete = false"
              >
                {{ $t('viewer.ai.historyDeleteCancel') }}
              </button>
            </template>
          </div>
        </div>
      </div>
    </template>

    <!-- LIST VIEW -->
    <template v-else>
      <div class="history-toolbar">
        <div class="history-toolbar-row">
          <div class="history-segmented" role="group" :aria-label="$t('viewer.ai.historyTitle')">
            <button
              v-if="hasCurrentGroup"
              type="button"
              class="history-seg-btn"
              :class="{ active: scope === 'current' }"
              data-testid="ai-history-scope-current"
              @click="scope = 'current'"
            >
              {{ $t('viewer.ai.historyScopeCurrent') }}
            </button>
            <button
              type="button"
              class="history-seg-btn"
              :class="{ active: scope === 'all' }"
              data-testid="ai-history-scope-all"
              @click="scope = 'all'"
            >
              {{ $t('viewer.ai.historyScopeAll') }}
            </button>
          </div>

          <div class="history-kind-pills" role="group">
            <button
              type="button"
              class="history-pill-btn"
              :class="{ active: kindFilter === '' }"
              data-testid="ai-history-kind-all"
              @click="kindFilter = ''"
            >
              {{ $t('viewer.ai.historyFilterAll') }}
            </button>
            <button
              type="button"
              class="history-pill-btn"
              :class="{ active: kindFilter === 'summary' }"
              data-testid="ai-history-kind-summary"
              @click="kindFilter = 'summary'"
            >
              {{ $t('viewer.ai.historyFilterSummary') }}
            </button>
            <button
              type="button"
              class="history-pill-btn"
              :class="{ active: kindFilter === 'ask' }"
              data-testid="ai-history-kind-ask"
              @click="kindFilter = 'ask'"
            >
              {{ $t('viewer.ai.historyFilterAsk') }}
            </button>
          </div>
        </div>

        <div class="history-search-row">
          <div class="history-search-box">
            <input
              v-model="searchInput"
              type="search"
              class="history-search-input"
              data-testid="ai-history-search"
              :placeholder="$t('viewer.ai.historySearchPlaceholder')"
              :aria-label="$t('viewer.ai.historySearchPlaceholder')"
            />
            <button
              v-if="searchInput"
              type="button"
              class="history-search-clear"
              :aria-label="$t('viewer.ai.clearSearch')"
              @click="clearSearch"
            >
              ×
            </button>
          </div>
          <span class="history-total-hint">{{ $t('viewer.ai.historyTotalCount', { count: formatNumber(total) }) }}</span>
        </div>
      </div>

      <div v-if="listLoading && items.length === 0" class="history-state-box">
        {{ $t('viewer.ai.historyLoading') }}
      </div>
      <div v-else-if="listError" class="history-state-box history-state-error" role="alert">
        <p>{{ listError }}</p>
        <button type="button" class="history-btn" @click="fetchList(false)">
          {{ $t('viewer.ai.historyRetry') }}
        </button>
      </div>
      <div v-else-if="items.length === 0" class="history-state-box">
        <p>
          {{ hasActiveFilters ? $t('viewer.ai.historyEmptyFiltered') : $t('viewer.ai.historyEmpty') }}
        </p>
        <button v-if="hasActiveFilters" type="button" class="history-btn" @click="clearAllFilters">
          {{ $t('viewer.ai.clearSearch') }}
        </button>
      </div>
      <div v-else class="history-list" data-testid="ai-history-list">
        <button
          v-for="item in items"
          :key="item.id"
          type="button"
          class="history-card"
          :data-testid="`ai-history-item-${item.id}`"
          @click="openDetail(item.id)"
        >
          <div class="history-card-top">
            <span class="history-kind-pill" :class="kindBadgeClass(item)">
              {{ kindBadgeLabel(item) }}
            </span>
            <span
              v-if="item.status !== 'succeeded'"
              class="history-status-pill"
              :class="`status-${item.status}`"
            >
              {{ statusBadgeLabel(item.status) }}
            </span>
            <span
              v-if="item.groupName && (scope === 'all' || item.groupId !== groupId)"
              class="history-group-pill"
            >
              {{ item.groupName }}
            </span>
            <span class="history-time" :title="formatTime(item.createdAt)">
              {{ formatRelativeTime(item.createdAt) }}
            </span>
          </div>

          <div class="history-card-title">{{ itemTitle(item) }}</div>

          <div class="history-card-meta">
            <span class="history-meta-pill mono">
              {{ formatDateRange(item.fromDate, item.toDate) }}
            </span>
            <span v-if="item.model" class="history-meta-pill mono">
              {{ item.model }}
            </span>
            <span v-if="item.hasReasoning" class="history-meta-pill history-meta-effort">
              {{
                formatDurationSeconds(item.thinkingDurationMs)
                  ? $t('viewer.ai.historyThinkingWithDuration', {
                      seconds: formatDurationSeconds(item.thinkingDurationMs),
                    })
                  : $t('viewer.ai.historyThinkingBadge')
              }}
            </span>
          </div>

          <p v-if="item.contentPreview" class="history-card-preview">
            {{ item.contentPreview }}
          </p>
        </button>

        <div v-if="hasMore" class="history-load-more">
          <button
            type="button"
            class="history-btn"
            data-testid="ai-history-load-more"
            :disabled="loadingMore"
            @click="fetchList(true)"
          >
            {{ loadingMore ? $t('common.loading') : $t('viewer.ai.historyLoadMore') }}
          </button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.ai-history-view {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 14px 16px;
  min-width: 0;
  max-width: 100%;
}

.history-toolbar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--color-line);
}

.history-toolbar-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.history-segmented {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface-subtle);
  gap: 2px;
}

.history-seg-btn {
  border: 0;
  border-radius: 5px;
  padding: 3px 9px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.history-seg-btn.active {
  background: var(--color-panel);
  color: var(--color-ink);
  font-weight: 600;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--color-ink) 10%, transparent);
}

.history-kind-pills {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}

.history-pill-btn {
  border: 1px solid var(--color-line);
  border-radius: 999px;
  padding: 2px 9px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background 140ms ease,
    color 140ms ease;
}

.history-pill-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-ink);
}

.history-pill-btn.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}

.history-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.history-search-box {
  position: relative;
  flex: 1;
  min-width: 0;
}

.history-search-input {
  width: 100%;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 5px 26px 5px 10px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
  outline: none;
}

.history-search-input:focus {
  border-color: var(--color-accent);
}

.history-search-clear {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  border: 0;
  background: transparent;
  color: var(--color-muted);
  font-size: 14px;
  line-height: 1;
  padding: 2px 5px;
  cursor: pointer;
}

.history-search-clear:hover {
  color: var(--color-ink);
}

.history-total-hint {
  flex-shrink: 0;
  color: var(--color-muted);
  font-size: 10.5px;
  font-family: var(--font-family-mono);
}

.history-state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 28px 14px;
  text-align: center;
  color: var(--color-muted);
  font-size: 12px;
}

.history-state-box p {
  margin: 0;
}

.history-state-error {
  color: var(--color-danger);
}

.history-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.history-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  text-align: left;
  border: 1px solid var(--color-line);
  border-radius: 9px;
  padding: 9px 11px;
  background: var(--color-surface);
  color: var(--color-ink);
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background 140ms ease;
}

.history-card:hover {
  border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-line));
  background: color-mix(in srgb, var(--color-accent) 4%, var(--color-surface));
}

.history-card-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.history-kind-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
}

.kind-summary {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.kind-unread {
  background: color-mix(in srgb, var(--color-warn) 16%, transparent);
  color: var(--color-warn);
}

.kind-scheduled {
  background: color-mix(in srgb, var(--color-ok) 15%, transparent);
  color: var(--color-ok);
}

.kind-ask {
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
}

.history-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
}

.status-failed {
  background: color-mix(in srgb, var(--color-danger) 15%, transparent);
  color: var(--color-danger);
}

.status-running,
.status-queued {
  background: color-mix(in srgb, var(--color-accent) 16%, transparent);
  color: var(--color-accent);
}

.history-group-pill {
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--color-line);
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  font-size: 10px;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-time {
  margin-left: auto;
  color: var(--color-muted);
  font-size: 10px;
  font-family: var(--font-family-mono);
  white-space: nowrap;
}

.history-card-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--color-ink);
  line-height: 1.45;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-word;
}

.history-card-meta,
.history-detail-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.history-meta-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  font-size: 10px;
}

.history-meta-pill.mono {
  font-family: var(--font-family-mono);
}

.history-meta-group {
  color: var(--color-ink);
  font-weight: 500;
}

.history-meta-effort {
  border-color: color-mix(in srgb, var(--color-semantic) 30%, transparent);
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
  font-weight: 600;
}

.history-card-preview {
  margin: 0;
  color: var(--color-muted);
  font-size: 11.5px;
  line-height: 1.5;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-word;
}

.history-load-more {
  display: flex;
  justify-content: center;
  padding-top: 4px;
}

/* Detail view */
.history-detail-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--color-line);
}

.history-back-btn {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  padding: 4px 9px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}

.history-back-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.history-detail-badges {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.history-detail-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.history-question-callout {
  border: 1px solid var(--color-line);
  border-left: 3px solid var(--color-accent);
  border-radius: 7px;
  padding: 8px 10px;
  background: var(--color-surface);
}

.history-callout-label {
  color: var(--color-muted);
  font-size: 10px;
  font-weight: 600;
  margin-bottom: 3px;
}

.history-callout-text {
  color: var(--color-ink);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.history-error-callout {
  border: 1px solid color-mix(in srgb, var(--color-danger) 35%, var(--color-line));
  border-radius: 7px;
  padding: 8px 10px;
  background: color-mix(in srgb, var(--color-danger) 7%, var(--color-surface));
}

.history-error-text {
  margin: 0;
  color: var(--color-danger);
  font-size: 11.5px;
  line-height: 1.5;
}

.history-detail-answer {
  min-width: 0;
}

.history-answer-card {
  border: 1px solid var(--color-line);
  border-radius: 9px;
  padding: 11px 12px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12.5px;
  line-height: 1.7;
  word-break: break-word;
}

.history-empty-content {
  margin: 0;
  color: var(--color-muted);
  font-size: 11.5px;
  font-style: italic;
}

.history-inline-error {
  color: var(--color-danger);
  font-size: 11.5px;
}

.history-detail-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--color-line);
}

.history-delete-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: auto;
}

.history-btn {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  padding: 4px 10px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background 140ms ease,
    color 140ms ease;
}

.history-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.history-btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.history-btn-primary {
  border-color: color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}

.history-btn-primary:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 18%, transparent);
}

.history-btn-danger {
  color: var(--color-danger);
}

.history-btn-danger:hover:not(:disabled) {
  border-color: var(--color-danger);
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  color: var(--color-danger);
}

.history-btn-danger-solid {
  border-color: var(--color-danger);
  background: var(--color-danger);
  color: #fff;
  font-weight: 600;
}

.history-btn-danger-solid:hover:not(:disabled) {
  opacity: 0.9;
  color: #fff;
}
</style>
