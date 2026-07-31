<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue';
import {
  askAboutMessages,
  getAiAnalysisJob,
  getAiContext,
  summarizeMessages,
  type AiAnalysisJob,
  type AiCompletionResponse,
  type AiContextResponse,
} from '../api/ai';
import { localizedError } from '../utils/api';
import { useAiRange } from '../composables/useAiRange';

interface AiPanelProps {
  accountId: string | null;
  groupId: string | null;
}

interface AiQuestion {
  question: string;
  answer: string;
  messageCount: number;
  usedMessageCount: number;
  truncated: boolean;
  createdAt: number;
}

const props: AiPanelProps = defineProps<AiPanelProps>();
const providerLabels: Readonly<Record<AiContextResponse['provider'], string>> = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  volcengine: '火山 Ark',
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
let contextRequestId: number = 0;
let summaryRequestId: number = 0;
let questionRequestId: number = 0;
let analysisPollTimer: ReturnType<typeof setTimeout> | undefined;
const { rangeModes, rangeMode, anchorDate, selectedRange, changeAnchor } = useAiRange();
const hasGroup: ComputedRef<boolean> = computed<boolean>(() => Boolean(props.accountId && props.groupId));
const aiEnabled: ComputedRef<boolean> = computed<boolean>(() => (
  contextData.value?.enabled === true && contextData.value.configured === true
));
const providerLabel: ComputedRef<string> = computed<string>(() => (
  contextData.value ? providerLabels[contextData.value.provider] : ''
));
const canUseAi: ComputedRef<boolean> = computed<boolean>(() => (
  hasGroup.value && aiEnabled.value
));
const canSummarize: ComputedRef<boolean> = computed<boolean>(() => (
  canUseAi.value && (contextData.value?.messageCount ?? 0) > 0
));
const questionNamesIsoDate: ComputedRef<boolean> = computed<boolean>(() => (
  /(?:^|[^\d])\d{4}-\d{2}-\d{2}(?!\d)/u.test(questionText.value)
));
const canAsk: ComputedRef<boolean> = computed<boolean>(() => (
  canUseAi.value
    && ((contextData.value?.messageCount ?? 0) > 0 || questionNamesIsoDate.value)
));
const anyLoading: ComputedRef<boolean> = computed<boolean>(() => (
  contextLoading.value || summaryLoading.value || questionLoading.value
));

function clearResults(): void {
  clearAnalysisPoll();
  analysisJob.value = null;
  summary.value = null;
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
  if (job.status === 'failed') {
    forgetAnalysisJob();
    contextError.value = job.error || localizedError(new Error('AI analysis failed'));
    return;
  }
  if (job.status !== 'succeeded' || !job.content || !job.model) return;
  forgetAnalysisJob();
  const completion: AiCompletionResponse = {
    content: job.content,
    messageCount: job.messageCount,
    sampledMessageCount: job.sampledMessageCount,
    usedMessageCount: job.usedMessageCount,
    truncated: job.truncated,
    model: job.model,
  };
  if (job.kind === 'summary') summary.value = completion;
  else if (job.question) {
    questions.value.unshift({
      question: job.question, answer: completion.content,
      messageCount: completion.messageCount, usedMessageCount: completion.usedMessageCount,
      truncated: completion.truncated, createdAt: Date.now(),
    });
    questionText.value = '';
  }
}

async function pollAnalysis(jobId: string): Promise<void> {
  try {
    const job: AiAnalysisJob = await getAiAnalysisJob(jobId);
    if (analysisJob.value?.id !== jobId) return;
    analysisJob.value = job;
    if (job.status === 'queued' || job.status === 'running') {
      analysisPollTimer = setTimeout((): void => { void pollAnalysis(jobId); }, 700);
      return;
    }
    finishAnalysis(job);
  } catch (error: unknown) {
    if (analysisJob.value?.id !== jobId) return;
    summaryLoading.value = false;
    questionLoading.value = false;
    contextError.value = localizedError(error);
  }
}

function beginAnalysis(job: AiAnalysisJob): void {
  clearAnalysisPoll();
  analysisJob.value = job;
  rememberAnalysisJob(job.id);
  analysisPollTimer = setTimeout((): void => { void pollAnalysis(job.id); }, 300);
}

async function resumeStoredAnalysis(): Promise<void> {
  const key: string | undefined = analysisStorageKey();
  const jobId: string | null = key && typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  if (!jobId) return;
  try {
    const job: AiAnalysisJob = await getAiAnalysisJob(jobId);
    if (job.status === 'queued' || job.status === 'running') beginAnalysis(job);
    else finishAnalysis(job);
  } catch {
    if (key && typeof window !== 'undefined') window.localStorage.removeItem(key);
  }
}

async function reloadContext(): Promise<void> {
  const requestId: number = ++contextRequestId;
  summaryRequestId += 1;
  questionRequestId += 1;
  summaryLoading.value = false;
  questionLoading.value = false;
  clearResults();
  contextError.value = '';
  contextData.value = null;
  if (!props.accountId || !props.groupId) return;
  contextLoading.value = true;
  try {
    const response: AiContextResponse = await getAiContext(
      props.accountId,
      props.groupId,
      selectedRange.value.from,
      selectedRange.value.to,
    );
    if (requestId === contextRequestId) {
      contextData.value = response;
      await resumeStoredAnalysis();
    }
  } catch (error: unknown) {
    if (requestId === contextRequestId) contextError.value = localizedError(error);
  } finally {
    if (requestId === contextRequestId) contextLoading.value = false;
  }
}

async function generateSummary(): Promise<void> {
  if (!props.accountId || !props.groupId || !canSummarize.value) return;
  const requestId: number = ++summaryRequestId;
  summaryLoading.value = true;
  contextError.value = '';
  try {
    const job: AiAnalysisJob = await summarizeMessages(
      props.accountId,
      props.groupId,
      selectedRange.value.from,
      selectedRange.value.to,
    );
    if (requestId === summaryRequestId) beginAnalysis(job);
  } catch (error: unknown) {
    if (requestId === summaryRequestId) {
      summaryLoading.value = false;
      contextError.value = localizedError(error);
    }
  } finally { /* The background job owns the loading state after submission. */ }
}

async function askQuestion(): Promise<void> {
  const normalizedQuestion: string = questionText.value.trim();
  if (!props.accountId || !props.groupId || !canAsk.value || !normalizedQuestion) return;
  const requestId: number = ++questionRequestId;
  questionLoading.value = true;
  contextError.value = '';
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
      contextError.value = localizedError(error);
    }
  } finally { /* The background job owns the loading state after submission. */ }
}

watch(
  [() => props.accountId, () => props.groupId, rangeMode, anchorDate],
  (): void => { void reloadContext(); },
  { immediate: true },
);

onBeforeUnmount(clearAnalysisPoll);
</script>

<template>
  <aside class="ai-panel">
    <header class="ai-panel-header">
      <div class="ai-panel-title"><span class="ai-badge">AI</span><span>{{ $t('viewer.aiTitle') }}</span></div>
      <div class="ai-settings">
        <span v-if="contextData?.model" class="ai-model" :title="contextData.baseUrl">{{ providerLabel }} · {{ contextData.model }}</span>
      </div>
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
      >{{ $t(`viewer.aiPeriods.${mode}`) }}</button>
    </div>

    <div class="ai-date-nav">
      <button type="button" class="ai-nav-button" :disabled="!hasGroup || anyLoading" @click="changeAnchor(-1)">‹</button>
      <input v-model="anchorDate" type="date" :disabled="!hasGroup || anyLoading" :aria-label="$t('viewer.aiAnchorDate')" />
      <button type="button" class="ai-nav-button" :disabled="!hasGroup || anyLoading" @click="changeAnchor(1)">›</button>
    </div>
    <div class="ai-range-label">{{ selectedRange.from }} — {{ selectedRange.to }}</div>

    <section class="ai-stats">
      <div class="ai-stat-primary">
        <span>{{ $t('viewer.aiRawMessages') }}</span>
        <strong>{{ contextLoading ? '…' : (contextData?.messageCount ?? '—') }}</strong>
      </div>
      <div class="ai-stat-grid">
        <div><span>{{ $t('viewer.aiSentToModel') }}</span><strong>{{ contextData?.sampledMessageCount ?? '—' }}</strong></div>
        <div><span>{{ $t('viewer.aiModelStatus') }}</span><strong>{{ aiEnabled ? $t('viewer.aiReady') : $t('viewer.aiDisabled') }}</strong></div>
      </div>
      <p v-if="contextData?.truncated" class="ai-warning">{{ $t('viewer.aiContextTruncated') }}</p>
      <p v-if="contextData && contextData.openGapCount > 0" class="ai-warning">
        {{ $t('viewer.aiArchiveGapWarning', { count: contextData.openGapCount }) }}
      </p>
    </section>

    <p v-if="!hasGroup" class="ai-empty">{{ $t('viewer.aiSelectGroup') }}</p>
    <p v-else-if="contextError" class="ai-error">{{ contextError }}</p>
    <p v-else-if="!contextLoading && contextData && contextData.messageCount === 0" class="ai-empty">{{ $t('viewer.aiNoMessages') }}</p>
    <p v-else-if="!contextLoading && !aiEnabled" class="ai-empty">{{ contextData?.enabled ? $t('viewer.aiProviderNotConfigured') : $t('viewer.aiDisabledHelp') }}</p>
    <p v-if="analysisJob && (analysisJob.status === 'queued' || analysisJob.status === 'running')" class="ai-progress">
      {{ $t('viewer.aiAnalysisProgress', { completed: analysisJob.processedChunks, total: analysisJob.totalChunks || '…' }) }}
    </p>

    <section v-if="summary || questions.length > 0" class="ai-results">
      <article v-if="summary" class="ai-result ai-summary-result ai-daily-report">
        <div class="ai-result-heading"><span>{{ $t('viewer.aiSummary') }}</span><small>{{ summary.usedMessageCount }} / {{ summary.messageCount }}</small></div>
        <p v-if="summary.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>
        <div class="ai-answer">{{ summary.content }}</div>
      </article>
      <article v-for="item in questions" :key="item.createdAt" class="ai-result">
        <div class="ai-question-label">{{ $t('viewer.aiQuestionLabel') }}</div>
        <div class="ai-question">{{ item.question }}</div>
        <div class="ai-result-heading"><span>{{ $t('viewer.aiAnswer') }}</span><small>{{ item.usedMessageCount }} / {{ item.messageCount }}</small></div>
        <p v-if="item.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>
        <div class="ai-answer">{{ item.answer }}</div>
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
        @keydown.ctrl.enter.prevent="askQuestion"
        @keydown.meta.enter.prevent="askQuestion"
      />
      <div class="ai-actions">
        <button class="ai-summary-button" type="button" :disabled="!canSummarize || anyLoading" @click="generateSummary">
          ✨ {{ summaryLoading ? $t('viewer.aiGenerating') : $t('viewer.aiGenerateSummary') }}
        </button>
        <button class="ai-ask-button" type="button" :disabled="!canAsk || anyLoading || !questionText.trim()" @click="askQuestion">
          {{ questionLoading ? $t('viewer.aiAsking') : $t('viewer.aiAsk') }}
        </button>
      </div>
      <p class="ai-footnote">{{ $t('viewer.aiFootnote') }}</p>
    </section>
  </aside>
</template>

<style scoped>
.ai-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-left: 1px solid var(--color-line);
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
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 700;
}

.ai-settings {
  display: grid;
  justify-items: end;
  gap: 2px;
  min-width: 0;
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

.ai-date-nav input {
  width: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--color-ink);
  font-family: var(--font-family-mono);
  font-size: 11px;
  text-align: center;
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
.ai-progress {
  margin: 0 16px 13px;
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.6;
}

.ai-warning { color: var(--color-warn); }
.ai-error { color: var(--color-danger); }
.ai-progress { color: var(--color-accent); }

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
  background: var(--color-accent-ink);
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

.ai-result-warning {
  margin: 7px 0 0;
  color: var(--color-warn);
  font-size: 10px;
  line-height: 1.5;
}

.ai-question-label { justify-content: flex-start; color: var(--color-muted); }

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

.ai-summary-button:hover:not(:disabled) { background: var(--color-accent-h); }
.ai-ask-button:hover:not(:disabled) { border-color: var(--color-accent); color: var(--color-accent); }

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
