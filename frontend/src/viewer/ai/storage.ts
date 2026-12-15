import {
  normalizeAvailableModels,
  providerDisplayName,
  type AiContextResponse,
  type AiSelectableModel,
  type ReasoningEffort,
} from '../../api/ai';

export const AI_SELECTION_STORAGE_KEY = 'weibogroup:ai-chat-selection:v1';

export interface SavedAiSelection {
  profileId: string | null;
  modelId: string | null;
  reasoningEffort: ReasoningEffort | null;
  temperature: number | null;
  maxTokens: number | null;
}

export interface ResolvedAiSelection {
  selectedModel: AiSelectableModel | null;
  reasoningEffort: ReasoningEffort | null;
  temperature: number | null;
  maxTokens: number | null;
}

export interface ProviderBadgeMeta {
  label: string;
  color: string;
}

const VALID_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffort>([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'max',
]);

const PROVIDER_COLORS: Readonly<Record<string, string>> = {
  deepseek: '#4d6bfe',
  openai: '#10a37f',
  anthropic: '#d97757',
  gemini: '#4285f4',
  qwen: '#615ced',
  dashscope: '#615ced',
  zhipu: '#3b82f6',
  moonshot: '#1e293b',
  volcengine: '#2563eb',
  ark: '#2563eb',
  minimax: '#e11d48',
  openrouter: '#6366f1',
  siliconflow: '#7c3aed',
  opencodego: '#0ea5e9',
  ollama: '#0f766e',
  lmstudio: '#4f46e5',
  magpie: '#f59e0b',
  custom: '#64748b',
};

export function providerBadgeMeta(provider: string | null | undefined, templateId?: string | null): ProviderBadgeMeta {
  const key = (templateId || provider || 'custom').trim().toLowerCase();
  const fallbackKey = (provider || 'custom').trim().toLowerCase();
  return {
    label: providerDisplayName(templateId || provider),
    color: PROVIDER_COLORS[key] ?? PROVIDER_COLORS[fallbackKey] ?? '#6366f1',
  };
}

export function formatContextWindow(tokens: number | null | undefined): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

export function isReasoningActive(
  model: AiSelectableModel | null,
  effort: ReasoningEffort | null,
): boolean {
  return Boolean(model?.supportsReasoning && effort && effort !== 'off');
}

export function isTemperatureLockedByReasoning(
  model: AiSelectableModel | null,
  effort: ReasoningEffort | null,
): boolean {
  if (!isReasoningActive(model, effort) || !model) return false;
  return (
    model.reasoningWireMode === 'deepseek_thinking' ||
    model.reasoningWireMode === 'anthropic_thinking'
  );
}

function clampTemperature(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const clamped = Math.min(2, Math.max(0, Math.round(value * 10) / 10));
  return clamped;
}

function clampMaxTokens(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < 128 || rounded > 384000) return null;
  return rounded;
}

export function loadSavedSelection(): SavedAiSelection | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(AI_SELECTION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    return {
      profileId: typeof obj.profileId === 'string' && obj.profileId ? obj.profileId : null,
      modelId: typeof obj.modelId === 'string' && obj.modelId ? obj.modelId : null,
      reasoningEffort:
        typeof obj.reasoningEffort === 'string' && VALID_EFFORTS.has(obj.reasoningEffort)
          ? (obj.reasoningEffort as ReasoningEffort)
          : null,
      temperature: clampTemperature(obj.temperature),
      maxTokens: clampMaxTokens(obj.maxTokens),
    };
  } catch {
    return null;
  }
}

export function saveSelection(selection: SavedAiSelection): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(AI_SELECTION_STORAGE_KEY, JSON.stringify(selection));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

/**
 * Clamps a preferred reasoning effort against a model's declared `reasoningEfforts`.
 * Never returns an effort tier unsupported by the model.
 */
export function resolveEffortForModel(
  model: AiSelectableModel | null,
  preferred: ReasoningEffort | null,
): ReasoningEffort | null {
  if (!model || !model.supportsReasoning || model.reasoningEfforts.length === 0) {
    return null;
  }
  if (preferred && model.reasoningEfforts.includes(preferred)) {
    return preferred;
  }
  if (model.defaultReasoningEffort && model.reasoningEfforts.includes(model.defaultReasoningEffort)) {
    return model.defaultReasoningEffort;
  }
  return model.reasoningEfforts[0] ?? null;
}

/**
 * Validates saved `{ profileId, modelId, reasoningEffort, temperature, maxTokens }`
 * against `contextData.availableModels`, falling back to `isDefault` or the first model,
 * and clamping `reasoningEffort` to the chosen model's supported tiers.
 */
export function resolveInitialSelection(
  contextData: AiContextResponse | null,
  saved: SavedAiSelection | null,
): ResolvedAiSelection {
  const models = normalizeAvailableModels(contextData);
  const temperature = saved ? clampTemperature(saved.temperature) : null;
  const maxTokens = saved ? clampMaxTokens(saved.maxTokens) : null;

  if (models.length === 0) {
    return {
      selectedModel: null,
      reasoningEffort: null,
      temperature,
      maxTokens,
    };
  }

  let matched: AiSelectableModel | undefined;
  if (saved?.profileId && saved.modelId) {
    matched = models.find(
      (item) => item.profileId === saved.profileId && item.modelId === saved.modelId,
    );
  }
  if (!matched && saved?.modelId) {
    matched = models.find((item) => item.modelId === saved.modelId);
  }
  if (!matched) {
    matched = models.find((item) => item.isDefault) ?? models[0];
  }

  const selectedModel = matched ?? null;
  const reasoningEffort = resolveEffortForModel(selectedModel, saved?.reasoningEffort ?? null);

  return {
    selectedModel,
    reasoningEffort,
    temperature,
    maxTokens,
  };
}
