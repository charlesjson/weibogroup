import { fetchJson } from '../utils/api';
import {
  FALLBACK_PROVIDER_TEMPLATES,
  cloneModelConfig,
  findProviderTemplate,
  inferModelCapabilities,
} from '../admin/llm/helpers';

// These literals are typed API-boundary mirrors of the backend LLM catalog;
// frontend and backend are built as separate bundles and share the contract,
// not runtime modules.
export const LLM_PROVIDERS = ['openai', 'deepseek', 'volcengine', 'opencodego', 'custom'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];
export type LlmProviderId = string;

export const LLM_PROTOCOLS = ['chat-completions', 'responses', 'anthropic-messages'] as const;
export type LlmTransportProtocol = (typeof LLM_PROTOCOLS)[number];

export const REASONING_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const REASONING_WIRE_MODES = [
  'none',
  'openai_effort',
  'deepseek_thinking',
  'anthropic_thinking',
  'gemini_thinking',
  'qwen_thinking',
  'zhipu_thinking',
  'ark_thinking',
] as const;
export type ReasoningWireMode = (typeof REASONING_WIRE_MODES)[number];

export const PROVIDER_TEMPLATE_CATEGORIES = ['china', 'global', 'router', 'local'] as const;
export type ProviderTemplateCategory = (typeof PROVIDER_TEMPLATE_CATEGORIES)[number];

export interface LlmModelConfig {
  id: string;
  name?: string;
  enabled: boolean;
  protocol?: LlmTransportProtocol;
  supportsReasoning?: boolean;
  reasoningWireMode?: ReasoningWireMode;
  reasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
  supportsVision?: boolean;
  contextWindow?: number;
}

export interface LlmProviderTemplate {
  id: string;
  provider: string;
  name: string;
  nameEn: string;
  category: ProviderTemplateCategory;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKeyRequired: boolean;
  apiKeyPlaceholder?: string;
  docsUrl?: string;
  badgeColor?: string;
  description: string;
  descriptionEn: string;
  defaultModels: LlmModelConfig[];
}

export interface LlmProfileResponse {
  baseUrl: string;
  model: string;
  protocol: LlmTransportProtocol;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
}

export type LlmProfiles = Record<LlmProvider, LlmProfileResponse>;

export interface LlmSavedProfile {
  id: string;
  name: string;
  provider: LlmProviderId;
  templateId: string | null;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  enabled: boolean;
  models: LlmModelConfig[];
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  isActive: boolean;
}

export interface LlmSettingsResponse {
  enabled: boolean;
  provider: LlmProviderId;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  profiles: LlmProfiles;
  savedProfiles: LlmSavedProfile[];
  providerTemplates: LlmProviderTemplate[];
  updatedAt: number;
}

export interface UpdateLlmSettingsInput {
  enabled?: boolean;
  provider?: LlmProviderId;
  protocol?: LlmTransportProtocol;
  baseUrl?: string;
  model?: string;
  apiKey?: string | null;
}

export interface CreateLlmSavedProfileInput {
  name: string;
  provider: LlmProviderId;
  templateId?: string | null;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  enabled?: boolean;
  models?: LlmModelConfig[];
  apiKey?: string;
  profileId?: string;
  activate?: boolean;
}

export type SaveLlmProfileInput = CreateLlmSavedProfileInput;

export interface ListLlmModelsInput {
  provider?: LlmProviderId;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKey?: string;
  profileId?: string;
}

export interface FetchLlmModelsResponse {
  models: string[];
  modelDetails: LlmModelConfig[];
}

export interface TestLlmConnectionInput extends ListLlmModelsInput {
  model: string;
}

export interface TestLlmConnectionResponse {
  ok: boolean;
  model: string;
  latencyMs?: number;
}

type RawSavedProfile = Omit<LlmSavedProfile, 'templateId' | 'enabled' | 'models'> & {
  templateId?: string | null;
  enabled?: boolean;
  models?: LlmModelConfig[];
};

type RawLlmSettingsResponse = Omit<LlmSettingsResponse, 'savedProfiles' | 'providerTemplates' | 'updatedAt'> & {
  savedProfiles?: RawSavedProfile[];
  providerTemplates?: LlmProviderTemplate[];
  updatedAt?: number;
};

function normalizeSavedProfile(
  raw: RawSavedProfile,
  templates: readonly LlmProviderTemplate[],
): LlmSavedProfile {
  const matchedTemplate = findProviderTemplate(templates, raw.templateId, raw.provider);
  const templateId = raw.templateId !== undefined ? raw.templateId : (matchedTemplate?.id ?? null);
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;

  let models: LlmModelConfig[] = [];
  if (Array.isArray(raw.models) && raw.models.length > 0) {
    models = raw.models.map((item) => cloneModelConfig(item));
  } else if (raw.model && raw.model.trim()) {
    models = [inferModelCapabilities(raw.provider, raw.model, raw.protocol, templates)];
  }

  return {
    id: raw.id,
    name: raw.name,
    provider: raw.provider,
    templateId,
    protocol: raw.protocol,
    baseUrl: raw.baseUrl,
    model: raw.model,
    enabled,
    models,
    apiKeyConfigured: Boolean(raw.apiKeyConfigured),
    apiKeyHint: raw.apiKeyHint ?? null,
    isActive: Boolean(raw.isActive),
  };
}

export function normalizeLlmSettingsResponse(raw: RawLlmSettingsResponse): LlmSettingsResponse {
  const providerTemplates: LlmProviderTemplate[] =
    Array.isArray(raw.providerTemplates) && raw.providerTemplates.length > 0
      ? raw.providerTemplates
      : [...FALLBACK_PROVIDER_TEMPLATES];
  const savedProfiles: LlmSavedProfile[] = Array.isArray(raw.savedProfiles)
    ? raw.savedProfiles.map((item) => normalizeSavedProfile(item, providerTemplates))
    : [];

  return {
    enabled: Boolean(raw.enabled),
    provider: raw.provider ?? 'openai',
    protocol: raw.protocol ?? 'chat-completions',
    baseUrl: raw.baseUrl ?? '',
    model: raw.model ?? '',
    profiles: raw.profiles,
    savedProfiles,
    providerTemplates,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

export async function getLlmSettings(): Promise<LlmSettingsResponse> {
  const raw = await fetchJson<RawLlmSettingsResponse>('/api/admin/llm-settings');
  return normalizeLlmSettingsResponse(raw);
}

export async function updateLlmSettings(input: UpdateLlmSettingsInput): Promise<LlmSettingsResponse> {
  const raw = await fetchJson<RawLlmSettingsResponse>('/api/admin/llm-settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return normalizeLlmSettingsResponse(raw);
}

export async function createLlmSavedProfile(input: CreateLlmSavedProfileInput): Promise<LlmSettingsResponse> {
  const raw = await fetchJson<RawLlmSettingsResponse>('/api/admin/llm-settings/profiles', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return normalizeLlmSettingsResponse(raw);
}

export const saveLlmProfile = createLlmSavedProfile;

export async function activateLlmSavedProfile(
  id: string,
  model?: string,
): Promise<LlmSettingsResponse> {
  const trimmedModel = model?.trim();
  const init: RequestInit = trimmedModel
    ? {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: trimmedModel }),
      }
    : { method: 'POST' };
  const raw = await fetchJson<RawLlmSettingsResponse>(
    `/api/admin/llm-settings/profiles/${encodeURIComponent(id)}/activate`,
    init,
  );
  return normalizeLlmSettingsResponse(raw);
}

export const activateLlmProfile = activateLlmSavedProfile;

export async function deleteLlmSavedProfile(id: string): Promise<LlmSettingsResponse> {
  const raw = await fetchJson<RawLlmSettingsResponse>(
    `/api/admin/llm-settings/profiles/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return normalizeLlmSettingsResponse(raw);
}

export async function fetchLlmModels(input: ListLlmModelsInput): Promise<FetchLlmModelsResponse> {
  const response = await fetchJson<{ models?: string[]; modelDetails?: LlmModelConfig[] }>(
    '/api/admin/llm-settings/models',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
  const models: string[] = Array.isArray(response.models) ? response.models : [];
  const modelDetails: LlmModelConfig[] =
    Array.isArray(response.modelDetails) && response.modelDetails.length > 0
      ? response.modelDetails.map((item) => cloneModelConfig(item))
      : models.map((id) => inferModelCapabilities(input.provider ?? 'custom', id, input.protocol));
  return { models, modelDetails };
}

export async function listLlmModels(input: ListLlmModelsInput): Promise<string[]> {
  const { models } = await fetchLlmModels(input);
  return models;
}

export async function testLlmConnection(input: TestLlmConnectionInput): Promise<TestLlmConnectionResponse> {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const response = await fetchJson<TestLlmConnectionResponse>('/api/admin/llm-settings/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const elapsedMs = Math.max(
    1,
    Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt),
  );
  return {
    ok: Boolean(response.ok),
    model: response.model || input.model,
    latencyMs: typeof response.latencyMs === 'number' ? response.latencyMs : elapsedMs,
  };
}
