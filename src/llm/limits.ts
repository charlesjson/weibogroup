/**
 * Provider-independent LLM budgets.
 *
 * Keep defaults and validation ceilings together so every configured model
 * receives the same limits and downstream services never invent a second cap.
 */
export const LLM_BUDGET_LIMITS = {
  inputCharacters: {
    minimum: 1_000,
    default: 1_000_000,
    maximum: 1_000_000,
  },
  outputTokens: {
    minimum: 128,
    default: 100_000,
    maximum: 100_000,
  },
} as const;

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
