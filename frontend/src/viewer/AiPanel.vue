<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue';
import {
  askAboutMessages,
  createAiSummarySchedule,
  deleteAiSummarySchedule,
  getAiAnalysisJob,
  getAiContext,
  listAiSummaryScheduleRuns,
  listAiSummarySchedules,
  summarizeMessages,
  triggerAiSummarySchedule,
  updateAiSummarySchedule,
  type AiAnalysisJob,
  type AiCompletionResponse,
  type AiContextResponse,
  type AiSummarySchedule,
  type AiSummaryScheduleRun,
} from '../api/ai';
import { localizedAiError, localizedAiErrorCode, localizedError } from '../utils/api';
import { useAiRange } from '../composables/useAiRange';
import AiAnswer from '../components/AiAnswer.vue';

interface AiPanelProps {
  accountId: string | null;
  groupId: string | null;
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

interface AiSummaryScheduleDraft {
  time: string;
  timezone: string;
  prompt: string;
}

const props: AiPanelProps = defineProps<AiPanelProps>();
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
const schedules: Ref<AiSummarySchedule[]> = ref<AiSummarySchedule[]>([]);
const scheduleRuns: Ref<Record<string, AiSummaryScheduleRun[]>> = ref<Record<string, AiSummaryScheduleRun[]>>({});
const scheduleDrafts: Ref<Record<string, AiSummaryScheduleDraft>> = ref<Record<string, AiSummaryScheduleDraft>>({});
const scheduleTime: Ref<string> = ref<string>('00:10');
const scheduleTimezone: Ref<string> = ref<string>('');
const schedulePrompt: Ref<string> = ref<string>('');
const schedulesLoading: Ref<boolean> = ref<boolean>(false);
const scheduleSaving: Ref<boolean> = ref<boolean>(false);
const scheduleError: Ref<string> = ref<string>('');
let contextRequestId: number = 0;
let summaryRequestId: number = 0;
let questionRequestId: number = 0;
let scheduleRequestId: number = 0;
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
const canAsk: ComputedRef<boolean> = computed<boolean>(() => (
  canUseAi.value
));
const analysisActive: ComputedRef<boolean> = computed<boolean>(() => (
  analysisJob.value?.status === 'queued' || analysisJob.value?.status === 'running'
));
const anyLoading: ComputedRef<boolean> = computed<boolean>(() => (
  contextLoading.value || summaryLoading.value || questionLoading.value || analysisActive.value
));

function clearResults(): void {
  clearAnalysisPoll();
  analysisJob.value = null;
  analysisError.value = '';
  analysisPollError.value = '';
  analysisReused.value = false;
  summary.value = null;
  questions.value = [];
  questionText.value = '';
}

function scheduleDraft(schedule: AiSummarySchedule): AiSummaryScheduleDraft {
  return scheduleDrafts.value[schedule.id] ?? {
    time: schedule.time,
    timezone: schedule.timezone,
    prompt: schedule.prompt ?? '',
  };
}

function resetScheduleDrafts(nextSchedules: readonly AiSummarySchedule[]): void {
  const next: Record<string, AiSummaryScheduleDraft> = {};
  for (const schedule of nextSchedules) {
    next[schedule.id] = {
      time: schedule.time,
      timezone: schedule.timezone,
      prompt: schedule.prompt ?? '',
    };
  }
  scheduleDrafts.value = next;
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
  if (job.kind === 'summary') summary.value = completion;
  else if (job.question) {
    questions.value.unshift({
      question: job.question, answer: completion.content,
      messageCount: completion.messageCount, sampledMessageCount: completion.sampledMessageCount,
      usedMessageCount: completion.usedMessageCount,
      truncated: completion.truncated, createdAt: Date.now(),
    });
    questionText.value = '';
  }
}

async function pollAnalysis(jobId: string): Promise<void> {
  analysisPollError.value = '';
  try {
    const job: AiAnalysisJob = await getAiAnalysisJob(jobId);
    if (analysisJob.value?.id !== jobId) return;
    const displayedJob: AiAnalysisJob = analysisReused.value && job.reused !== true
      ? { ...job, reused: true }
      : job;
    analysisJob.value = displayedJob;
    if (displayedJob.status === 'queued' || displayedJob.status === 'running') {
      analysisPollTimer = setTimeout((): void => { void pollAnalysis(jobId); }, 700);
      return;
    }
    finishAnalysis(displayedJob);
  } catch (error: unknown) {
    if (analysisJob.value?.id !== jobId) return;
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
    analysisPollTimer = setTimeout((): void => { void pollAnalysis(job.id); }, 300);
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
    if (requestId === contextRequestId) contextError.value = localizedAiError(error);
  } finally {
    if (requestId === contextRequestId) contextLoading.value = false;
  }
}

async function reloadSchedules(): Promise<void> {
  const requestId: number = ++scheduleRequestId;
  scheduleError.value = '';
  if (!props.accountId || !props.groupId) {
    schedules.value = [];
    scheduleRuns.value = {};
    scheduleDrafts.value = {};
    return;
  }
  schedulesLoading.value = true;
  try {
    const nextSchedules: AiSummarySchedule[] = await listAiSummarySchedules(props.accountId, props.groupId);
    const runEntries = await Promise.all(nextSchedules.map(async (schedule: AiSummarySchedule) => [
      schedule.id,
      await listAiSummaryScheduleRuns(schedule.id),
    ] as const));
    if (requestId !== scheduleRequestId) return;
    schedules.value = nextSchedules;
    resetScheduleDrafts(nextSchedules);
    scheduleRuns.value = Object.fromEntries(runEntries);
  } catch (error: unknown) {
    if (requestId === scheduleRequestId) scheduleError.value = localizedError(error, 'viewer.aiScheduleError');
  } finally {
    if (requestId === scheduleRequestId) schedulesLoading.value = false;
  }
}

async function createSchedule(): Promise<void> {
  if (!props.accountId || !props.groupId || scheduleSaving.value) return;
  scheduleSaving.value = true;
  scheduleError.value = '';
  try {
    await createAiSummarySchedule({
      accountId: props.accountId,
      groupId: props.groupId,
      ...(scheduleTime.value.trim() ? { time: scheduleTime.value.trim() } : {}),
      ...(scheduleTimezone.value.trim() ? { timezone: scheduleTimezone.value.trim() } : {}),
      ...(schedulePrompt.value.trim() ? { prompt: schedulePrompt.value.trim() } : {}),
    });
    schedulePrompt.value = '';
    await reloadSchedules();
  } catch (error: unknown) {
    scheduleError.value = localizedError(error, 'viewer.aiScheduleError');
  } finally {
    scheduleSaving.value = false;
  }
}

async function saveSchedule(schedule: AiSummarySchedule): Promise<void> {
  if (scheduleSaving.value) return;
  const draft: AiSummaryScheduleDraft = scheduleDraft(schedule);
  scheduleSaving.value = true;
  scheduleError.value = '';
  try {
    await updateAiSummarySchedule(schedule.id, {
      time: draft.time.trim(),
      timezone: draft.timezone.trim(),
      prompt: draft.prompt.trim() || null,
    });
    await reloadSchedules();
  } catch (error: unknown) {
    scheduleError.value = localizedError(error, 'viewer.aiScheduleError');
  } finally {
    scheduleSaving.value = false;
  }
}

async function setScheduleEnabled(schedule: AiSummarySchedule, enabled: boolean): Promise<void> {
  if (scheduleSaving.value) return;
  scheduleSaving.value = true;
  scheduleError.value = '';
  try {
    await updateAiSummarySchedule(schedule.id, { enabled });
    await reloadSchedules();
  } catch (error: unknown) {
    scheduleError.value = localizedError(error, 'viewer.aiScheduleError');
  } finally {
    scheduleSaving.value = false;
  }
}

async function triggerSchedule(schedule: AiSummarySchedule): Promise<void> {
  if (!schedule.enabled || scheduleSaving.value) return;
  scheduleSaving.value = true;
  scheduleError.value = '';
  try {
    await triggerAiSummarySchedule(schedule.id);
    await reloadSchedules();
  } catch (error: unknown) {
    scheduleError.value = localizedError(error, 'viewer.aiScheduleError');
  } finally {
    scheduleSaving.value = false;
  }
}

async function removeSchedule(schedule: AiSummarySchedule): Promise<void> {
  if (scheduleSaving.value) return;
  scheduleSaving.value = true;
  scheduleError.value = '';
  try {
    await deleteAiSummarySchedule(schedule.id);
    await reloadSchedules();
  } catch (error: unknown) {
    scheduleError.value = localizedError(error, 'viewer.aiScheduleError');
  } finally {
    scheduleSaving.value = false;
  }
}

async function generateSummary(): Promise<void> {
  if (!props.accountId || !props.groupId || !canSummarize.value) return;
  const requestId: number = ++summaryRequestId;
  summaryLoading.value = true;
  analysisError.value = '';
  analysisPollError.value = '';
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
      analysisError.value = localizedAiError(error);
    }
  } finally { /* The background job owns the loading state after submission. */ }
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
  } finally { /* The background job owns the loading state after submission. */ }
}

function retryAnalysis(): void {
  const job: AiAnalysisJob | null = analysisJob.value;
  if (!job || job.status !== 'failed') return;
  if (job.kind === 'summary') {
    void generateSummary();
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
  [() => props.accountId, () => props.groupId, rangeMode, anchorDate],
  (): void => {
    void reloadContext();
    void reloadSchedules();
  },
  { immediate: true },
);

onBeforeUnmount(clearAnalysisPoll);
</script>

<template>
  <aside class="ai-panel" :aria-busy="anyLoading">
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
    <div v-else-if="contextError" class="ai-error-block" role="alert">
      <p class="ai-error">{{ contextError }}</p>
      <button type="button" class="ai-inline-button" @click="reloadContext">{{ $t('viewer.aiRetryContext') }}</button>
    </div>
    <div v-if="analysisError" class="ai-error-block" role="alert">
      <p class="ai-error">{{ analysisError }}</p>
      <p class="ai-error-hint">{{ $t('viewer.aiErrorRetryHint') }}</p>
      <button v-if="analysisJob?.status === 'failed'" type="button" class="ai-inline-button" @click="retryAnalysis">
        {{ $t('viewer.aiRetryAnalysis') }}
      </button>
    </div>
    <div v-if="analysisPollError" class="ai-error-block" role="alert">
      <p class="ai-error">{{ analysisPollError }}</p>
      <button type="button" class="ai-inline-button" @click="retryAnalysisPoll">{{ $t('viewer.aiRetryStatus') }}</button>
    </div>
    <p v-if="!contextError && !analysisError && !analysisPollError && !contextLoading && contextData && contextData.messageCount === 0" class="ai-empty">{{ $t('viewer.aiNoMessages') }}</p>
    <p v-if="!contextError && !analysisError && !analysisPollError && !contextLoading && !aiEnabled" class="ai-empty">{{ contextData?.enabled ? $t('viewer.aiProviderNotConfigured') : $t('viewer.aiDisabledHelp') }}</p>
    <p v-if="analysisJob && analysisActive" class="ai-progress" aria-live="polite">
      <span v-if="analysisJob.status === 'queued'">{{ $t('viewer.aiAnalysisQueued') }}</span>
      <span v-else>{{ $t('viewer.aiAnalysisProgress', { completed: analysisJob.processedChunks, total: analysisJob.totalChunks || '…' }) }}</span>
      <span v-if="analysisReused"> · {{ $t('viewer.aiAnalysisReused') }}</span>
    </p>
    <p v-if="analysisJob?.status === 'succeeded'" class="ai-success" role="status">
      {{ $t('viewer.aiAnalysisComplete') }}
    </p>
    <p v-if="analysisReused && analysisJob?.status === 'succeeded'" class="ai-notice" role="status">
      {{ $t('viewer.aiAnalysisReused') }}
    </p>

    <section v-if="summary || questions.length > 0" class="ai-results">
      <article v-if="summary" class="ai-result ai-summary-result ai-daily-report">
        <div class="ai-result-heading"><span>{{ $t('viewer.aiSummary') }}</span><small>{{ $t('viewer.aiCoverage') }} {{ summary.sampledMessageCount }} / {{ summary.messageCount }}</small></div>
        <p v-if="summary.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>
        <div class="ai-answer"><AiAnswer :content="summary.content" :account-id="accountId!" :group-id="groupId!" /></div>
      </article>
      <article v-for="item in questions" :key="item.createdAt" class="ai-result">
        <div class="ai-question-label">{{ $t('viewer.aiQuestionLabel') }}</div>
        <div class="ai-question">{{ item.question }}</div>
        <div class="ai-result-heading"><span>{{ $t('viewer.aiAnswer') }}</span><small>{{ $t('viewer.aiCoverage') }} {{ item.sampledMessageCount }} / {{ item.messageCount }}</small></div>
        <p v-if="item.truncated" class="ai-result-warning">{{ $t('viewer.aiContextTruncated') }}</p>
        <div class="ai-answer"><AiAnswer :content="item.answer" :account-id="accountId!" :group-id="groupId!" /></div>
      </article>
    </section>

    <section v-if="hasGroup" class="ai-schedules" :aria-busy="schedulesLoading || scheduleSaving">
      <header class="ai-schedules-header">
        <div>
          <span class="ai-schedule-kicker">{{ $t('viewer.aiScheduleKicker') }}</span>
          <h3>{{ $t('viewer.aiScheduleTitle') }}</h3>
        </div>
        <span class="ai-schedule-count">{{ schedules.length }}</span>
      </header>
      <p class="ai-schedule-help">{{ $t('viewer.aiScheduleHelp') }}</p>

      <form class="ai-schedule-create" @submit.prevent="createSchedule">
        <label>
          <span>{{ $t('viewer.aiScheduleTime') }}</span>
          <input v-model="scheduleTime" type="time" required :disabled="scheduleSaving" />
        </label>
        <label>
          <span>{{ $t('viewer.aiScheduleTimezone') }}</span>
          <input v-model="scheduleTimezone" type="text" :placeholder="$t('viewer.aiScheduleTimezoneDefault')" :disabled="scheduleSaving" />
        </label>
        <label class="ai-schedule-prompt-field">
          <span>{{ $t('viewer.aiSchedulePrompt') }}</span>
          <textarea v-model="schedulePrompt" rows="2" maxlength="2000" :placeholder="$t('viewer.aiSchedulePromptHint')" :disabled="scheduleSaving" />
        </label>
        <button type="submit" :disabled="scheduleSaving">
          {{ scheduleSaving ? $t('viewer.aiScheduleSaving') : $t('viewer.aiScheduleCreate') }}
        </button>
      </form>

      <p v-if="scheduleError" class="ai-error" role="alert">{{ scheduleError }}</p>
      <p v-else-if="schedulesLoading" class="ai-schedule-help">{{ $t('common.loading') }}</p>
      <p v-else-if="schedules.length === 0" class="ai-schedule-help">{{ $t('viewer.aiScheduleEmpty') }}</p>

      <article v-for="schedule in schedules" :key="schedule.id" class="ai-schedule-card" :class="{ disabled: !schedule.enabled }">
        <div class="ai-schedule-card-header">
          <div>
            <strong>{{ schedule.enabled ? $t('viewer.aiScheduleEnabled') : $t('viewer.aiScheduleDisabled') }}</strong>
            <small>{{ $t('viewer.aiScheduleNextRun', { date: schedule.nextRunDate }) }}</small>
          </div>
          <label class="ai-schedule-switch">
            <input
              type="checkbox"
              :checked="schedule.enabled"
              :disabled="scheduleSaving"
              @change="setScheduleEnabled(schedule, ($event.target as HTMLInputElement).checked)"
            />
            <span>{{ $t('viewer.aiScheduleEnabled') }}</span>
          </label>
        </div>
        <template v-if="scheduleDrafts[schedule.id]">
          <div class="ai-schedule-edit-grid">
            <label>
              <span>{{ $t('viewer.aiScheduleTime') }}</span>
              <input v-model="scheduleDrafts[schedule.id].time" type="time" required :disabled="scheduleSaving" />
            </label>
            <label>
              <span>{{ $t('viewer.aiScheduleTimezone') }}</span>
              <input v-model="scheduleDrafts[schedule.id].timezone" type="text" :disabled="scheduleSaving" />
            </label>
          </div>
          <label class="ai-schedule-prompt-field">
            <span>{{ $t('viewer.aiSchedulePrompt') }}</span>
            <textarea v-model="scheduleDrafts[schedule.id].prompt" rows="2" maxlength="2000" :disabled="scheduleSaving" />
          </label>
          <div class="ai-schedule-actions">
            <button type="button" :disabled="scheduleSaving || !schedule.enabled" @click="triggerSchedule(schedule)">{{ $t('viewer.aiScheduleTrigger') }}</button>
            <button type="button" :disabled="scheduleSaving" @click="saveSchedule(schedule)">{{ $t('viewer.aiScheduleSave') }}</button>
            <button type="button" class="ai-schedule-delete" :disabled="scheduleSaving" @click="removeSchedule(schedule)">{{ $t('viewer.aiScheduleDelete') }}</button>
          </div>
        </template>
        <details v-if="scheduleRuns[schedule.id]?.length" class="ai-schedule-runs">
          <summary>{{ $t('viewer.aiScheduleRuns') }}</summary>
          <article v-for="run in scheduleRuns[schedule.id]" :key="run.id" class="ai-schedule-run">
            <div>
              <strong>{{ run.summaryDate }}</strong>
              <small>{{ $t(`viewer.aiScheduleRunStatus.${run.status}`) }}</small>
            </div>
            <p v-if="run.error" class="ai-result-warning">{{ run.error }}</p>
            <p v-else-if="run.job?.error" class="ai-result-warning">{{ run.job.error }}</p>
            <div v-if="run.job?.content" class="ai-answer"><AiAnswer :content="run.job.content" :account-id="accountId!" :group-id="groupId!" /></div>
          </article>
        </details>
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
        <button class="ai-summary-button" type="button" :disabled="!canSummarize || anyLoading" @click="generateSummary">
          ✨ {{ summaryLoading ? (analysisJob?.status === 'queued' ? $t('viewer.aiAnalysisQueued') : (analysisJob ? $t('viewer.aiGenerating') : $t('viewer.aiSubmitting'))) : $t('viewer.aiGenerateSummary') }}
        </button>
        <button class="ai-ask-button" type="button" :disabled="!canAsk || anyLoading || !questionText.trim()" @click="askQuestion">
          {{ questionLoading ? (analysisJob?.status === 'queued' ? $t('viewer.aiAnalysisQueued') : (analysisJob ? $t('viewer.aiAsking') : $t('viewer.aiSubmitting'))) : $t('viewer.aiAsk') }}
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
.ai-error-hint { color: var(--color-muted); font-size: 0.85em; }
.ai-progress { color: var(--color-accent); }
.ai-success { color: var(--color-success, var(--color-accent)); }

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

.ai-notice {
  margin: 0 16px 13px;
  color: var(--color-muted);
  font-size: 10px;
  line-height: 1.5;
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

.ai-schedules {
  display: grid;
  gap: 10px;
  padding: 0 16px 14px;
}

.ai-schedules-header,
.ai-schedule-card-header,
.ai-schedule-run > div,
.ai-schedule-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ai-schedules-header h3 {
  margin: 1px 0 0;
  font-size: 13px;
}

.ai-schedule-kicker,
.ai-schedule-help,
.ai-schedule-card small,
.ai-schedule-create label span,
.ai-schedule-edit-grid label span,
.ai-schedule-prompt-field > span,
.ai-schedule-run small {
  color: var(--color-muted);
  font-size: 10px;
  line-height: 1.45;
}

.ai-schedule-kicker { color: var(--color-accent); font-weight: 700; }
.ai-schedule-count { color: var(--color-muted); font-family: var(--font-family-mono); font-size: 11px; }
.ai-schedule-help { margin: 0; }

.ai-schedule-create,
.ai-schedule-card,
.ai-schedule-edit-grid,
.ai-schedule-prompt-field,
.ai-schedule-runs,
.ai-schedule-run {
  display: grid;
  gap: 8px;
}

.ai-schedule-create,
.ai-schedule-card {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 10px;
  background: var(--color-surface);
}

.ai-schedule-card.disabled { opacity: .68; }
.ai-schedule-create label, .ai-schedule-edit-grid label, .ai-schedule-prompt-field { display: grid; gap: 4px; }
.ai-schedule-create input, .ai-schedule-edit-grid input, .ai-schedule-prompt-field textarea {
  width: 100%;
  border: 1px solid var(--color-line);
  border-radius: 5px;
  padding: 6px 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  font: inherit;
  font-size: 11px;
}
.ai-schedule-prompt-field textarea { resize: vertical; }
.ai-schedule-create > button, .ai-schedule-actions button {
  justify-self: start;
  border: 1px solid var(--color-accent);
  border-radius: 5px;
  padding: 6px 8px;
  background: var(--color-accent);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
}
.ai-schedule-actions .ai-schedule-delete { border-color: var(--color-danger); background: transparent; color: var(--color-danger); }
.ai-schedule-switch { display: flex; align-items: center; gap: 4px; color: var(--color-muted); font-size: 10px; }
.ai-schedule-edit-grid { grid-template-columns: minmax(0, .65fr) minmax(0, 1.35fr); }
.ai-schedule-runs { border-top: 1px solid var(--color-line); padding-top: 8px; }
.ai-schedule-runs summary { cursor: pointer; color: var(--color-muted); font-size: 10px; }
.ai-schedule-run { border-left: 2px solid var(--color-line); padding: 6px 0 6px 8px; }
.ai-schedule-run strong { font-size: 11px; }
.ai-schedule-run .ai-answer { margin-top: 0; font-size: 11px; }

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
