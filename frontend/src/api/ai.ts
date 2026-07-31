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
}

export interface AiCompletionResponse {
  content: string;
  messageCount: number;
  sampledMessageCount: number;
  usedMessageCount: number;
  truncated: boolean;
  model: string;
}

interface AiRequestBody {
  accountId: string;
  groupId: string;
  from: string;
  to: string;
  provider?: AiProvider;
  question?: string;
}

function bodyFor(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  provider?: AiProvider,
  question?: string,
): AiRequestBody {
  return {
    accountId,
    groupId,
    from,
    to,
    ...(provider === undefined ? {} : { provider }),
    ...(question === undefined ? {} : { question }),
  };
}

export async function getAiContext(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  provider?: AiProvider,
): Promise<AiContextResponse> {
  return fetchJson<AiContextResponse>('/api/ui/ai/context', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to, provider)),
  });
}

export async function summarizeMessages(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  provider?: AiProvider,
): Promise<AiCompletionResponse> {
  return fetchJson<AiCompletionResponse>('/api/ui/ai/summary', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to, provider)),
  });
}

export async function askAboutMessages(
  accountId: string,
  groupId: string,
  from: string,
  to: string,
  question: string,
  provider?: AiProvider,
): Promise<AiCompletionResponse> {
  return fetchJson<AiCompletionResponse>('/api/ui/ai/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(accountId, groupId, from, to, provider, question)),
  });
}
