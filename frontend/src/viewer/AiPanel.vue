<script setup lang="ts">
import CalendarDate from '../components/CalendarDate.vue';
import { useWebSocket } from '../composables/useWebSocket';
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue';
import {
  askAboutMessages,
  getAiAnalysisJob,
  getAiContext,
  summarizeMessages,
  summarizeUnread,
  type AiAnalysisJob,
  type AiCompletionResponse,
  type AiContextResponse,
} from '../api/ai';
import { localizedError, localizedAiError, localizedAiErrorCode } from '../utils/api';
import { copyToClipboard } from '../utils/clipboard';
import { useAiRange } from '../composables/useAiRange';
import AiAnswer from '../components/AiAnswer.vue';

interface AiPanelProps {
  accountId: string | null;
  groupId: string | null;
  open?: boolean;
}

interface AiQuestion {
  question: string;
  answer: string;
  messageCount: number;
  sampledMessageCount: number;
  usedMessageCount: number;
  truncated: boolean;
  createdAt: number;
}

interface CachedAiState {
  contextData: AiContextResponse | null;
  contextError: string;
  summary: AiCompletionResponse | null;
  summaryThrough: string | undefined;
  questions: AiQuestion[];
  questionText: string;
  analysisJob: AiAnalysisJob | null;
  analysisError: string;
  analysisPollError: string;
  analysisReused: boolean;
}

const emit = defineEmits<{ 'mark-summary-read': [id: string] }>();
const summaryThrough = ref<string>();
const props = withDefaults(defineProps<AiPanelProps>(), { open: true });
const providerLabels: Readonly<Record<AiContextResponse['provider'], string>> = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  volcengine: '火山 Ark',
  opencodego: 'OpenCode Go',
  custom: 'Custom',
};
const contextData: Ref<AiContextResponse | null> = ref<AiContextResponse | null>(null);
const contextError: Ref<string> = ref<string>('');
const summary: Ref<AiCompletionResponse | null> = ref<AiCompletionResponse | null>(null);
const questions: Ref<AiQuestion[]> = ref<AiQuestion[]>([]);
const questionText: Ref<string> = ref<string>('');
const analysisJob: Ref<AiAnalysisJob | null> = ref<AiAnalysisJob | null>(null);
const summaryLoading: Ref<boolean> = ref<boolean>(false);
const questionLoading: Ref<boolean> = ref<boolean>(false);
const contextLoading: Ref<boolean> = ref<boolean>(false);
const analysisError: Ref<string> = ref<string>('');
const analysisPollError: Ref<string> = ref<string>('');
const analysisReused: Ref<boolean> = ref<boolean>(false);
const aiSessionCache = new Map<string, CachedAiState>();
const activeCacheKey: Ref<string | undefined> = ref<string | undefined>(undefined);
let contextRequestId: number = 0;
let summaryRequestId: number = 0;
let questionRequestId: number = 0;
let analysisPollTimer: ReturnType<typeof setTimeout> | undefined;
const { rangeModes, rangeMode, anchorDate, selectedRange, changeAnchor }: ReturnType<typeof useAiRange> =
  useAiRange();
const hasGroup: ComputedRef<boolean> = computed<boolean>(() => Boolean(props.accountId && props.groupId));
const aiEnabled: ComputedRef<boolean> = computed<boolean>(
  () => contextData.value?.enabled === true && contextData.value.configured === true,
);
const providerLabel: ComputedRef<string> = computed<string>(() =>
  contextData.value ? providerLabels[contextData.value.provider] : '',
);
const canUseAi: ComputedRef<boolean> = computed<boolean>(() => hasGroup.value && aiEnabled.value);
const canSummarize: ComputedRef<boolean> = computed<boolean>(
  () => canUseAi.value && (contextData.value?.messageCount ?? 0) > 0,
);
const canAsk: ComputedRef<boolean> = computed<boolean>(() => canUseAi.value);
const analysisActive: ComputedRef<boolean> = computed<boolean>(
  () => analysisJob.value?.status === 'queued' || analysisJob.value?.status === 'running',
);
const anyLoading: ComputedRef<boolean> = computed<boolean>(
  () => contextLoading.value || summaryLoading.value || questionLoading.value || analysisActive.value,
);

function cacheKeyFor(
  accountId: string | null = props.accountId,
  groupId: string | null = props.groupId,
  from: string = selectedRange.value.from,
  to: string = selectedRange.value.to,
): string | undefined {
  if (!accountId || !groupId) return undefined;
  return `${accountId}:${groupId}:${from}:${to}`;
}

function saveToCache(key: string | undefined): void {
  if (!key) return;
  aiSessionCache.set(key, {
    contextData: contextData.value,
    contextError: contextError.value,
    summary: summary.value,
    summaryThrough: summaryThrough.value,
    questions: [...questions.value],
    questionText: questionText.value,
    analysisJob: analysisJob.value ? { ...analysisJob.value } : null,
    analysisError: analysisError.value,
    analysisPollError: analysisPollError.value,
    analysisReused: analysisReused.value,
  });
}

function restoreFromCache(key: string): boolean {
  const cached = aiSessionCache.get(key);
  if (!cached) return false;
  clearAnalysisPoll();
  contextData.value = cached.contextData;
  contextError.value = cached.contextError;
  summary.value = cached.summary;
  summaryThrough.value = cached.summaryThrough;
  questions.value = [...cached.questions];
  questionText.value = cached.questionText;
  analysisJob.value = cached.analysisJob ? { ...cached.analysisJob } : null;
  analysisError.value = cached.analysisError;
  analysisPollError.value = cached.analysisPollError;
  analysisReused.value = cached.analysisReused;
  const active = cached.analysisJob?.status === 'queued' || cached.analysisJob?.status === 'running';
  summaryLoading.value = active && cached.analysisJob?.kind === 'summary';
  questionLoading.value = active && cached.analysisJob?.kind === 'ask';
  if (active && cached.analysisJob) {
    const jobId = cached.analysisJob.id;
    analysisPollTimer = setTimeout((): void => {
      void pollAnalysis(jobId);
    }, 300);
  }
  return true;
}

function clearResults(): void {
  clearAnalysisPoll();
  analysisJob.value = null;
  analysisError.value = '';
  analysisPollError.value = '';
  analysisReused.value = false;
  summary.value = null;
  summaryThrough.value = undefined;
  questions.value = [];
  questionText.value = '';
}

function clearAnalysisPoll(): void {
  if (analysisPollTimer !== undefined) clearTimeout(analysisPollTimer);
  analysisPollTimer = undefined;
}

function analysisStorageKey(): string | undefined {
  if (!props.accountId || !props.groupId) return undefined;
  return `weibogroup:ai-analysis:${props.accountId}:${props.groupId}:${selectedRange.value.from}:${selectedRange.value.to}`;
}

function rememberAnalysisJob(id: string): void {
  const key: string | undefined = analysisStorageKey();
  if (key && typeof window !== 'undefined') window.localStorage.setItem(key, id);
}

function forgetAnalysisJob(): void {
  const key: string | undefined = analysisStorageKey();
  if (key && typeof window !== 'undefined') window.localStorage.removeItem(key);
}

function finishAnalysis(job: AiAnalysisJob): void {
  analysisJob.value = job;
  summaryLoading.value = false;
  questionLoading.value = false;
  analysisPollError.value = '';
  if (job.status === 'failed') {
    forgetAnalysisJob();
    analysisError.value = localizedAiErrorCode(job.errorCode);
    return;
  }
  if (job.status !== 'succeeded' || !job.content || !job.model) return;
  forgetAnalysisJob();
  analysisError.value = '';
  const completion: AiCompletionResponse = {
    content: job.content,
    messageCount: job.messageCount,
    sampledMessageCount: job.sampledMessageCount,
    usedMessageCount: job.usedMessageCount,
    truncated: job.truncated,
    model: job.model,
  };
  if (job.kind === 'summary') {
    summary.value = completion;
    summaryThrough.value = job.throughMessageId;
  } else if (job.question) {
    questions.value.unshift({
      question: job.question,
      answer: completion.content,
      messageCount: completion.messageCount,
      sampledMessageCount: completion.sampledMessageCount,
      usedMessageCount: completion.usedMessageCount,
      truncated: completion.truncated,
      createdAt: Date.now(),
    });
    questionText.value = '';
  }
}

const liveJobs: Ref<boolean> = useWebSocket(
  (event) => {
    const job: AiAnalysisJob | null = analysisJob.value;
    if (
      event.type !== 'task-updated' ||
      event.task !== 'ai' ||
      !job ||
      !analysisActive.value ||
      event.id !== job.id ||
      event.accountId !== props.accountId ||
      event.groupId !== props.groupId
    )
      return;
    if (event.status === 'queued' || event.status === 'running') {
      analysisJob.value = {
        ...job,
        status: event.status,
        processedChunks: event.processedChunks ?? job.processedChunks,
        totalChunks: event.totalChunks ?? job.totalChunks,
      };
    } else {
      clearAnalysisPoll();
      void pollAnalysis(job.id);
    }
  },
  { tasks: () => analysisActive.value },
);
watch(liveJobs, () => {
  if (analysisJob.value && analysisActive.value) {
    clearAnalysisPoll();
    void pollAnalysis(analysisJob.value.id);
  }
});
let pollGeneration: number = 0;
async function pollAnalysis(jobId: string): Promise<void> {
  const gen: number = ++pollGeneration;
  analysisPollError.value = '';
  try {
    const job: AiAnalysisJob = await getAiAnalysisJob(jobId, Boolean(analysisJob.value?.throughMessageId));
    if (gen !== pollGeneration || analysisJob.value?.id !== jobId || !analysisActive.value) return;
    const displayedJob: AiAnalysisJob =
      analysisReused.value && job.reused !== true ? { ...job, reused: true } : job;
    analysisJob.value = displayedJob;
    if (displayedJob.status === 'queued' || displayedJob.status === 'running') {
      if (liveJobs.value) return;
      analysisPollTimer = setTimeout((): void => {
        void pollAnalysis(jobId);
      }, 700);
      return;
    }
    finishAnalysis(displayedJob);
  } catch (error: unknown) {
    if (gen !== pollGeneration || analysisJob.value?.id !== jobId || !analysisActive.value) return;
    analysisPollError.value = localizedError(error, 'viewer.aiErrorPolling');
  }
}

function beginAnalysis(job: AiAnalysisJob): void {
  clearAnalysisPoll();
  analysisJob.value = job;
  analysisReused.value = job.reused === true;
  analysisError.value = '';
  analysisPollError.value = '';
  const active: boolean = job.status === 'queued' || job.status === 'running';
  summaryLoading.value = active && job.kind === 'summary';
  questionLoading.value = active && job.kind === 'ask';
  rememberAnalysisJob(job.id);
  if (active) {
    analysisPollTimer = setTimeout((): void => {
      void pollAnalysis(job.id);
    }, 300);
  } else {
    finishAnalysis(job);
  }
}

function retryAnalysisPoll(): void {
  const jobId: string | undefined = analysisJob.value?.id;
  if (!jobId || !analysisActive.value) return;
  void pollAnalysis(jobId);
}

async function resumeStoredAnalysis(): Promise<void> {
  const key: string | undefined = analysisStorageKey();
  const jobId: string | null = key && typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  if (!jobId) return;
  try {
    const job: AiAnalysisJob = await getAiAnalysisJob(jobId);
    if (key !== analysisStorageKey() || summaryLoading.value || questionLoading.value || analysisJob.value)
      return;
    if (job.status === 'queued' || job.status === 'running') beginAnalysis(job);
    else finishAnalysis(job);
  } catch {
    if (key && typeof window !== 'undefined') window.localStorage.removeItem(key);
  }
}

async function reloadContext(): Promise<void> {
  const prevKey = activeCacheKey.value;
  saveToCache(prevKey);
  const nextKey = cacheKeyFor();
  activeCacheKey.value = nextKey;
  const requestId: number = ++contextRequestId;
  if (nextKey !== prevKey) {
    summaryRequestId += 1;
    questionRequestId += 1;
  }
  const restored = nextKey ? restoreFromCache(nextKey) : false;
  if (!restored) {
    summaryLoading.value = false;
    questionLoading.value = false;
    clearResults();
    contextError.value = '';
    contextData.value = null;
  }
  if (!props.accountId || !props.groupId) return;
  if (restored && contextData.value) return;
  contextLoading.value = !restored;
  try {
    const response: AiContextResponse = await getAiContext(
      props.accountId,
      props.groupId,
      selectedRange.value.from,
      selectedRange.value.to,
    );
    if (requestId === contextRequestId) {
      contextData.value = response;
      contextError.value = '';
      if (!restored && !summaryLoading.value && !questionLoading.value && !analysisJob.value) {
        await resumeStoredAnalysis();
      }
      saveToCache(nextKey);
    }
  } catch (error: unknown) {
    if (requestId === contextRequestId && !restored) {
      contextError.value = localizedAiError(error);
    }
  } finally {
    if (requestId === contextRequestId) contextLoading.value = false;
  }
}

async function generateSummary(unread = false): Promise<void> {
  if (
    !props.accountId ||
    !props.groupId ||
    summaryLoading.value ||
    questionLoading.value ||
    analysisActive.value
  )
    return;
  if (!unread && !canSummarize.value) return;
  const requestId: number = ++summaryRequestId;
  summaryLoading.value = true;
  analysisError.value = '';
  analysisPollError.value = '';
  try {
    const job: AiAnalysisJob = unread
      ? await summarizeUnread(props.accountId, props.groupId)
      : await summarizeMessages(
          props.accountId,
          props.groupId,
          selectedRange.value.from,
          selectedRange.value.to,
        );
    if (requestId === summaryRequestId) beginAnalysis(job);
  } catch (error: unknown) {
    if (requestId === summaryRequestId) {
      summaryLoading.value = false;
      analysisError.value = localizedAiError(error);
    }
  } finally {
    /* The background job owns the loading state after submission. */
  }
}

function askQuestion(): void {
  void submitQuestion(questionText.value.trim());
}

async function submitQuestion(normalizedQuestion: string): Promise<void> {
  if (!props.accountId || !props.groupId || !canAsk.value || !normalizedQuestion || anyLoading.value) return;
  const requestId: number = ++questionRequestId;
  questionLoading.value = true;
  analysisError.value = '';
  analysisPollError.value = '';
  try {
    const job: AiAnalysisJob = await askAboutMessages(
      props.accountId,
      props.groupId,
      selectedRange.value.from,
      selectedRange.value.to,
      normalizedQuestion,
    );
    if (requestId === questionRequestId) beginAnalysis(job);
  } catch (error: unknown) {
    if (requestId === questionRequestId) {
      questionLoading.value = false;
      analysisError.value = localizedAiError(error);
    }
  } finally {
    /* The background job owns the loading state after submission. */
  }
}

function retryAnalysis(): void {
  const job: AiAnalysisJob | null = analysisJob.value;
  if (!job || job.status !== 'failed') return;
  if (job.kind === 'summary') {
    void generateSummary(Boolean(job.throughMessageId));
    return;
  }
  const question: string = job.question?.trim() || questionText.value.trim();
  if (!question) {
    analysisError.value = localizedAiError(new Error('QUESTION_REQUIRED'));
    return;
  }
  questionText.value = question;
  void submitQuestion(question);
}

watch(
  [() => props.open, () => props.accountId, () => props.groupId, rangeMode, anchorDate],
  ([isOpen]): void => {
    if (!isOpen) return;
    const nextKey = cacheKeyFor();
    if (nextKey && nextKey === activeCacheKey.value && (contextData.value || contextLoading.value)) return;
    void reloadContext();
  },
  { immediate: true },
);

watch(
  [
    contextData,
    contextError,
    summary,
    summaryThrough,
    questions,
    questionText,
    analysisJob,
    analysisError,
    analysisPollError,
    analysisReused,
  ],
  (): void => {
    saveToCache(activeCacheKey.value);
  },
  { deep: true },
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
  summarizeUnread: () => generateSummary(true),
  busy: computed(() => summaryLoading.value || questionLoading.value || analysisActive.value),
});
onBeforeUnmount(() => {
  clearAnalysisPoll();
  if (copiedTimer !== null) clearTimeout(copiedTimer);
});
</script>

<template>
  <aside class="ai-panel" :aria-busy="anyLoading">
    <header class="ai-panel-header">
      <div class="ai-panel-title">
        <span class="ai-badge">AI</span><span>{{ $t('viewer.aiTitle') }}</span>
      </div>
      <div class="ai-settings">
        <span v-if="contextData?.model" class="ai-model" :title="contextData.baseUrl"
          >{{ providerLabel }} · {{ contextData.model }}</span
        >
      </div>
      <slot name="header-actions" />
    </header>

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
    <p
      v-if="!contextError && !analysisError && !analysisPollError && !contextLoading && !aiEnabled"
      class="ai-empty"
    >
      {{ contextData?.enabled ? $t('viewer.aiProviderNotConfigured') : $t('viewer.aiDisabledHelp') }}
    </p>
    <p v-if="analysisJob && analysisActive" class="ai-progress" aria-live="polite">
      <span v-if="analysisJob.status === 'queued'">{{ $t('viewer.aiAnalysisQueued') }}</span>
      <span v-else>{{
        $t('viewer.aiAnalysisProgress', {
          completed: analysisJob.processedChunks,
          total: analysisJob.totalChunks || '…',
        })
      }}</span>
      <span v-if="analysisReused"> · {{ $t('viewer.aiAnalysisReused') }}</span>
    </p>
    <p v-if="analysisJob?.status === 'succeeded'" class="ai-success" role="status">
      <span>{{ $t('viewer.aiAnalysisComplete') }}</span>
      <span v-if="analysisReused" class="ai-reused-note"> · {{ $t('viewer.aiAnalysisReused') }}</span>
    </p>

    <section v-if="summary || questions.length > 0" class="ai-results">
      <article v-if="summary" class="ai-result ai-summary-result ai-daily-report">
        <div class="ai-result-heading">
          <span>{{ $t(summaryThrough ? 'viewer.unreadSummary' : 'viewer.aiSummary') }}</span>
          <div class="ai-result-meta">
            <small
              >{{ $t('viewer.aiCoverage') }} {{ summary.sampledMessageCount }} /
              {{ summary.messageCount }}</small
            >
            <button
              type="button"
              class="ai-copy-btn"
              :title="$t('viewer.copyAnswer')"
              @click="copyAiContent('summary', summary.content)"
            >
              {{ copiedKey === 'summary' ? '✓' : $t('viewer.copyAnswer') }}
            </button>
          </div>
        </div>
        <p v-if="summary.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>
        <button
          v-if="summaryThrough"
          type="button"
          class="ai-inline-button"
          @click="emit('mark-summary-read', summaryThrough)"
        >
          {{ $t('viewer.markSummaryRead') }}
        </button>
        <div class="ai-answer">
          <AiAnswer :content="summary.content" :account-id="accountId!" :group-id="groupId!" />
        </div>
      </article>
      <article v-for="item in questions" :key="item.createdAt" class="ai-result">
        <div class="ai-question-label">{{ $t('viewer.aiQuestionLabel') }}</div>
        <div class="ai-question">{{ item.question }}</div>
        <div class="ai-result-heading">
          <span>{{ $t('viewer.aiAnswer') }}</span>
          <div class="ai-result-meta">
            <small
              >{{ $t('viewer.aiCoverage') }} {{ item.sampledMessageCount }} / {{ item.messageCount }}</small
            >
            <button
              type="button"
              class="ai-copy-btn"
              :title="$t('viewer.copyAnswer')"
              @click="copyAiContent(`q:${item.createdAt}`, item.answer)"
            >
              {{ copiedKey === `q:${item.createdAt}` ? '✓' : $t('viewer.copyAnswer') }}
            </button>
          </div>
        </div>
        <p v-if="item.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>
        <div class="ai-answer">
          <AiAnswer :content="item.answer" :account-id="accountId!" :group-id="groupId!" />
        </div>
      </article>
    </section>

    <section class="ai-composer">
      <label for="ai-question">{{ $t('viewer.aiQuestionPlaceholder') }}</label>
      <textarea
        id="ai-question"
        v-model="questionText"
        rows="3"
        :placeholder="$t('viewer.aiQuestionHint')"
        :disabled="!canUseAi || anyLoading"
        aria-describedby="ai-question-hint"
        @keydown.ctrl.enter.prevent="askQuestion"
        @keydown.meta.enter.prevent="askQuestion"
      />
      <div class="ai-actions">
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
  overflow-y: auto;
}

.ai-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--color-line);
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

.ai-settings select {
  max-width: 122px;
  border: 0;
  background: transparent;
  color: var(--color-muted);
  font-size: 10px;
  text-align: right;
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
  max-width: 150px;
  overflow: hidden;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 9px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-range-tabs {
  display: flex;
  gap: 2px;
  padding: 12px 16px 8px;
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
  padding: 8px 16px 13px;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  text-align: center;
}

.ai-stats {
  margin: 0 16px 14px;
  border-top: 1px solid var(--color-line);
  border-bottom: 1px solid var(--color-line);
  padding: 13px 0;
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
  font-size: 22px;
  font-weight: 500;
}

.ai-stat-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-top: 9px;
}

.ai-stat-grid strong {
  font-size: 11px;
  font-weight: 600;
}

.ai-warning,
.ai-error,
.ai-empty,
.ai-progress,
.ai-success {
  margin: 0 16px 13px;
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.6;
}

.ai-warning {
  color: var(--color-warn);
}
.ai-error {
  color: var(--color-danger);
}
.ai-error-hint {
  color: var(--color-muted);
  font-size: 0.85em;
}
.ai-progress {
  color: var(--color-accent);
}
.ai-success {
  color: var(--color-ok, var(--color-accent));
}
.ai-reused-note {
  color: var(--color-muted);
}

.ai-error-block {
  margin: 0 16px 13px;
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
  font-size: 10px;
}

.ai-inline-button:hover {
  border-color: var(--color-accent);
}

.ai-results {
  display: grid;
  gap: 10px;
  padding: 0 16px 14px;
}

.ai-result {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 11px 12px;
  background: var(--color-surface);
}

.ai-summary-result {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 9%, var(--color-surface));
}

.ai-result-heading,
.ai-question-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  color: var(--color-accent);
  font-size: 10px;
  font-weight: 700;
}

.ai-result-heading small {
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 400;
}

.ai-result-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ai-copy-btn {
  border: 1px solid var(--color-line);
  border-radius: 4px;
  padding: 1px 6px;
  background: transparent;
  color: var(--color-muted);
  font-size: 10px;
  font-weight: 500;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    color 140ms ease;
}

.ai-copy-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.ai-result-warning {
  margin: 7px 0 0;
  color: var(--color-warn);
  font-size: 10px;
  line-height: 1.5;
}

.ai-question-label {
  justify-content: flex-start;
  color: var(--color-muted);
}

.ai-question {
  margin: 3px 0 9px;
  font-size: 12px;
  line-height: 1.55;
}

.ai-answer {
  margin-top: 7px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--color-ink);
  font-size: 12px;
  line-height: 1.72;
}

.ai-composer {
  margin-top: auto;
  border-top: 1px solid var(--color-line);
  padding: 14px 16px 16px;
}

.ai-composer label {
  display: block;
  margin-bottom: 7px;
  color: var(--color-muted);
  font-size: 10px;
}

.ai-composer textarea {
  width: 100%;
  resize: vertical;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  padding: 9px 10px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
  line-height: 1.55;
}

.ai-composer textarea:focus {
  border-color: var(--color-accent);
  outline: 2px solid var(--color-accent-soft);
}

.ai-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  margin-top: 9px;
}

.ai-summary-button,
.ai-ask-button {
  border: 1px solid var(--color-accent);
  border-radius: 6px;
  padding: 8px 10px;
  background: var(--color-accent);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
}

.ai-ask-button {
  border-color: var(--color-line);
  background: transparent;
  color: var(--color-ink);
}

.ai-summary-button:hover:not(:disabled) {
  background: var(--color-accent-h);
}
.ai-ask-button:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.ai-summary-button:disabled,
.ai-ask-button:disabled {
  cursor: wait;
  opacity: 0.5;
}

.ai-footnote {
  margin: 8px 0 0;
  color: var(--color-muted);
  font-size: 9px;
  line-height: 1.5;
}
</style>
