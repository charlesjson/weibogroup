<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import CalendarDate from '../components/CalendarDate.vue';
import AiAnswer from '../components/AiAnswer.vue';
import { copyToClipboard } from '../utils/clipboard';
import AiHistoryView from './ai/AiHistoryView.vue';
import ModelSelectorPopover from './ai/ModelSelectorPopover.vue';
import ReasoningEffortControl from './ai/ReasoningEffortControl.vue';
import ParamsPopover from './ai/ParamsPopover.vue';
import ThinkingTraceCard from './ai/ThinkingTraceCard.vue';
import { useAiAnalysisSession } from './ai/useAiAnalysisSession';

interface AiPanelProps {
  accountId: string | null;
  groupId: string | null;
  open?: boolean;
}

const emit = defineEmits<{ 'mark-summary-read': [id: string] }>();
const props = withDefaults(defineProps<AiPanelProps>(), { open: true });

const openPopover = ref<'model' | 'params' | null>(null);
const composerToolbarRef = ref<HTMLElement | null>(null);
const viewMode: Ref<'chat' | 'history'> = ref('chat');
const historyViewRef = ref<InstanceType<typeof AiHistoryView> | null>(null);
const questionTextareaRef = ref<HTMLTextAreaElement | null>(null);

const {
  rangeModes,
  rangeMode,
  anchorDate,
  selectedRange,
  changeAnchor,
  contextData,
  contextError,
  summary,
  summaryThrough,
  questions,
  questionText,
  analysisJob,
  summaryLoading,
  questionLoading,
  contextLoading,
  analysisError,
  analysisPollError,
  analysisReused,
  historyRevision,
  selectedModel,
  reasoningEffort,
  temperature,
  maxTokens,
  elapsedMs,
  availableModels,
  hasGroup,
  aiEnabled,
  activeModelDisplay,
  reasoningActive,
  temperatureLocked,
  canUseAi,
  canSummarize,
  canAsk,
  analysisActive,
  anyLoading,
  busy,
  elapsedSecondsLabel,
  activeJobEffort,
  activeJobIsThinking,
  activeIsThinkingNow,
  activeStageI18nKey,
  activeJobModelLabel,
  onSelectModel,
  onUpdateEffort,
  onUpdateTemperature,
  onUpdateMaxTokens,
  onResetParams,
  formatModelBadge,
  formatElapsedSeconds,
  reloadContext,
  generateSummary,
  askQuestion,
  retryAnalysis,
  retryAnalysisPoll,
  rerunSummaryWithCurrent,
  rerunQuestionWithCurrent,
} = useAiAnalysisSession({
  accountId: () => props.accountId,
  groupId: () => props.groupId,
  open: () => props.open,
  onBeforeSubmit: () => {
    openPopover.value = null;
  },
});

function onDocumentPointerDown(event: MouseEvent): void {
  if (!openPopover.value) return;
  const target = event.target as Node | null;
  if (target && composerToolbarRef.value?.contains(target)) return;
  openPopover.value = null;
}

function onWindowKeydownCapture(event: KeyboardEvent): void {
  if (!props.open || event.key !== 'Escape') return;
  if (openPopover.value !== null) {
    openPopover.value = null;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (viewMode.value === 'history') {
    const handledByHistory = historyViewRef.value?.handleEscape() ?? false;
    if (!handledByHistory) {
      viewMode.value = 'chat';
    }
    event.preventDefault();
    event.stopPropagation();
  }
}

function toggleHistoryView(): void {
  openPopover.value = null;
  viewMode.value = viewMode.value === 'history' ? 'chat' : 'history';
}

function onHistoryReask(payload: { question: string; accountId: string; groupId: string }): void {
  viewMode.value = 'chat';
  questionText.value = payload.question;
  void nextTick(() => {
    questionTextareaRef.value?.focus();
  });
}

function onHistoryResummarize(payload: {
  fromDate: string;
  toDate: string;
  isUnread: boolean;
  accountId: string;
  groupId: string;
}): void {
  viewMode.value = 'chat';
  if (
    props.accountId &&
    props.groupId &&
    !anyLoading.value &&
    (payload.isUnread ? canUseAi.value : canSummarize.value)
  ) {
    void generateSummary(payload.isUnread);
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentPointerDown);
  window.addEventListener('keydown', onWindowKeydownCapture, true);
});

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) openPopover.value = null;
  },
);

const copiedKey = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

async function copyAiContent(key: string, text: string): Promise<void> {
  try {
    await copyToClipboard(text);
    copiedKey.value = key;
    if (copiedTimer !== null) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copiedKey.value = null;
      copiedTimer = null;
    }, 1800);
  } catch {
    // ignore clipboard errors when blocked by browser permissions
  }
}

defineExpose({
  summarizeUnread: () => {
    viewMode.value = 'chat';
    return generateSummary(true);
  },
  busy,
});

onBeforeUnmount(() => {
  if (copiedTimer !== null) clearTimeout(copiedTimer);
  document.removeEventListener('mousedown', onDocumentPointerDown);
  window.removeEventListener('keydown', onWindowKeydownCapture, true);
});
</script>

<template>
  <aside class="ai-panel" :aria-busy="anyLoading">
    <header class="ai-panel-header">
      <div class="ai-panel-title">
        <span class="ai-badge">AI</span><span>{{ $t('viewer.aiTitle') }}</span>
      </div>
      <div class="ai-settings">
        <span
          v-if="activeModelDisplay"
          class="ai-model"
          :title="contextData?.baseUrl || activeModelDisplay"
          >{{ activeModelDisplay }}</span
        >
      </div>
      <button
        type="button"
        class="ai-history-toggle"
        :class="{ active: viewMode === 'history' }"
        data-testid="ai-history-toggle"
        :aria-pressed="viewMode === 'history'"
        @click="toggleHistoryView"
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
          <path
            d="M2.75 8a5.25 5.25 0 1 0 1.4-3.57M2.75 3.25v2.2h2.2"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M8 5.25V8l2 1.25"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span>{{ $t('viewer.ai.historyButton') }}</span>
      </button>
      <slot name="header-actions" />
    </header>

    <div class="ai-panel-body">
      <AiHistoryView
        v-if="viewMode === 'history'"
        ref="historyViewRef"
        :account-id="accountId"
        :group-id="groupId"
        :refresh-token="historyRevision"
        @close="viewMode = 'chat'"
        @reask="onHistoryReask"
        @resummarize="onHistoryResummarize"
      />
      <template v-else>
      <div class="ai-range-tabs" role="tablist" :aria-label="$t('viewer.aiRange')">
        <button
          v-for="mode in rangeModes"
          :key="mode"
          class="ai-range-tab"
          :class="{ active: rangeMode === mode }"
          type="button"
          :disabled="!hasGroup || anyLoading"
          @click="rangeMode = mode"
        >
          {{ $t(`viewer.aiPeriods.${mode}`) }}
        </button>
      </div>

      <div class="ai-date-nav">
        <button
          type="button"
          class="ai-nav-button"
          :disabled="!hasGroup || anyLoading"
          @click="changeAnchor(-1)"
        >
          ‹
        </button>
        <CalendarDate
          v-model="anchorDate"
          :allow-clear="false"
          :disabled="!hasGroup || anyLoading"
          :label="$t('viewer.aiAnchorDate')"
        />
        <button
          type="button"
          class="ai-nav-button"
          :disabled="!hasGroup || anyLoading"
          @click="changeAnchor(1)"
        >
          ›
        </button>
      </div>
      <div class="ai-range-label">{{ selectedRange.from }} — {{ selectedRange.to }}</div>

      <section class="ai-stats">
        <div class="ai-stat-primary">
          <span>{{ $t('viewer.aiRawMessages') }}</span>
          <strong>{{ contextLoading ? '…' : (contextData?.messageCount ?? '—') }}</strong>
        </div>
        <div class="ai-stat-grid">
          <div>
            <span>{{ $t('viewer.aiSentToModel') }}</span
            ><strong>{{ contextData?.sampledMessageCount ?? '—' }}</strong>
          </div>
          <div>
            <span>{{ $t('viewer.aiModelStatus') }}</span
            ><strong>{{ aiEnabled ? $t('viewer.aiReady') : $t('viewer.aiDisabled') }}</strong>
          </div>
        </div>
        <p v-if="contextData?.truncated" class="ai-warning">{{ $t('viewer.aiContextTruncated') }}</p>
        <p v-if="contextData && contextData.openGapCount > 0" class="ai-warning">
          {{ $t('viewer.aiArchiveGapWarning', { count: contextData.openGapCount }) }}
        </p>
      </section>

      <p v-if="!hasGroup" class="ai-empty">{{ $t('viewer.aiSelectGroup') }}</p>
      <div v-else-if="contextError" class="ai-error-block" role="alert">
        <p class="ai-error">{{ contextError }}</p>
        <button type="button" class="ai-inline-button" @click="reloadContext">
          {{ $t('viewer.aiRetryContext') }}
        </button>
      </div>
      <div v-if="analysisError" class="ai-error-block" role="alert">
        <p class="ai-error">{{ analysisError }}</p>
        <p class="ai-error-hint">{{ $t('viewer.aiErrorRetryHint') }}</p>
        <button
          v-if="analysisJob?.status === 'failed'"
          type="button"
          class="ai-inline-button"
          @click="retryAnalysis"
        >
          {{ $t('viewer.aiRetryAnalysis') }}
        </button>
        <ThinkingTraceCard
          v-if="analysisJob?.status === 'failed' && analysisJob.reasoningContent?.trim()"
          :key="`failed-${analysisJob.id}`"
          :content="analysisJob.reasoningContent"
          :effort="analysisJob.reasoningEffort"
          :duration-ms="analysisJob.thinkingDurationMs ?? null"
          :partial="true"
        />
      </div>
      <div v-if="analysisPollError" class="ai-error-block" role="alert">
        <p class="ai-error">{{ analysisPollError }}</p>
        <button type="button" class="ai-inline-button" @click="retryAnalysisPoll">
          {{ $t('viewer.aiRetryStatus') }}
        </button>
      </div>
      <p
        v-if="
          !contextError &&
          !analysisError &&
          !analysisPollError &&
          !contextLoading &&
          contextData &&
          contextData.messageCount === 0
        "
        class="ai-empty"
      >
        {{ $t('viewer.aiNoMessages') }}
      </p>
      <div
        v-if="!contextError && !analysisError && !analysisPollError && !contextLoading && !aiEnabled"
        class="ai-empty ai-empty-action"
      >
        <p>{{ contextData?.enabled ? $t('viewer.aiProviderNotConfigured') : $t('viewer.aiDisabledHelp') }}</p>
        <a href="/admin/llm-settings" class="ai-inline-link">
          {{ $t('viewer.ai.configureModelsLink') }} →
        </a>
      </div>

      <!-- Live Thinking / Analysis Progress -->
      <div
        v-if="analysisJob && analysisActive"
        class="ai-live-stream-stack"
        aria-live="polite"
      >
        <div
          class="ai-progress-card"
          :class="{ 'is-thinking': activeJobIsThinking }"
        >
          <div class="ai-progress-head">
            <span class="ai-pulse-dot" aria-hidden="true" />
            <strong class="ai-progress-title">
              {{
                activeJobIsThinking
                  ? $t('viewer.ai.thinkingElapsed', { seconds: elapsedSecondsLabel })
                  : $t('viewer.ai.analyzingElapsed', { seconds: elapsedSecondsLabel })
              }}
            </strong>
            <span v-if="activeJobModelLabel" class="ai-meta-pill">{{ activeJobModelLabel }}</span>
            <span v-if="activeJobIsThinking && activeJobEffort" class="ai-meta-pill ai-meta-effort">
              {{ $t('viewer.ai.effortBadge', { level: $t(`viewer.ai.efforts.${activeJobEffort}`) }) }}
            </span>
          </div>
          <p class="ai-progress-detail">
            <span v-if="analysisJob.status === 'queued'">{{ $t('viewer.aiAnalysisQueued') }}</span>
            <span v-else-if="activeStageI18nKey">{{ $t(activeStageI18nKey) }}</span>
            <span v-else>{{
              $t('viewer.aiAnalysisProgress', {
                completed: analysisJob.processedChunks,
                total: analysisJob.totalChunks || '…',
              })
            }}</span>
            <span
              v-if="analysisJob.status !== 'queued' && activeStageI18nKey && analysisJob.totalChunks > 1"
            >
              · {{ analysisJob.processedChunks }} / {{ analysisJob.totalChunks }}
            </span>
            <span v-if="analysisReused"> · {{ $t('viewer.aiAnalysisReused') }}</span>
          </p>
        </div>

        <ThinkingTraceCard
          v-if="analysisJob.reasoningContent || activeJobIsThinking"
          :key="`live-${analysisJob.id}`"
          :content="analysisJob.reasoningContent ?? ''"
          :effort="activeJobEffort"
          :is-streaming="true"
          :is-thinking="activeIsThinkingNow"
          :duration-ms="analysisJob.thinkingDurationMs ?? (activeIsThinkingNow ? elapsedMs : null)"
        />

        <article
          v-if="analysisJob.content"
          class="ai-result ai-streaming-answer"
          data-testid="ai-streaming-answer"
        >
          <div class="ai-result-heading">
            <span class="ai-result-title">{{ $t('viewer.ai.streamingAnswerLabel') }}</span>
          </div>
          <div class="ai-answer">
            <AiAnswer :content="analysisJob.content" :account-id="accountId!" :group-id="groupId!" />
          </div>
        </article>
      </div>

      <p v-if="analysisJob?.status === 'succeeded'" class="ai-success" role="status">
        <span>{{ $t('viewer.aiAnalysisComplete') }}</span>
        <span v-if="analysisReused" class="ai-reused-note"> · {{ $t('viewer.aiAnalysisReused') }}</span>
      </p>

      <section v-if="summary || questions.length > 0" class="ai-results">
        <article v-if="summary" class="ai-result ai-summary-result ai-daily-report">
          <div class="ai-result-heading">
            <span class="ai-result-title">
              {{ $t(summaryThrough ? 'viewer.unreadSummary' : 'viewer.aiSummary') }}
            </span>
            <div class="ai-result-actions">
              <button
                type="button"
                class="ai-result-btn"
                :title="$t('viewer.ai.copyAnswer')"
                @click="copyAiContent('summary', summary.content)"
              >
                {{ copiedKey === 'summary' ? `✓ ${$t('viewer.ai.copied')}` : $t('viewer.ai.copyAnswer') }}
              </button>
              <button
                type="button"
                class="ai-result-btn"
                :disabled="!canSummarize || anyLoading"
                :title="$t('viewer.ai.retryWithCurrentTitle')"
                @click="rerunSummaryWithCurrent"
              >
                {{ $t('viewer.ai.retryWithCurrent') }}
              </button>
            </div>
          </div>

          <div class="ai-result-strip">
            <span v-if="summary.model" class="ai-meta-pill">
              {{ formatModelBadge(summary.model, summary.profileId, summary.provider, summary.modelName) }}
            </span>
            <span
              v-if="summary.reasoningEffort && summary.reasoningEffort !== 'off'"
              class="ai-meta-pill ai-meta-effort"
            >
              {{ $t('viewer.ai.effortBadge', { level: $t(`viewer.ai.efforts.${summary.reasoningEffort}`) }) }}
            </span>
            <span v-if="formatElapsedSeconds(summary.elapsedMs)" class="ai-meta-pill">
              {{ $t('viewer.ai.elapsedSeconds', { seconds: formatElapsedSeconds(summary.elapsedMs) }) }}
            </span>
            <small class="ai-coverage-note">
              {{ $t('viewer.aiCoverage') }} {{ summary.sampledMessageCount }} / {{ summary.messageCount }}
            </small>
          </div>

          <p v-if="summary.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>
          <button
            v-if="summaryThrough"
            type="button"
            class="ai-inline-button ai-mark-read-btn"
            @click="emit('mark-summary-read', summaryThrough)"
          >
            {{ $t('viewer.markSummaryRead') }}
          </button>

          <ThinkingTraceCard
            v-if="summary.reasoningContent"
            :content="summary.reasoningContent"
            :effort="summary.reasoningEffort"
            :duration-ms="summary.thinkingDurationMs ?? null"
          />

          <div class="ai-answer">
            <AiAnswer :content="summary.content" :account-id="accountId!" :group-id="groupId!" />
          </div>
        </article>

        <article v-for="item in questions" :key="item.createdAt" class="ai-result">
          <div class="ai-question-label">{{ $t('viewer.aiQuestionLabel') }}</div>
          <div class="ai-question">{{ item.question }}</div>

          <div class="ai-result-heading">
            <span class="ai-result-title">{{ $t('viewer.aiAnswer') }}</span>
            <div class="ai-result-actions">
              <button
                type="button"
                class="ai-result-btn"
                :title="$t('viewer.ai.copyAnswer')"
                @click="copyAiContent(`q:${item.createdAt}`, item.answer)"
              >
                {{
                  copiedKey === `q:${item.createdAt}`
                    ? `✓ ${$t('viewer.ai.copied')}`
                    : $t('viewer.ai.copyAnswer')
                }}
              </button>
              <button
                type="button"
                class="ai-result-btn"
                :disabled="!canAsk || anyLoading"
                :title="$t('viewer.ai.retryWithCurrentTitle')"
                @click="rerunQuestionWithCurrent(item.question)"
              >
                {{ $t('viewer.ai.retryWithCurrent') }}
              </button>
            </div>
          </div>

          <div class="ai-result-strip">
            <span v-if="item.model" class="ai-meta-pill">
              {{ formatModelBadge(item.model, item.profileId, item.provider, item.modelName) }}
            </span>
            <span
              v-if="item.reasoningEffort && item.reasoningEffort !== 'off'"
              class="ai-meta-pill ai-meta-effort"
            >
              {{ $t('viewer.ai.effortBadge', { level: $t(`viewer.ai.efforts.${item.reasoningEffort}`) }) }}
            </span>
            <span v-if="formatElapsedSeconds(item.elapsedMs)" class="ai-meta-pill">
              {{ $t('viewer.ai.elapsedSeconds', { seconds: formatElapsedSeconds(item.elapsedMs) }) }}
            </span>
            <small class="ai-coverage-note">
              {{ $t('viewer.aiCoverage') }} {{ item.sampledMessageCount }} / {{ item.messageCount }}
            </small>
          </div>

          <p v-if="item.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>

          <ThinkingTraceCard
            v-if="item.reasoningContent"
            :content="item.reasoningContent"
            :effort="item.reasoningEffort"
            :duration-ms="item.thinkingDurationMs ?? null"
          />

          <div class="ai-answer">
            <AiAnswer :content="item.answer" :account-id="accountId!" :group-id="groupId!" />
          </div>
        </article>
      </section>
      </template>
    </div>

    <section v-show="viewMode === 'chat'" class="ai-composer">
      <div class="ai-composer-card">
        <label class="sr-only" for="ai-question">{{ $t('viewer.aiQuestionPlaceholder') }}</label>
        <textarea
          id="ai-question"
          ref="questionTextareaRef"
          v-model="questionText"
          rows="2"
          :placeholder="$t('viewer.aiQuestionHint')"
          :disabled="!canUseAi || anyLoading"
          aria-describedby="ai-question-hint"
          @keydown.ctrl.enter.prevent="askQuestion"
          @keydown.meta.enter.prevent="askQuestion"
        />

        <div ref="composerToolbarRef" class="ai-composer-toolbar">
          <div class="ai-composer-controls">
            <ModelSelectorPopover
              :models="availableModels"
              :selected-model="selectedModel"
              :reasoning-active="reasoningActive"
              :disabled="anyLoading"
              :open="openPopover === 'model'"
              @update:open="openPopover = $event ? 'model' : null"
              @select="onSelectModel"
            />
            <ReasoningEffortControl
              :model="selectedModel"
              :model-value="reasoningEffort"
              :disabled="!canUseAi || anyLoading"
              @update:model-value="onUpdateEffort"
            />
            <ParamsPopover
              :temperature="temperature"
              :max-tokens="maxTokens"
              :temperature-locked="temperatureLocked"
              :disabled="!canUseAi || anyLoading"
              :open="openPopover === 'params'"
              @update:open="openPopover = $event ? 'params' : null"
              @update:temperature="onUpdateTemperature"
              @update:max-tokens="onUpdateMaxTokens"
              @reset="onResetParams"
            />
          </div>

          <div class="ai-composer-actions">
            <button
              class="ai-summary-button"
              type="button"
              :disabled="!canSummarize || anyLoading"
              @click="generateSummary()"
            >
              ✨
              {{
                summaryLoading
                  ? analysisJob?.status === 'queued'
                    ? $t('viewer.aiAnalysisQueued')
                    : analysisJob
                      ? $t('viewer.aiGenerating')
                      : $t('viewer.aiSubmitting')
                  : $t('viewer.aiGenerateSummary')
              }}
            </button>
            <button
              class="ai-ask-button"
              type="button"
              :disabled="!canAsk || anyLoading || !questionText.trim()"
              @click="askQuestion"
            >
              {{
                questionLoading
                  ? analysisJob?.status === 'queued'
                    ? $t('viewer.aiAnalysisQueued')
                    : analysisJob
                      ? $t('viewer.aiAsking')
                      : $t('viewer.aiSubmitting')
                  : $t('viewer.aiAsk')
              }}
            </button>
          </div>
        </div>
      </div>
      <p id="ai-question-hint" class="ai-footnote">{{ $t('viewer.aiFootnote') }}</p>
    </section>
  </aside>
</template>

<style scoped>
.ai-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--color-panel);
  overflow: hidden;
}

.ai-panel-header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-line);
}

.ai-panel-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.ai-panel-title {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 700;
}

.ai-panel-title > span:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-settings {
  display: grid;
  justify-items: end;
  gap: 2px;
  min-width: 0;
  margin-left: auto;
}

.ai-badge {
  display: inline-grid;
  flex-shrink: 0;
  width: 28px;
  height: 24px;
  place-items: center;
  border: 1px solid var(--color-line);
  border-radius: 5px;
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 11px;
}

.ai-model {
  max-width: 180px;
  overflow: hidden;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-history-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 4px 8px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 550;
  white-space: nowrap;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    background 140ms ease,
    color 140ms ease;
}

.ai-history-toggle:hover {
  border-color: var(--color-accent);
  color: var(--color-ink);
}

.ai-history-toggle.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}

.ai-range-tabs {
  display: flex;
  gap: 2px;
  padding: 10px 16px 8px;
}

.ai-range-tab {
  flex: 1;
  border: 0;
  border-radius: 5px;
  padding: 5px 3px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
}

.ai-range-tab.active {
  background: var(--color-ink);
  color: var(--color-panel);
}

.ai-range-tab:disabled {
  cursor: default;
  opacity: 0.45;
}

.ai-date-nav {
  display: grid;
  grid-template-columns: 30px minmax(0, 1fr) 30px;
  align-items: center;
  gap: 6px;
  margin: 0 16px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
}

.ai-nav-button {
  border: 0;
  padding: 5px;
  background: transparent;
  color: var(--color-muted);
  font-size: 22px;
  line-height: 1;
}

.ai-nav-button:hover:not(:disabled) {
  color: var(--color-accent);
}

.ai-nav-button:disabled {
  cursor: default;
  opacity: 0.45;
}

.ai-range-label {
  padding: 6px 16px 10px;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  text-align: center;
}

.ai-stats {
  margin: 0 16px 12px;
  border-top: 1px solid var(--color-line);
  border-bottom: 1px solid var(--color-line);
  padding: 10px 0;
}

.ai-stat-primary,
.ai-stat-grid > div {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.ai-stat-primary span,
.ai-stat-grid span {
  color: var(--color-muted);
  font-size: 10px;
}

.ai-stat-primary strong {
  font-family: var(--font-family-mono);
  font-size: 20px;
  font-weight: 500;
}

.ai-stat-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-top: 7px;
}

.ai-stat-grid strong {
  font-size: 11px;
  font-weight: 600;
}

.ai-warning,
.ai-error,
.ai-empty,
.ai-success {
  margin: 0 16px 12px;
  color: var(--color-muted);
  font-size: 11.5px;
  line-height: 1.6;
}

.ai-empty-action {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}

.ai-inline-link {
  color: var(--color-accent);
  font-weight: 600;
  text-decoration: none;
}

.ai-inline-link:hover {
  text-decoration: underline;
}

.ai-warning {
  color: var(--color-warn);
}

.ai-error {
  color: var(--color-danger);
}

.ai-error-hint {
  color: var(--color-muted);
  font-size: 0.9em;
}

.ai-success {
  color: var(--color-ok, var(--color-accent));
}

.ai-reused-note {
  color: var(--color-muted);
}

.ai-error-block {
  margin: 0 16px 12px;
  min-width: 0;
}

.ai-error-block .ai-error,
.ai-error-block .ai-error-hint {
  margin-left: 0;
  margin-right: 0;
}

.ai-inline-button {
  border: 1px solid var(--color-line);
  border-radius: 5px;
  padding: 5px 8px;
  background: transparent;
  color: var(--color-accent);
  font-size: 11px;
}

.ai-inline-button:hover {
  border-color: var(--color-accent);
}

.ai-mark-read-btn {
  margin-top: 8px;
}

/* Live Thinking / Analysis Progress Card */
.ai-live-stream-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0 16px 12px;
  min-width: 0;
}

.ai-live-stream-stack > .thinking-trace-card {
  margin-top: 0;
}

.ai-progress-card {
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 30%, var(--color-line));
  border-radius: 9px;
  background: color-mix(in srgb, var(--color-accent) 6%, var(--color-surface));
}

.ai-streaming-answer {
  border-color: color-mix(in srgb, var(--color-accent) 34%, var(--color-line));
}

.ai-progress-card.is-thinking {
  border-color: color-mix(in srgb, var(--color-semantic) 35%, var(--color-line));
  background: color-mix(in srgb, var(--color-semantic) 7%, var(--color-surface));
}

.ai-progress-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.ai-pulse-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--color-accent);
  flex-shrink: 0;
  animation: ai-pulse 1.3s ease-in-out infinite;
}

.ai-progress-card.is-thinking .ai-pulse-dot {
  background: var(--color-semantic);
}

@keyframes ai-pulse {
  0%,
  100% {
    opacity: 0.4;
    transform: scale(0.88);
  }
  50% {
    opacity: 1;
    transform: scale(1.15);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ai-pulse-dot {
    animation: none;
  }
}

.ai-progress-title {
  color: var(--color-ink);
  font-size: 12px;
  font-weight: 600;
}

.ai-progress-detail {
  margin: 5px 0 0;
  color: var(--color-muted);
  font-size: 11px;
}

.ai-results {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  padding: 0 16px 14px;
  min-width: 0;
}

.ai-result {
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  padding: 12px 13px;
  background: var(--color-surface);
}

.ai-summary-result {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  background: color-mix(in srgb, var(--color-accent) 5%, var(--color-surface));
}

.ai-result-heading,
.ai-question-label {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 700;
}

.ai-result-title {
  flex-shrink: 0;
}

.ai-result-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.ai-result-btn {
  border: 1px solid var(--color-line);
  border-radius: 5px;
  padding: 2px 7px;
  background: var(--color-panel);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 500;
  transition:
    border-color 140ms ease,
    color 140ms ease,
    background 140ms ease;
}

.ai-result-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.ai-result-btn:disabled {
  cursor: default;
  opacity: 0.45;
}

.ai-result-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 7px;
}

.ai-meta-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 500;
}

.ai-meta-effort {
  border-color: color-mix(in srgb, var(--color-semantic) 30%, transparent);
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
  font-family: var(--font-family-ui);
  font-weight: 600;
}

.ai-coverage-note {
  margin-left: auto;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
}

.ai-result-warning {
  margin: 7px 0 0;
  color: var(--color-warn);
  font-size: 10.5px;
  line-height: 1.5;
}

.ai-question-label {
  justify-content: flex-start;
  color: var(--color-muted);
}

.ai-question {
  margin: 3px 0 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--color-line);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.55;
}

.ai-answer {
  margin-top: 9px;
  word-break: break-word;
  color: var(--color-ink);
  font-size: 12.5px;
  line-height: 1.7;
}

/* DeepSeek Harness–inspired composer card */
.ai-composer {
  position: relative;
  z-index: 20;
  flex-shrink: 0;
  border-top: 1px solid var(--color-line);
  padding: 10px 14px 12px;
  background: var(--color-panel);
}

.ai-composer-card {
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
  transition:
    border-color 150ms ease,
    box-shadow 150ms ease;
}

.ai-composer-card:focus-within {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}

.ai-composer-card textarea {
  display: block;
  width: 100%;
  min-height: 54px;
  max-height: 150px;
  resize: vertical;
  border: 0;
  border-radius: 12px 12px 0 0;
  padding: 10px 12px 6px;
  background: transparent;
  color: var(--color-ink);
  font-size: 12.5px;
  line-height: 1.55;
  outline: none;
}

.ai-composer-card textarea:focus-visible {
  outline: none;
}

.ai-composer-toolbar {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px 8px;
  border-top: 1px solid color-mix(in srgb, var(--color-line) 75%, transparent);
}

.ai-composer-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
}

.ai-composer-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  flex-shrink: 0;
}

.ai-summary-button,
.ai-ask-button {
  height: 28px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  padding: 0 10px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}

.ai-summary-button {
  border-color: color-mix(in srgb, var(--color-accent) 32%, var(--color-line));
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.ai-summary-button:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 16%, transparent);
}

.ai-ask-button {
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.ai-ask-button:hover:not(:disabled) {
  background: var(--color-accent-h);
  border-color: var(--color-accent-h);
}

.ai-summary-button:disabled,
.ai-ask-button:disabled {
  cursor: default;
  opacity: 0.45;
}

.ai-footnote {
  margin: 7px 2px 0;
  color: var(--color-muted);
  font-size: 10px;
  line-height: 1.45;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@media (max-width: 520px) {
  .ai-panel-header {
    padding: 10px 12px;
  }
  .ai-composer {
    padding: 8px 10px 10px;
  }
  .ai-composer-actions {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>
