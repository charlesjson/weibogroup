import { fetchJson } from '../utils/api';

export const LLM_PROVIDERS = ['openai', 'deepseek', 'volcengine', 'custom'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export interface LlmProfileResponse {
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
}

export type LlmProfiles = Record<LlmProvider, LlmProfileResponse>;

export interface LlmSettingsResponse {
  enabled: boolean;
  provider: LlmProvider;
  baseUrl: string;
  model: string;
  profiles: LlmProfiles;
  updatedAt: number;
}

export interface UpdateLlmSettingsInput {
  enabled?: boolean;
  provider?: LlmProvider;
  baseUrl?: string;
  model?: string;
  apiKey?: string | null;
}

export async function getLlmSettings(): Promise<LlmSettingsResponse> {
  return fetchJson<LlmSettingsResponse>('/api/admin/llm-settings');
}

export async function updateLlmSettings(input: UpdateLlmSettingsInput): Promise<LlmSettingsResponse> {
  return fetchJson<LlmSettingsResponse>('/api/admin/llm-settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}
