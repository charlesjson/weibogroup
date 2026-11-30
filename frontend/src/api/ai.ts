import { fetchJson, fetchVoid } from '../utils/api';

export type AiRangeMode = 'day' | 'week' | 'month' | 'quarter' | 'year';
export type AiProvider = 'openai' | 'deepseek' | 'volcengine' | 'opencodego' | 'custom';

export interface AiContextResponse {
  enabled: boolean;
  provider: AiProvider;
  baseUrl: string;
  configured: boolean;
  model: string;
  groupName: string;
  from: string;
  to: string;
  messageCount: number;
  sampledMessageCount: number;
  truncated: boolean;
  openGapCount: number;
}

export interface AiCompletionResponse {
  content: string;
  messageCount: number;
  sampledMessageCount: number;
  usedMessageCount: number;
  truncated: boolean;
  model: string;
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
  errorCode: string | null;
  processedChunks: number;
  totalChunks: number;
  error: string | null;
  promptTemplateId: string;
  promptTemplateVersion: number;
  promptProfileId: string | null;
  promptProfileVersion: number | null;
  promptProfileName: string | null;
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

interface AiRequestBody {
  accountId: string;
  groupId: string;
  from: string;
  to: string;
  question?: string;
}

function bodyFor(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  question?: string,
): AiRequestBody {
  return {
    accountId,
    groupId,
    from,
    to,
    ...(question === undefined ? {} : { question }),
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
): Promise<AiAnalysisJob> {
  return fetchJson<AiAnalysisJob>('/api/ui/ai/summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to)),
  });
}

export async function askAboutMessages(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  question: string,
): Promise<AiAnalysisJob> {
  return fetchJson<AiAnalysisJob>('/api/ui/ai/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to, question)),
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
