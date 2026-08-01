import { fetchJson } from '../utils/api';

export type AiRangeMode = 'day' | 'week' | 'month' | 'quarter' | 'year';
export type AiProvider = 'openai' | 'deepseek' | 'volcengine' | 'custom';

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

export interface AiAnalysisJob extends Omit<AiCompletionResponse, 'content' | 'model'> {
  id: string;
  reused?: boolean;
  kind: AiAnalysisJobKind;
  status: AiAnalysisJobStatus;
  question: string | null;
  content: string | null;
  model: string | null;
  errorCode: string | null;
  processedChunks: number;
  totalChunks: number;
  error: string | null;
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

export async function getAiAnalysisJob(id: string): Promise<AiAnalysisJob> {
  return fetchJson<AiAnalysisJob>(`/api/ui/ai/jobs/${encodeURIComponent(id)}`);
}
