import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue';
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
  type AiRangeMode,
  type AiSelectableModel,
  type ReasoningEffort,
} from '../../api/ai';
import { useAiRange, type AiRange } from '../../composables/useAiRange';
import { useWebSocket } from '../../composables/useWebSocket';
import { localizedAiError, localizedAiErrorCode, localizedError } from '../../utils/api';
import {
  isReasoningActive,
  isTemperatureLockedByReasoning,
  loadSavedSelection,
  resolveEffortForModel,
  resolveInitialSelection,
  saveSelection,
} from './storage';

export interface AiQuestion {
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

export interface CachedAiState {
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

export interface UseAiAnalysisSessionOptions {
  accountId: () => string | null;
  groupId: () => string | null;
  open: () => boolean;
  onBeforeSubmit?: () => void;
}

export interface UseAiAnalysisSessionResult {
  rangeModes: readonly AiRangeMode[];
  rangeMode: Ref<AiRangeMode>;
  anchorDate: Ref<string>;
  selectedRange: ComputedRef<AiRange>;
  changeAnchor: (offset: number) => void;
  contextData: Ref<AiContextResponse | null>;
  contextError: Ref<string>;
  summary: Ref<AiCompletionResponse | null>;
  summaryThrough: Ref<string | undefined>;
  questions: Ref<AiQuestion[]>;
  questionText: Ref<string>;
  analysisJob: Ref<AiAnalysisJob | null>;
  summaryLoading: Ref<boolean>;
  questionLoading: Ref<boolean>;
  contextLoading: Ref<boolean>;
  analysisError: Ref<string>;
  analysisPollError: Ref<string>;
  analysisReused: Ref<boolean>;
  historyRevision: Ref<number>;
  selectedModel: Ref<AiSelectableModel | null>;
  activeProfileId: ComputedRef<string | null>;
  reasoningEffort: Ref<ReasoningEffort | null>;
  temperature: Ref<number | null>;
  maxTokens: Ref<number | null>;
  elapsedMs: Ref<number>;
  availableModels: ComputedRef<AiSelectableModel[]>;
  hasGroup: ComputedRef<boolean>;
  aiEnabled: ComputedRef<boolean>;
  activeModelDisplay: ComputedRef<string>;
  reasoningActive: ComputedRef<boolean>;
  temperatureLocked: ComputedRef<boolean>;
  canUseAi: ComputedRef<boolean>;
  canSummarize: ComputedRef<boolean>;
  canAsk: ComputedRef<boolean>;
  analysisActive: ComputedRef<boolean>;
  anyLoading: ComputedRef<boolean>;
  busy: ComputedRef<boolean>;
  elapsedSecondsLabel: ComputedRef<string>;
  activeJobEffort: ComputedRef<ReasoningEffort | null>;
  activeJobIsThinking: ComputedRef<boolean>;
  activeIsThinkingNow: ComputedRef<boolean>;
  activeStageI18nKey: ComputedRef<string | null>;
  activeJobModelLabel: ComputedRef<string>;
  onSelectModel: (model: AiSelectableModel) => void;
  onUpdateEffort: (effort: ReasoningEffort) => void;
  onUpdateTemperature: (value: number | null) => void;
  onUpdateMaxTokens: (value: number | null) => void;
  onResetParams: () => void;
  formatModelBadge: (
    modelId: string | null | undefined,
    profileId?: string | null,
    explicitProvider?: string | null,
    explicitModelName?: string | null,
  ) => string;
  formatElapsedSeconds: (ms: number | null | undefined) => string | null;
  reloadContext: () => Promise<void>;
  generateSummary: (unread?: boolean) => Promise<void>;
  askQuestion: () => void;
  submitQuestion: (normalizedQuestion: string) => Promise<void>;
  retryAnalysis: () => void;
  retryAnalysisPoll: () => void;
  rerunSummaryWithCurrent: () => void;
  rerunQuestionWithCurrent: (question: string) => void;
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

export function formatElapsedSeconds(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 100) return null;
  return (ms / 1000).toFixed(1);
}

export function useAiAnalysisSession(options: UseAiAnalysisSessionOptions): UseAiAnalysisSessionResult {
  const summaryThrough = ref<string | undefined>(undefined);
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
  const historyRevision = ref<number>(0);

  const initialSaved = loadSavedSelection();
  const selectedModel = ref<AiSelectableModel | null>(null);
  const reasoningEffort = ref<ReasoningEffort | null>(initialSaved?.reasoningEffort ?? null);
  const temperature = ref<number | null>(initialSaved?.temperature ?? null);
  const maxTokens = ref<number | null>(initialSaved?.maxTokens ?? null);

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
  let pollGeneration: number = 0;

  const { rangeModes, rangeMode, anchorDate, selectedRange, changeAnchor } = useAiRange();

  const availableModels: ComputedRef<AiSelectableModel[]> = computed<AiSelectableModel[]>(() =>
    normalizeAvailableModels(contextData.value),
  );
  const activeProfileId: ComputedRef<string | null> = computed<string | null>(
    () => selectedModel.value?.profileId ?? null,
  );
  const hasGroup: ComputedRef<boolean> = computed<boolean>(() =>
    Boolean(options.accountId() && options.groupId()),
  );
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
  const busy: ComputedRef<boolean> = computed<boolean>(
    () => summaryLoading.value || questionLoading.value || analysisActive.value,
  );
  const anyLoading: ComputedRef<boolean> = computed<boolean>(() => contextLoading.value || busy.value);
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
    const reqOptions: AiJobRequestOptions = {};
    const model = selectedModel.value;
    if (model) {
      if (Array.isArray(contextData.value?.availableModels) || model.profileId !== 'default') {
        reqOptions.profileId = model.profileId;
      }
      reqOptions.model = model.modelId;
      if (
        model.supportsReasoning &&
        reasoningEffort.value &&
        model.reasoningEfforts.includes(reasoningEffort.value)
      ) {
        reqOptions.reasoningEffort = reasoningEffort.value;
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
      reqOptions.params = params;
    }
    return reqOptions;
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

  function cacheKeyFor(
    accountId: string | null = options.accountId(),
    groupId: string | null = options.groupId(),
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

  function clearAnalysisPoll(): void {
    if (analysisPollTimer !== undefined) clearTimeout(analysisPollTimer);
    analysisPollTimer = undefined;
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

  function analysisStorageKey(): string | undefined {
    const accountId = options.accountId();
    const groupId = options.groupId();
    if (!accountId || !groupId) return undefined;
    return `weibogroup:ai-analysis:${accountId}:${groupId}:${selectedRange.value.from}:${selectedRange.value.to}`;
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
      provider:
        matchedModel?.provider ?? lastSubmittedModel.value?.provider ?? contextData.value?.provider ?? null,
      modelName:
        matchedModel?.modelName ??
        (lastSubmittedModel.value?.modelId === job.model ? lastSubmittedModel.value.modelName : job.model),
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
        event.accountId !== options.accountId() ||
        event.groupId !== options.groupId()
      ) {
        return;
      }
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
        reasoningContent:
          isStillActive || job.status === 'failed'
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
      if (key !== analysisStorageKey() || summaryLoading.value || questionLoading.value || analysisJob.value) {
        return;
      }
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
    const accountId = options.accountId();
    const groupId = options.groupId();
    if (!accountId || !groupId) return;
    if (restored && contextData.value) return;
    contextLoading.value = !restored;
    try {
      const response: AiContextResponse = await getAiContext(
        accountId,
        groupId,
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
    const accountId = options.accountId();
    const groupId = options.groupId();
    if (
      !accountId ||
      !groupId ||
      summaryLoading.value ||
      questionLoading.value ||
      analysisActive.value
    ) {
      return;
    }
    if (!unread && !canSummarize.value) return;
    options.onBeforeSubmit?.();
    const requestId: number = ++summaryRequestId;
    summaryLoading.value = true;
    analysisError.value = '';
    analysisPollError.value = '';
    lastSubmittedModel.value = selectedModel.value;
    lastSubmittedEffort.value = reasoningEffort.value;
    startElapsedClock();
    try {
      const reqOptions = buildJobRequestOptions();
      const job: AiAnalysisJob = unread
        ? await summarizeUnread(accountId, groupId)
        : await summarizeMessages(
            accountId,
            groupId,
            selectedRange.value.from,
            selectedRange.value.to,
            reqOptions,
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
    const accountId = options.accountId();
    const groupId = options.groupId();
    if (!accountId || !groupId || !canAsk.value || !normalizedQuestion || anyLoading.value) return;
    options.onBeforeSubmit?.();
    const requestId: number = ++questionRequestId;
    questionLoading.value = true;
    analysisError.value = '';
    analysisPollError.value = '';
    lastSubmittedModel.value = selectedModel.value;
    lastSubmittedEffort.value = reasoningEffort.value;
    startElapsedClock();
    try {
      const reqOptions = buildJobRequestOptions();
      const job: AiAnalysisJob = await askAboutMessages(
        accountId,
        groupId,
        selectedRange.value.from,
        selectedRange.value.to,
        normalizedQuestion,
        reqOptions,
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

  watch(
    [options.open, options.accountId, options.groupId, rangeMode, anchorDate],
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

  onBeforeUnmount(() => {
    clearAnalysisPoll();
    stopElapsedClock();
  });

  return {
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
    activeProfileId,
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
    submitQuestion,
    retryAnalysis,
    retryAnalysisPoll,
    rerunSummaryWithCurrent,
    rerunQuestionWithCurrent,
  };
}
