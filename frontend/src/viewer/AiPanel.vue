<script setup lang="ts">
import CalendarDate from '../components/CalendarDate.vue';
import { useWebSocket } from '../composables/useWebSocket';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue';
import {
  askAboutMessages,
  getAiAnalysisJob,
  getAiContext,
  normalizeAvailableModels,
  providerDisplayName,
  summarizeMessages,
  summarizeUnread,
  type AiAnalysisJob,
  type AiCompletionResponse,
  type AiContextResponse,
  type AiJobRequestOptions,
  type AiSelectableModel,
  type ReasoningEffort,
} from '../api/ai';
import { localizedError, localizedAiError, localizedAiErrorCode } from '../utils/api';
import { copyToClipboard } from '../utils/clipboard';
import { useAiRange } from '../composables/useAiRange';
import AiAnswer from '../components/AiAnswer.vue';
import AiHistoryView from './ai/AiHistoryView.vue';
import ModelSelectorPopover from './ai/ModelSelectorPopover.vue';
import ReasoningEffortControl from './ai/ReasoningEffortControl.vue';
import ParamsPopover from './ai/ParamsPopover.vue';
import ThinkingTraceCard from './ai/ThinkingTraceCard.vue';
import {
  isReasoningActive,
  isTemperatureLockedByReasoning,
  loadSavedSelection,
  resolveEffortForModel,
  resolveInitialSelection,
  saveSelection,
} from './ai/storage';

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
  model?: string | null;
  modelName?: string | null;
  provider?: string | null;
  profileId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  reasoningContent?: string | null;
  thinkingDurationMs?: number | null;
  elapsedMs?: number | null;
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

const initialSaved = loadSavedSelection();
const selectedModel = ref<AiSelectableModel | null>(null);
const reasoningEffort = ref<ReasoningEffort | null>(initialSaved?.reasoningEffort ?? null);
const temperature = ref<number | null>(initialSaved?.temperature ?? null);
const maxTokens = ref<number | null>(initialSaved?.maxTokens ?? null);

const openPopover = ref<'model' | 'params' | null>(null);
const composerToolbarRef = ref<HTMLElement | null>(null);
const viewMode: Ref<'chat' | 'history'> = ref('chat');
const historyRevision = ref<number>(0);
const historyViewRef = ref<InstanceType<typeof AiHistoryView> | null>(null);
const questionTextareaRef = ref<HTMLTextAreaElement | null>(null);

const analysisStartedAt = ref<number | null>(null);
const elapsedMs = ref<number>(0);
const lastSubmittedModel = ref<AiSelectableModel | null>(null);
const lastSubmittedEffort = ref<ReasoningEffort | null>(null);
let elapsedTimer: ReturnType<typeof setInterval> | null = null;

const aiSessionCache = new Map<string, CachedAiState>();
const activeCacheKey: Ref<string | undefined> = ref<string | undefined>(undefined);
let contextRequestId: number = 0;
let summaryRequestId: number = 0;
let questionRequestId: number = 0;
let analysisPollTimer: ReturnType<typeof setTimeout> | undefined;

const { rangeModes, rangeMode, anchorDate, selectedRange, changeAnchor }: ReturnType<typeof useAiRange> =
  useAiRange();

const availableModels: ComputedRef<AiSelectableModel[]> = computed<AiSelectableModel[]>(() =>
  normalizeAvailableModels(contextData.value),
);
const hasGroup: ComputedRef<boolean> = computed<boolean>(() => Boolean(props.accountId && props.groupId));
const aiEnabled: ComputedRef<boolean> = computed<boolean>(
  () =>
    contextData.value?.enabled === true &&
    (contextData.value.configured === true || availableModels.value.length > 0),
);
const activeModelDisplay: ComputedRef<string> = computed<string>(() => {
  if (selectedModel.value) {
    return `${selectedModel.value.profileName || providerDisplayName(selectedModel.value.provider)} · ${selectedModel.value.modelName}`;
  }
  if (contextData.value?.model) {
    return `${providerDisplayName(contextData.value.provider)} · ${contextData.value.model}`;
  }
  return '';
});
const reasoningActive: ComputedRef<boolean> = computed<boolean>(() =>
  isReasoningActive(selectedModel.value, reasoningEffort.value),
);
const temperatureLocked: ComputedRef<boolean> = computed<boolean>(() =>
  isTemperatureLockedByReasoning(selectedModel.value, reasoningEffort.value),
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
const elapsedSecondsLabel: ComputedRef<string> = computed<string>(() =>
  (elapsedMs.value / 1000).toFixed(1),
);
const activeJobEffort: ComputedRef<ReasoningEffort | null> = computed<ReasoningEffort | null>(() => {
  const jobEffort = analysisJob.value?.reasoningEffort;
  if (jobEffort !== undefined && jobEffort !== null) return jobEffort;
  return lastSubmittedEffort.value;
});
const activeJobIsThinking: ComputedRef<boolean> = computed<boolean>(() =>
  Boolean(
    analysisJob.value?.reasoningContent ||
      analysisJob.value?.stage === 'thinking' ||
      (activeJobEffort.value && activeJobEffort.value !== 'off'),
  ),
);
const activeIsThinkingNow: ComputedRef<boolean> = computed<boolean>(
  () =>
    analysisActive.value &&
    activeJobIsThinking.value &&
    !analysisJob.value?.content &&
    analysisJob.value?.stage !== 'answering',
);
const activeStageI18nKey: ComputedRef<string | null> = computed<string | null>(() => {
  const stage = analysisJob.value?.stage;
  if (stage === 'mapping') return 'viewer.ai.stageMapping';
  if (stage === 'thinking') return 'viewer.ai.stageThinking';
  if (stage === 'tools') return 'viewer.ai.stageTools';
  if (stage === 'answering') return 'viewer.ai.stageAnswering';
  return null;
});
const activeJobModelLabel: ComputedRef<string> = computed<string>(() => {
  const jobModel = analysisJob.value?.model;
  if (jobModel) {
    const matched = availableModels.value.find(
      (m) =>
        m.modelId === jobModel &&
        (!analysisJob.value?.profileId || m.profileId === analysisJob.value.profileId),
    );
    if (matched) {
      return `${matched.profileName || providerDisplayName(matched.provider)} · ${matched.modelName}`;
    }
    return jobModel;
  }
  if (lastSubmittedModel.value) {
    return `${lastSubmittedModel.value.profileName || providerDisplayName(lastSubmittedModel.value.provider)} · ${lastSubmittedModel.value.modelName}`;
  }
  return activeModelDisplay.value;
});

function persistCurrentSelection(): void {
  saveSelection({
    profileId: selectedModel.value?.profileId ?? null,
    modelId: selectedModel.value?.modelId ?? null,
    reasoningEffort: reasoningEffort.value,
    temperature: temperature.value,
    maxTokens: maxTokens.value,
  });
}

function syncSelectionWithContext(ctx: AiContextResponse | null): void {
  const saved = loadSavedSelection();
  const preferred = selectedModel.value
    ? {
        profileId: selectedModel.value.profileId,
        modelId: selectedModel.value.modelId,
        reasoningEffort: reasoningEffort.value,
        temperature: temperature.value,
        maxTokens: maxTokens.value,
      }
    : saved;
  const resolved = resolveInitialSelection(ctx, preferred);
  selectedModel.value = resolved.selectedModel;
  reasoningEffort.value = resolved.reasoningEffort;
  temperature.value = resolved.temperature;
  maxTokens.value = resolved.maxTokens;
}

function onSelectModel(model: AiSelectableModel): void {
  selectedModel.value = model;
  reasoningEffort.value = resolveEffortForModel(model, reasoningEffort.value);
  persistCurrentSelection();
}

function onUpdateEffort(effort: ReasoningEffort): void {
  reasoningEffort.value = resolveEffortForModel(selectedModel.value, effort);
  persistCurrentSelection();
}

function onUpdateTemperature(value: number | null): void {
  temperature.value = value;
  persistCurrentSelection();
}

function onUpdateMaxTokens(value: number | null): void {
  maxTokens.value = value;
  persistCurrentSelection();
}

function onResetParams(): void {
  temperature.value = null;
  maxTokens.value = null;
  persistCurrentSelection();
}

function buildJobRequestOptions(): AiJobRequestOptions {
  const options: AiJobRequestOptions = {};
  const model = selectedModel.value;
  if (model) {
    if (Array.isArray(contextData.value?.availableModels) || model.profileId !== 'default') {
      options.profileId = model.profileId;
    }
    options.model = model.modelId;
    if (
      model.supportsReasoning &&
      reasoningEffort.value &&
      model.reasoningEfforts.includes(reasoningEffort.value)
    ) {
      options.reasoningEffort = reasoningEffort.value;
    }
  }
  const params: { temperature?: number; maxTokens?: number } = {};
  if (!temperatureLocked.value && temperature.value !== null) {
    params.temperature = temperature.value;
  }
  if (maxTokens.value !== null) {
    params.maxTokens = maxTokens.value;
  }
  if (params.temperature !== undefined || params.maxTokens !== undefined) {
    options.params = params;
  }
  return options;
}

function startElapsedClock(): void {
  stopElapsedClock();
  analysisStartedAt.value = Date.now();
  elapsedMs.value = 0;
  elapsedTimer = setInterval(() => {
    if (analysisStartedAt.value !== null) {
      elapsedMs.value = Date.now() - analysisStartedAt.value;
    }
  }, 100);
}

function stopElapsedClock(): number | null {
  const finalMs = analysisStartedAt.value !== null ? Date.now() - analysisStartedAt.value : null;
  if (elapsedTimer !== null) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
  analysisStartedAt.value = null;
  return finalMs;
}

function formatModelBadge(
  modelId: string | null | undefined,
  profileId?: string | null,
  explicitProvider?: string | null,
  explicitModelName?: string | null,
): string {
  if (explicitModelName) {
    return explicitProvider
      ? `${providerDisplayName(explicitProvider)} · ${explicitModelName}`
      : explicitModelName;
  }
  if (!modelId) return '';
  const matched = availableModels.value.find(
    (m) => m.modelId === modelId && (!profileId || m.profileId === profileId),
  );
  if (matched) {
    return `${matched.profileName || providerDisplayName(matched.provider)} · ${matched.modelName}`;
  }
  if (explicitProvider) {
    return `${providerDisplayName(explicitProvider)} · ${modelId}`;
  }
  if (contextData.value?.provider) {
    return `${providerDisplayName(contextData.value.provider)} · ${modelId}`;
  }
  return modelId;
}

function formatElapsedSeconds(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 100) return null;
  return (ms / 1000).toFixed(1);
}

function pickLongerText(
  current: string | null | undefined,
  incoming: string | null | undefined,
): string | null {
  const cur = current ?? '';
  const inc = incoming ?? '';
  if (inc.length >= cur.length && inc.length > 0) return inc;
  if (cur.length > 0) return cur;
  return incoming ?? current ?? null;
}

function mergeDurationMs(
  current: number | null | undefined,
  incoming: number | null | undefined,
): number | null {
  const curValid = typeof current === 'number' && Number.isFinite(current) && current >= 0;
  const incValid = typeof incoming === 'number' && Number.isFinite(incoming) && incoming >= 0;
  if (curValid && incValid) return Math.max(current, incoming);
  if (incValid) return incoming;
  if (curValid) return current;
  return null;
}

function timestampSpanMs(
  startedAt: number | null | undefined,
  finishedAt: number | null | undefined,
): number | null {
  if (
    typeof startedAt !== 'number' ||
    typeof finishedAt !== 'number' ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(finishedAt) ||
    finishedAt < startedAt
  ) {
    return null;
  }
  const diff = finishedAt - startedAt;
  return startedAt > 1e11 ? diff : diff * 1000;
}

function resolveJobElapsedMs(job: AiAnalysisJob, localElapsedMs: number | null): number | null {
  if (typeof localElapsedMs === 'number' && Number.isFinite(localElapsedMs) && localElapsedMs >= 100) {
    return localElapsedMs;
  }
  const span = timestampSpanMs(job.startedAt, job.finishedAt);
  if (span !== null && span >= 100) return span;
  if (typeof job.thinkingDurationMs === 'number' && job.thinkingDurationMs >= 100) {
    return job.thinkingDurationMs;
  }
  return null;
}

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
  stopElapsedClock();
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
  syncSelectionWithContext(cached.contextData);
  const active = cached.analysisJob?.status === 'queued' || cached.analysisJob?.status === 'running';
  summaryLoading.value = active && cached.analysisJob?.kind === 'summary';
  questionLoading.value = active && cached.analysisJob?.kind === 'ask';
  if (active && cached.analysisJob) {
    startElapsedClock();
    const jobId = cached.analysisJob.id;
    analysisPollTimer = setTimeout((): void => {
      void pollAnalysis(jobId);
    }, 300);
  }
  return true;
}

function clearResults(): void {
  clearAnalysisPoll();
  stopElapsedClock();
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
  const finalElapsedMs = stopElapsedClock();
  const resolvedElapsedMs = resolveJobElapsedMs(job, finalElapsedMs);
  const resolvedThinkingDurationMs =
    typeof job.thinkingDurationMs === 'number' &&
    Number.isFinite(job.thinkingDurationMs) &&
    job.thinkingDurationMs >= 100
      ? job.thinkingDurationMs
      : null;

  analysisJob.value = job;
  summaryLoading.value = false;
  questionLoading.value = false;
  analysisPollError.value = '';
  if (job.status === 'failed') {
    historyRevision.value += 1;
    forgetAnalysisJob();
    analysisError.value = localizedAiErrorCode(job.errorCode);
    return;
  }
  if (job.status !== 'succeeded' || !job.content || !job.model) return;
  historyRevision.value += 1;
  forgetAnalysisJob();
  analysisError.value = '';

  const matchedModel = availableModels.value.find(
    (m) => m.modelId === job.model && (!job.profileId || m.profileId === job.profileId),
  );
  const resolvedEffort = job.reasoningEffort ?? lastSubmittedEffort.value ?? null;
  const resolvedReasoning = job.reasoningContent?.trim() ? job.reasoningContent : null;

  const completion: AiCompletionResponse = {
    content: job.content,
    messageCount: job.messageCount,
    sampledMessageCount: job.sampledMessageCount,
    usedMessageCount: job.usedMessageCount,
    truncated: job.truncated,
    model: job.model,
    profileId: job.profileId ?? matchedModel?.profileId ?? lastSubmittedModel.value?.profileId ?? null,
    provider: matchedModel?.provider ?? lastSubmittedModel.value?.provider ?? contextData.value?.provider ?? null,
    modelName: matchedModel?.modelName ?? (lastSubmittedModel.value?.modelId === job.model ? lastSubmittedModel.value.modelName : job.model),
    reasoningEffort: resolvedEffort,
    reasoningContent: resolvedReasoning,
    thinkingDurationMs: resolvedThinkingDurationMs,
    params: job.params ?? null,
    elapsedMs: resolvedElapsedMs,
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
      model: completion.model,
      modelName: completion.modelName,
      provider: completion.provider,
      profileId: completion.profileId,
      reasoningEffort: completion.reasoningEffort,
      reasoningContent: completion.reasoningContent,
      thinkingDurationMs: completion.thinkingDurationMs,
      elapsedMs: completion.elapsedMs,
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
    const mergedReasoning = pickLongerText(job.reasoningContent, event.reasoningContent);
    const mergedContent = pickLongerText(job.content, event.content);
    const mergedThinkingDuration = mergeDurationMs(job.thinkingDurationMs, event.thinkingDurationMs);
    if (event.status === 'queued' || event.status === 'running') {
      analysisJob.value = {
        ...job,
        status: event.status,
        stage: event.stage ?? job.stage,
        processedChunks: event.processedChunks ?? job.processedChunks,
        totalChunks: event.totalChunks ?? job.totalChunks,
        reasoningContent: mergedReasoning,
        content: mergedContent,
        thinkingDurationMs: mergedThinkingDuration,
      };
    } else {
      analysisJob.value = {
        ...job,
        stage: event.stage ?? job.stage,
        reasoningContent: mergedReasoning,
        content: mergedContent,
        thinkingDurationMs: mergedThinkingDuration,
      };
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
    const previous: AiAnalysisJob | null = analysisJob.value;
    const isStillActive = job.status === 'queued' || job.status === 'running';
    const mergedJob: AiAnalysisJob = {
      ...job,
      ...(analysisReused.value && job.reused !== true ? { reused: true } : {}),
      stage: job.stage ?? previous?.stage,
      reasoningContent: isStillActive || job.status === 'failed'
        ? pickLongerText(previous?.reasoningContent, job.reasoningContent)
        : job.reasoningContent?.trim()
          ? job.reasoningContent
          : (previous?.reasoningContent ?? null),
      content: isStillActive
        ? pickLongerText(previous?.content, job.content)
        : (job.content ?? previous?.content ?? null),
      thinkingDurationMs: mergeDurationMs(previous?.thinkingDurationMs, job.thinkingDurationMs),
      startedAt: job.startedAt ?? previous?.startedAt ?? null,
      finishedAt: job.finishedAt ?? previous?.finishedAt ?? null,
    };
    analysisJob.value = mergedJob;
    if (isStillActive) {
      if (liveJobs.value) return;
      analysisPollTimer = setTimeout((): void => {
        void pollAnalysis(jobId);
      }, 700);
      return;
    }
    finishAnalysis(mergedJob);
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
    if (analysisStartedAt.value === null) startElapsedClock();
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
      syncSelectionWithContext(response);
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
  openPopover.value = null;
  const requestId: number = ++summaryRequestId;
  summaryLoading.value = true;
  analysisError.value = '';
  analysisPollError.value = '';
  lastSubmittedModel.value = selectedModel.value;
  lastSubmittedEffort.value = reasoningEffort.value;
  startElapsedClock();
  try {
    const options = buildJobRequestOptions();
    const job: AiAnalysisJob = unread
      ? await summarizeUnread(props.accountId, props.groupId)
      : await summarizeMessages(
          props.accountId,
          props.groupId,
          selectedRange.value.from,
          selectedRange.value.to,
          options,
        );
    if (requestId === summaryRequestId) beginAnalysis(job);
  } catch (error: unknown) {
    if (requestId === summaryRequestId) {
      stopElapsedClock();
      summaryLoading.value = false;
      analysisError.value = localizedAiError(error);
    }
  }
}

function askQuestion(): void {
  void submitQuestion(questionText.value.trim());
}

async function submitQuestion(normalizedQuestion: string): Promise<void> {
  if (!props.accountId || !props.groupId || !canAsk.value || !normalizedQuestion || anyLoading.value) return;
  openPopover.value = null;
  const requestId: number = ++questionRequestId;
  questionLoading.value = true;
  analysisError.value = '';
  analysisPollError.value = '';
  lastSubmittedModel.value = selectedModel.value;
  lastSubmittedEffort.value = reasoningEffort.value;
  startElapsedClock();
  try {
    const options = buildJobRequestOptions();
    const job: AiAnalysisJob = await askAboutMessages(
      props.accountId,
      props.groupId,
      selectedRange.value.from,
      selectedRange.value.to,
      normalizedQuestion,
      options,
    );
    if (requestId === questionRequestId) beginAnalysis(job);
  } catch (error: unknown) {
    if (requestId === questionRequestId) {
      stopElapsedClock();
      questionLoading.value = false;
      analysisError.value = localizedAiError(error);
    }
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

function rerunSummaryWithCurrent(): void {
  void generateSummary(Boolean(summaryThrough.value));
}

function rerunQuestionWithCurrent(question: string): void {
  const trimmed = question.trim();
  if (!trimmed) return;
  void submitQuestion(trimmed);
}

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
  summarizeUnread: () => {
    viewMode.value = 'chat';
    return generateSummary(true);
  },
  busy: computed(() => summaryLoading.value || questionLoading.value || analysisActive.value),
});

onBeforeUnmount(() => {
  clearAnalysisPoll();
  stopElapsedClock();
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
