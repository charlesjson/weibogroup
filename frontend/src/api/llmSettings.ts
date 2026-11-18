import { fetchJson } from '../utils/api';

// These literals are typed API-boundary mirrors of the backend LLM catalog;
// frontend and backend are built as separate bundles and share the contract,
// not runtime modules.
export const LLM_PROVIDERS = ['openai', 'deepseek', 'volcengine', 'opencodego', 'custom'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];
export const LLM_PROTOCOLS = ['chat-completions', 'responses', 'anthropic-messages'] as const;
export type LlmTransportProtocol = (typeof LLM_PROTOCOLS)[number];

export interface LlmProfileResponse {
  baseUrl: string;
  model: string;
  protocol: LlmTransportProtocol;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
}

export type LlmProfiles = Record<LlmProvider, LlmProfileResponse>;

export interface LlmSettingsResponse {
  enabled: boolean;
  provider: LlmProvider;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  profiles: LlmProfiles;
  savedProfiles: LlmSavedProfile[];
  updatedAt: number;
}

export interface LlmSavedProfile {
  id: string;
  name: string;
  provider: LlmProvider;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  isActive: boolean;
}

export interface UpdateLlmSettingsInput {
  enabled?: boolean;
  provider?: LlmProvider;
  protocol?: LlmTransportProtocol;
  baseUrl?: string;
  model?: string;
  apiKey?: string | null;
}

export interface CreateLlmSavedProfileInput {
  name: string;
  provider: LlmProvider;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  profileId?: string;
  activate?: boolean;
}

export interface ListLlmModelsInput {
  provider?: LlmProvider;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKey?: string;
  profileId?: string;
}

export interface TestLlmConnectionInput extends ListLlmModelsInput {
  model: string;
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

export async function createLlmSavedProfile(input: CreateLlmSavedProfileInput): Promise<LlmSettingsResponse> {
  return fetchJson<LlmSettingsResponse>('/api/admin/llm-settings/profiles', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function activateLlmSavedProfile(id: string): Promise<LlmSettingsResponse> {
  return fetchJson<LlmSettingsResponse>(
    `/api/admin/llm-settings/profiles/${encodeURIComponent(id)}/activate`,
    { method: 'POST' },
  );
}

export async function deleteLlmSavedProfile(id: string): Promise<LlmSettingsResponse> {
  return fetchJson<LlmSettingsResponse>(`/api/admin/llm-settings/profiles/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function listLlmModels(input: ListLlmModelsInput): Promise<string[]> {
  const response = await fetchJson<{ models: string[] }>('/api/admin/llm-settings/models', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return response.models;
}

export async function testLlmConnection(input: TestLlmConnectionInput): Promise<void> {
  await fetchJson<{ ok: boolean; model: string }>('/api/admin/llm-settings/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}
