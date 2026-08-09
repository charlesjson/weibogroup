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

/** Compatibility budget used when a model has no known provider preset. */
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
}

/** Canonical model-family budgets. Variants resolve to their family key. */
export const LLM_MODEL_BUDGET_PRESETS = {
  'deepseek-v4': {
    totalContext: 1_000_000,
    maxInputCharacters: 616_000,
    maxOutputTokens: 384_000,
  },
  'gpt-5.6-luna': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
  },
  'gpt-5.6-terra': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
  },
  'gpt-5.6-sol': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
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
  if (/^deepseek-v4(?:[-_.]|$)/u.test(normalized)) return 'deepseek-v4';
  if (normalized === 'gpt-5.6-luna') return 'gpt-5.6-luna';
  if (normalized === 'gpt-5.6-terra') return 'gpt-5.6-terra';
  if (normalized === 'gpt-5.6-sol') return 'gpt-5.6-sol';
  return undefined;
}

/** Return the model preset, or the legacy safe default for unknown models. */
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
 * configured values are the compatibility fallback for custom/unknown models.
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

export const LLM_ANALYSIS_STAGE_TARGETS = {
  mapOutputTokens: {
    standard: 2_000,
    reasoning: 4_000,
  },
} as const;

export interface LlmAnalysisOutputBudgets {
  requestTokens: number;
  mapTokens: number;
}

/** Derive per-stage targets without ever exceeding the configured maximum. */
export function resolveLlmAnalysisOutputBudgets(
  maxOutputTokens: number,
  reasoningModel: boolean,
): LlmAnalysisOutputBudgets {
  return {
    requestTokens: maxOutputTokens,
    mapTokens: Math.min(
      maxOutputTokens,
      reasoningModel
        ? LLM_ANALYSIS_STAGE_TARGETS.mapOutputTokens.reasoning
        : LLM_ANALYSIS_STAGE_TARGETS.mapOutputTokens.standard,
    ),
  };
}
