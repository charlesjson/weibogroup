import { fetchJson, fetchVoid } from '../utils/api';
import type { TaskUpdateStage } from './wire';

export type AiRangeMode = 'day' | 'week' | 'month' | 'quarter' | 'year';
export type AiProvider = string;
export type LlmTransportProtocol = 'chat-completions' | 'responses' | 'anthropic-messages';
export type ReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'max';
export type ReasoningWireMode =
  | 'none'
  | 'openai_effort'
  | 'deepseek_thinking'
  | 'anthropic_thinking'
  | 'gemini_thinking'
  | 'qwen_thinking'
  | 'zhipu_thinking'
  | 'ark_thinking';

export interface LlmJobParams {
  temperature?: number;
  maxTokens?: number;
}

export interface AiSelectableModel {
  profileId: string;
  profileName: string;
  provider: string;
  templateId: string | null;
  modelId: string;
  modelName: string;
  protocol: LlmTransportProtocol;
  supportsReasoning: boolean;
  reasoningWireMode: ReasoningWireMode;
  reasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  supportsVision: boolean;
  contextWindow: number | null;
  isDefault: boolean;
}

export interface AiContextResponse {
  enabled: boolean;
  provider: AiProvider;
  baseUrl?: string;
  configured: boolean;
  model: string;
  groupName: string;
  from: string;
  to: string;
  messageCount: number;
  sampledMessageCount: number;
  truncated: boolean;
  openGapCount: number;
  activeProfileId?: string | null;
  availableModels?: AiSelectableModel[];
}

export interface AiCompletionResponse {
  content: string;
  messageCount: number;
  sampledMessageCount: number;
  usedMessageCount: number;
  truncated: boolean;
  model: string;
  profileId?: string | null;
  provider?: string | null;
  modelName?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  reasoningContent?: string | null;
  thinkingDurationMs?: number | null;
  params?: LlmJobParams | null;
  elapsedMs?: number | null;
}

export type AiAnalysisJobKind = 'summary' | 'ask';
export type AiAnalysisJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface AiPromptProfile {
  id: string;
  name: string;
  promptOverlay: string;
  version: number;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AiAnalysisJob extends Omit<AiCompletionResponse, 'content' | 'model'> {
  id: string;
  reused?: boolean;
  throughMessageId?: string;
  kind: AiAnalysisJobKind;
  status: AiAnalysisJobStatus;
  question: string | null;
  content: string | null;
  model: string | null;
  profileId?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  reasoningContent?: string | null;
  params?: LlmJobParams | null;
  errorCode: string | null;
  processedChunks: number;
  totalChunks: number;
  error: string | null;
  promptTemplateId: string;
  promptTemplateVersion: number;
  promptProfileId: string | null;
  promptProfileVersion: number | null;
  promptProfileName: string | null;
  thinkingDurationMs?: number | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  stage?: TaskUpdateStage;
}

export interface AiHistoryQuery {
  accountId?: string;
  groupId?: string;
  kind?: AiAnalysisJobKind;
  status?: AiAnalysisJobStatus;
  q?: string;
  limit?: number;
  offset?: number;
}

interface AiHistoryBase {
  id: string;
  accountId: string;
  groupId: string;
  groupName: string | null;
  fromDate: string;
  toDate: string;
  kind: AiAnalysisJobKind;
  question: string | null;
  summaryPrompt: string | null;
  status: AiAnalysisJobStatus;
  messageCount: number;
  sampledMessageCount: number;
  usedMessageCount: number;
  truncated: boolean;
  profileId: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  thinkingDurationMs: number | null;
  errorCode: string | null;
  error: string | null;
  isUnread: boolean;
  isScheduled: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface AiHistoryItem extends AiHistoryBase {
  hasReasoning: boolean;
  reasoningChars: number;
  contentPreview: string;
}

export interface AiHistoryListResponse {
  items: AiHistoryItem[];
  total: number;
}

export interface AiHistoryDetail extends AiHistoryBase {
  reasoningContent: string | null;
  params: LlmJobParams | null;
  content: string | null;
}

export interface AiAnalysisJobLogRow extends AiAnalysisJob {
  contentIsPreview?: boolean;
  accountId: string;
  groupId: string;
  fromDate: string;
  toDate: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface AiSummarySchedule {
  id: string;
  accountId: string;
  groupId: string;
  enabled: boolean;
  time: string;
  timezone: string;
  prompt: string | null;
  promptProfileId: string | null;
  nextRunDate: string;
  createdAt: number;
  updatedAt: number;
}

export type AiSummaryScheduleRunStatus = 'pending' | 'running' | 'submitted' | 'skipped' | 'cancelled';

export interface AiSummaryScheduleRun {
  id: string;
  runDate: string;
  summaryDate: string;
  status: AiSummaryScheduleRunStatus;
  attempts: number;
  error: string | null;
  job: AiAnalysisJob | null;
}

export interface CreateAiSummaryScheduleInput {
  accountId: string;
  groupId: string;
  time?: string;
  timezone?: string;
  prompt?: string;
  promptProfileId?: string | null;
}

export interface UpdateAiSummaryScheduleInput {
  enabled?: boolean;
  time?: string;
  timezone?: string;
  prompt?: string | null;
  promptProfileId?: string | null;
}

export interface AiJobRequestOptions {
  profileId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  params?: LlmJobParams;
}

export interface AiJobRequest extends AiJobRequestOptions {
  accountId: string;
  groupId: string;
  from: string;
  to: string;
  question?: string;
}

const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffort>([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'max',
]);

const VALID_WIRE_MODES: ReadonlySet<string> = new Set<ReasoningWireMode>([
  'none',
  'openai_effort',
  'deepseek_thinking',
  'anthropic_thinking',
  'gemini_thinking',
  'qwen_thinking',
  'zhipu_thinking',
  'ark_thinking',
]);

const VALID_PROTOCOLS: ReadonlySet<string> = new Set<LlmTransportProtocol>([
  'chat-completions',
  'responses',
  'anthropic-messages',
]);

const PROVIDER_FALLBACK_NAMES: Readonly<Record<string, string>> = {
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  qwen: '通义千问',
  dashscope: '通义千问',
  zhipu: '智谱 AI',
  moonshot: 'Moonshot (Kimi)',
  volcengine: '火山 Ark',
  ark: '火山 Ark',
  minimax: 'MiniMax',
  openrouter: 'OpenRouter',
  siliconflow: '硅基流动',
  opencodego: 'OpenCode Go',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  magpie: 'Magpie',
  custom: 'Custom',
};

export function providerDisplayName(provider: string | null | undefined): string {
  if (!provider) return 'Custom';
  const normalized = provider.trim().toLowerCase();
  return PROVIDER_FALLBACK_NAMES[normalized] ?? provider;
}

function sanitizeSelectableModel(raw: AiSelectableModel): AiSelectableModel {
  const efforts: ReasoningEffort[] = Array.isArray(raw.reasoningEfforts)
    ? raw.reasoningEfforts.filter((e): e is ReasoningEffort => VALID_REASONING_EFFORTS.has(e))
    : [];
  const defaultEffort: ReasoningEffort | null =
    raw.defaultReasoningEffort && VALID_REASONING_EFFORTS.has(raw.defaultReasoningEffort)
      ? raw.defaultReasoningEffort
      : null;
  const wireMode: ReasoningWireMode =
    raw.reasoningWireMode && VALID_WIRE_MODES.has(raw.reasoningWireMode) ? raw.reasoningWireMode : 'none';
  const protocol: LlmTransportProtocol =
    raw.protocol && VALID_PROTOCOLS.has(raw.protocol) ? raw.protocol : 'chat-completions';
  return {
    profileId: raw.profileId || 'default',
    profileName: raw.profileName || providerDisplayName(raw.provider),
    provider: raw.provider || 'custom',
    templateId: raw.templateId ?? null,
    modelId: raw.modelId,
    modelName: raw.modelName || raw.modelId,
    protocol,
    supportsReasoning: Boolean(raw.supportsReasoning && efforts.length > 0),
    reasoningWireMode: wireMode,
    reasoningEfforts: efforts,
    defaultReasoningEffort: defaultEffort,
    supportsVision: Boolean(raw.supportsVision),
    contextWindow: typeof raw.contextWindow === 'number' && raw.contextWindow > 0 ? raw.contextWindow : null,
    isDefault: Boolean(raw.isDefault),
  };
}

/**
 * Returns normalized selectable models from an AiContextResponse.
 * Safely synthesizes a single fallback entry when older backends/mocks omit `availableModels`.
 */
export function normalizeAvailableModels(context: AiContextResponse | null): AiSelectableModel[] {
  if (!context) return [];
  if (Array.isArray(context.availableModels)) {
    return context.availableModels
      .filter((item): item is AiSelectableModel => Boolean(item && item.modelId))
      .map(sanitizeSelectableModel);
  }
  if (context.configured && context.model) {
    return [
      {
        profileId: context.activeProfileId ?? 'default',
        profileName: providerDisplayName(context.provider),
        provider: context.provider || 'custom',
        templateId: null,
        modelId: context.model,
        modelName: context.model,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        reasoningEfforts: [],
        defaultReasoningEffort: null,
        supportsVision: false,
        contextWindow: null,
        isDefault: true,
      },
    ];
  }
  return [];
}

function cleanParams(params?: LlmJobParams): LlmJobParams | undefined {
  if (!params) return undefined;
  const cleaned: LlmJobParams = {};
  if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) {
    cleaned.temperature = Math.min(2, Math.max(0, Math.round(params.temperature * 10) / 10));
  }
  if (typeof params.maxTokens === 'number' && Number.isFinite(params.maxTokens)) {
    cleaned.maxTokens = Math.min(384000, Math.max(128, Math.round(params.maxTokens)));
  }
  return cleaned.temperature !== undefined || cleaned.maxTokens !== undefined ? cleaned : undefined;
}

function bodyFor(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  question?: string,
  options?: AiJobRequestOptions,
): AiJobRequest {
  const params = cleanParams(options?.params);
  return {
    accountId,
    groupId,
    from,
    to,
    ...(question === undefined ? {} : { question }),
    ...(options?.profileId ? { profileId: options.profileId } : {}),
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(params ? { params } : {}),
  };
}

export async function getAiContext(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
): Promise<AiContextResponse> {
  return fetchJson<AiContextResponse>('/api/ui/ai/context', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to)),
  });
}

export function summarizeUnread(accountId: string, groupId: string): Promise<AiAnalysisJob> {
  return fetchJson<AiAnalysisJob>(
    `/api/ui/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}/unread-summary`,
    { method: 'POST' },
  );
}

export async function summarizeMessages(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  options?: AiJobRequestOptions,
): Promise<AiAnalysisJob> {
  return fetchJson<AiAnalysisJob>('/api/ui/ai/summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to, undefined, options)),
  });
}

export async function askAboutMessages(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  question: string,
  options?: AiJobRequestOptions,
): Promise<AiAnalysisJob> {
  return fetchJson<AiAnalysisJob>('/api/ui/ai/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to, question, options)),
  });
}

export async function getAiAnalysisJob(id: string, unread = false): Promise<AiAnalysisJob> {
  const route: 'jobs' | 'unread-summaries' = unread ? 'unread-summaries' : 'jobs';
  return fetchJson<AiAnalysisJob>(`/api/ui/ai/${route}/${encodeURIComponent(id)}`);
}

export async function listAdminAiAnalysisJobs(opts: {
  kind?: AiAnalysisJobKind;
  status?: AiAnalysisJobStatus;
  limit: number;
  offset: number;
}): Promise<{ jobs: AiAnalysisJobLogRow[]; total: number }> {
  const params: URLSearchParams = new URLSearchParams({
    limit: String(opts.limit),
    offset: String(opts.offset),
  });
  if (opts.kind) params.set('kind', opts.kind);
  if (opts.status) params.set('status', opts.status);
  return fetchJson<{ jobs: AiAnalysisJobLogRow[]; total: number }>(`/api/admin/ai-jobs?${params.toString()}`);
}

export async function createAiSummarySchedule(
  input: CreateAiSummaryScheduleInput,
): Promise<AiSummarySchedule> {
  return fetchJson<AiSummarySchedule>('/api/ui/ai/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function listAiSummarySchedules(
  accountId: string,
  groupId: string,
): Promise<AiSummarySchedule[]> {
  const query: URLSearchParams = new URLSearchParams({ accountId, groupId });
  const response = await fetchJson<{ schedules: AiSummarySchedule[] }>(
    `/api/ui/ai/schedules?${query.toString()}`,
  );
  return response.schedules;
}

export async function listAiPromptProfiles(): Promise<AiPromptProfile[]> {
  return (await fetchJson<{ profiles: AiPromptProfile[] }>('/api/ui/ai/prompt-profiles')).profiles;
}
export async function createAiPromptProfile(input: {
  name: string;
  promptOverlay: string;
  isDefault?: boolean;
}): Promise<AiPromptProfile> {
  return fetchJson<AiPromptProfile>('/api/ui/ai/prompt-profiles', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}
export async function updateAiPromptProfile(
  id: string,
  input: { name?: string; promptOverlay?: string; isDefault?: boolean },
): Promise<AiPromptProfile> {
  return fetchJson<AiPromptProfile>(`/api/ui/ai/prompt-profiles/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}
export async function deleteAiPromptProfile(id: string): Promise<void> {
  await fetchVoid(`/api/ui/ai/prompt-profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function updateAiSummarySchedule(
  id: string,
  input: UpdateAiSummaryScheduleInput,
): Promise<AiSummarySchedule> {
  return fetchJson<AiSummarySchedule>(`/api/ui/ai/schedules/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function triggerAiSummarySchedule(id: string): Promise<AiSummaryScheduleRun> {
  return fetchJson<AiSummaryScheduleRun>(`/api/ui/ai/schedules/${encodeURIComponent(id)}/trigger`, {
    method: 'POST',
  });
}

export async function deleteAiSummarySchedule(id: string): Promise<void> {
  await fetchVoid(`/api/ui/ai/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function listAiSummaryScheduleRuns(id: string, limit = 5): Promise<AiSummaryScheduleRun[]> {
  const response = await fetchJson<{ runs: AiSummaryScheduleRun[] }>(
    `/api/ui/ai/schedules/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`,
  );
  return response.runs;
}

export async function listAiHistory(query: AiHistoryQuery = {}): Promise<AiHistoryListResponse> {
  const params = new URLSearchParams();
  if (query.accountId) params.set('accountId', query.accountId);
  if (query.groupId) params.set('groupId', query.groupId);
  if (query.kind) params.set('kind', query.kind);
  if (query.status) params.set('status', query.status);
  const trimmedQ = query.q?.trim();
  if (trimmedQ) params.set('q', trimmedQ);
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    params.set('limit', String(query.limit));
  }
  if (typeof query.offset === 'number' && Number.isFinite(query.offset) && query.offset > 0) {
    params.set('offset', String(query.offset));
  }
  const qs = params.toString();
  return fetchJson<AiHistoryListResponse>(qs ? `/api/ui/ai/history?${qs}` : '/api/ui/ai/history');
}

export async function getAiHistoryDetail(id: string): Promise<AiHistoryDetail> {
  return fetchJson<AiHistoryDetail>(`/api/ui/ai/history/${encodeURIComponent(id)}`);
}

export async function deleteAiHistory(id: string): Promise<void> {
  await fetchVoid(`/api/ui/ai/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
