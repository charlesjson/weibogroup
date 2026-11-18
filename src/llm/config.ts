import type { LlmTransportProtocol } from './protocol.js';
export type { LlmTransportProtocol } from './protocol.js';

export const LLM_PROVIDERS = ['openai', 'deepseek', 'volcengine', 'opencodego', 'custom'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];
export type LlmReasoningEffort = 'low' | 'medium' | 'high';

export interface LlmProviderPreset {
  baseUrl: string;
  model: string;
  protocol: LlmTransportProtocol;
  apiKeyEnv: string;
  apiKeyAliases?: readonly string[];
}

/** Bootstrap defaults for every supported provider; live profiles are persisted in the database. */
export const LLM_PROVIDER_PRESETS: Readonly<Record<LlmProvider, LlmProviderPreset>> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    protocol: 'responses',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-v4-flash',
    protocol: 'responses',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  volcengine: {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    model: 'ark-code-latest',
    protocol: 'chat-completions',
    apiKeyEnv: 'ARK_API_KEY',
    apiKeyAliases: ['VOLCENGINE_API_KEY'],
  },
  opencodego: {
    // OpenCode Go exposes all documented model protocols below one /v1 service;
    // the selected profile stores the explicit protocol for each model.
    baseUrl: 'https://opencode.ai/zen/go/v1',
    model: 'deepseek-v4-flash',
    protocol: 'chat-completions',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
  },
  custom: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    protocol: 'chat-completions',
    apiKeyEnv: 'LLM_API_KEY',
  },
};

export function isLlmProvider(value: unknown): value is LlmProvider {
  return typeof value === 'string' && (LLM_PROVIDERS as readonly string[]).includes(value);
}

/** Normalize user-facing provider aliases to the canonical stored provider ID. */
export function normalizeLlmProvider(value: unknown): LlmProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized: string = value.trim().toLowerCase();
  if (normalized === 'opencode-go') return 'opencodego';
  return isLlmProvider(normalized) ? normalized : undefined;
}

export function isLlmReasoningEffort(value: unknown): value is LlmReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high';
}

export function resolveLlmProviderApiKey(preset: LlmProviderPreset): string | undefined {
  const environmentNames: readonly string[] = [preset.apiKeyEnv, ...(preset.apiKeyAliases ?? [])];
  for (let environmentIndex: number = 0; environmentIndex < environmentNames.length; environmentIndex += 1) {
    const environmentName: string = environmentNames[environmentIndex]!;
    const value: string | undefined = process.env[environmentName]?.trim();
    if (value) return value;
  }
  return undefined;
}

export interface LlmConfig {
  enabled: boolean;
  provider: LlmProvider;
  /** Explicit wire protocol selected for this provider profile. */
  protocol: LlmTransportProtocol;
  /** Provider service base URL. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Optional reasoning intensity; currently emitted only for Responses API models. */
  effort?: LlmReasoningEffort;
  maxMessages: number;
  maxInputCharacters: number;
  maxOutputTokens: number;
  requestsPerWindow: number;
  rateLimitWindowSeconds: number;
  maxConcurrentRequests: number;
  /** Maximum time allowed for an LLM request, including streamed body reads. */
  requestTimeoutMs: number;
  /** Maximum bytes buffered from one provider response. */
  maxResponseBytes: number;
  /** Maximum queued or running analysis jobs retained for one application user. */
  maxQueuedJobsPerUser: number;
}

export const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 60_000 as const;
export const DEFAULT_LLM_MAX_RESPONSE_BYTES = 2_097_152 as const;
export const DEFAULT_LLM_MAX_QUEUED_JOBS_PER_USER = 8 as const;

/**
 * Provider-independent LLM budget definitions and model presets.
 *
 * Keep defaults, validation ceilings, and recognized model budgets together so
 * runtime paths cannot drift into separate context-limit tables.
 */
export const LLM_BUDGET_LIMITS = {
  inputCharacters: {
    minimum: 1_000,
    default: 1_050_000,
    maximum: 1_050_000,
  },
  outputTokens: {
    minimum: 128,
    default: 384_000,
    maximum: 384_000,
  },
} as const;

/** Budget used when a model has no known provider preset. */
export const LLM_UNKNOWN_MODEL_BUDGET = {
  maxInputCharacters: 1_000_000,
  maxOutputTokens: 100_000,
} as const;

/**
 * Model context/output budgets used by the analysis runtime.
 *
 * `maxInputCharacters` deliberately keeps the existing serialized-character
 * accounting used by ConversationAiService. It is a conservative input
 * budget, not a tokenizer-derived context-window measurement.
 */
export interface LlmModelBudget {
  maxInputCharacters: number;
  maxOutputTokens: number;
}

export interface LlmModelBudgetPreset extends LlmModelBudget {
  totalContext: number;
  protocol: LlmTransportProtocol;
}

/** Canonical model budgets with the wire protocol documented for each family. */
export const LLM_MODEL_BUDGET_PRESETS = {
  'gpt-4o-mini': {
    totalContext: 128_000,
    // Character accounting is deliberately below the token context limit,
    // leaving room for Chinese text, framing, and the maximum output.
    maxInputCharacters: 64_000,
    maxOutputTokens: 16_384,
    protocol: 'responses',
  },
  'deepseek-v4': {
    totalContext: 1_000_000,
    maxInputCharacters: 1_000_000,
    maxOutputTokens: 384_000,
    protocol: 'chat-completions',
  },
  'deepseek-v4-flash': {
    totalContext: 1_000_000,
    maxInputCharacters: 1_000_000,
    maxOutputTokens: 384_000,
    protocol: 'responses',
  },
  'deepseek-v4-pro': {
    totalContext: 1_000_000,
    maxInputCharacters: 1_000_000,
    maxOutputTokens: 384_000,
    protocol: 'responses',
  },
  'gpt-5.6-luna': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
    protocol: 'responses',
  },
  'gpt-5.6-terra': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
    protocol: 'responses',
  },
  'gpt-5.6-sol': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
    protocol: 'responses',
  },
} as const satisfies Readonly<Record<string, LlmModelBudgetPreset>>;

export type LlmModelPresetId = keyof typeof LLM_MODEL_BUDGET_PRESETS;

/** Remove provider decoration and normalize model IDs before family matching. */
export function normalizeLlmModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^opencode-go\//u, '');
}

/** Resolve a model ID to a canonical budget-family key, or undefined when unknown. */
export function parseLlmModelId(model: string): LlmModelPresetId | undefined {
  const normalized: string = normalizeLlmModelId(model);
  if (/^gpt-4o-mini(?:-\d{4}-\d{2}-\d{2})?$/u.test(normalized)) return 'gpt-4o-mini';
  if (/^deepseek-v4-flash(?:[-_.]|$)/u.test(normalized)) return 'deepseek-v4-flash';
  if (/^deepseek-v4-pro(?:[-_.]|$)/u.test(normalized)) return 'deepseek-v4-pro';
  if (/^deepseek-v4(?:[-_.]|$)/u.test(normalized)) return 'deepseek-v4';
  if (normalized === 'gpt-5.6-luna') return 'gpt-5.6-luna';
  if (normalized === 'gpt-5.6-terra') return 'gpt-5.6-terra';
  if (normalized === 'gpt-5.6-sol') return 'gpt-5.6-sol';
  return undefined;
}

/** Resolve a known model's declared protocol; unknown models remain explicit-only. */
export function resolveLlmModelProtocol(model: string): LlmTransportProtocol | undefined {
  const presetId: LlmModelPresetId | undefined = parseLlmModelId(model);
  return presetId ? LLM_MODEL_BUDGET_PRESETS[presetId].protocol : undefined;
}

/** Return the model preset, or the configured unknown-model budget. */
export function resolveLlmModelBudget(model: string): LlmModelBudget {
  const presetId: LlmModelPresetId | undefined = parseLlmModelId(model);
  if (presetId) {
    const preset: LlmModelBudgetPreset = LLM_MODEL_BUDGET_PRESETS[presetId];
    return {
      maxInputCharacters: preset.maxInputCharacters,
      maxOutputTokens: preset.maxOutputTokens,
    };
  }
  return {
    maxInputCharacters: LLM_UNKNOWN_MODEL_BUDGET.maxInputCharacters,
    maxOutputTokens: LLM_UNKNOWN_MODEL_BUDGET.maxOutputTokens,
  };
}

export interface LlmBudgetCeiling {
  maxInputCharacters: number;
  maxOutputTokens: number;
}

/**
 * Resolve the active model budget. Known model presets are authoritative;
 * configured values are the explicit budget for custom/unknown models.
 */
export function resolveEffectiveLlmBudget(model: string, ceiling: LlmBudgetCeiling): LlmModelBudget {
  if (parseLlmModelId(model)) return resolveLlmModelBudget(model);
  return {
    maxInputCharacters: ceiling.maxInputCharacters,
    maxOutputTokens: ceiling.maxOutputTokens,
  };
}

export interface LlmAnalysisOutputBudgets {
  requestTokens: number;
  mapTokens: number;
}

/** Use the active model budget for every analysis stage. */
export function resolveLlmAnalysisOutputBudgets(maxOutputTokens: number): LlmAnalysisOutputBudgets {
  return {
    requestTokens: maxOutputTokens,
    mapTokens: maxOutputTokens,
  };
}
