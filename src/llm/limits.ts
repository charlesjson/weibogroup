import type { LlmTransportProtocol } from './protocol.js';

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
    protocol: 'chat-completions',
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
  return model.trim().toLowerCase().replace(/^opencode-go\//u, '');
}

/** Resolve a model ID to a canonical budget-family key, or undefined when unknown. */
export function parseLlmModelId(model: string): LlmModelPresetId | undefined {
  const normalized: string = normalizeLlmModelId(model);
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
export function resolveEffectiveLlmBudget(
  model: string,
  ceiling: LlmBudgetCeiling,
): LlmModelBudget {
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
export function resolveLlmAnalysisOutputBudgets(
  maxOutputTokens: number,
): LlmAnalysisOutputBudgets {
  return {
    requestTokens: maxOutputTokens,
    mapTokens: maxOutputTokens,
  };
}
