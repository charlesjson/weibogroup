import {
  getLlmProviderTemplate,
  inferModelCapabilities,
  isLlmProvider,
  isReasoningEffort,
  resolveEffectiveLlmBudget,
  type LlmConfig,
  type LlmJobParams,
  type LlmModelConfig,
  type LlmProviderId,
  type ReasoningEffort,
  type ReasoningWireMode,
} from '../llm/config.js';
import type { LlmSettingsRepo, LlmSavedProfile, LlmSettingsRecord } from '../db/repo/llm-settings.js';
import type { LlmProviderProfileRecord } from '../db/schema.js';
import type { AiSelectableModel } from '../viewer/contracts/ai.js';

export interface LlmSettingsContext {
  config: { llm: LlmConfig };
  db: {
    llmSettings: Pick<LlmSettingsRepo, 'ensure' | 'getSavedProfile'> &
      Partial<Pick<LlmSettingsRepo, 'listSavedProfiles'>>;
  };
}

export interface LlmConfigOverrides {
  profileId?: string | null;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  params?: LlmJobParams | null;
}

export interface ResolvedLlmConfig extends Omit<LlmConfig, 'provider' | 'effort'> {
  provider: LlmProviderId;
  effort?: ReasoningEffort;
  reasoningWireMode?: ReasoningWireMode;
  temperature?: number;
  profileId?: string | null;
  configured: boolean;
}

export function isTemplateApiKeyOptional(provider?: string | null, templateId?: string | null): boolean {
  const byTemplate = templateId ? getLlmProviderTemplate(templateId) : undefined;
  if (byTemplate) return byTemplate.apiKeyRequired === false;
  const byProvider = provider ? getLlmProviderTemplate(provider) : undefined;
  return byProvider?.apiKeyRequired === false;
}

export function fallbackLegacyProfile(
  stored: LlmSettingsRecord,
  provider: string,
): LlmProviderProfileRecord {
  if (isLlmProvider(provider) && stored.profiles[provider]) {
    return stored.profiles[provider];
  }
  const tpl = getLlmProviderTemplate(provider);
  if (tpl) {
    return {
      baseUrl: tpl.baseUrl,
      model: tpl.defaultModels[0]?.id ?? 'gpt-4o-mini',
      protocol: tpl.protocol,
    };
  }
  return stored.profiles.custom;
}

function buildResolvedConfig(
  context: LlmSettingsContext,
  stored: LlmSettingsRecord,
  targetSavedProfile: LlmSavedProfile | undefined,
  overrides?: LlmConfigOverrides,
): ResolvedLlmConfig {
  const provider: LlmProviderId = targetSavedProfile?.provider ?? stored.provider;
  const baseProfile: LlmProviderProfileRecord =
    targetSavedProfile ?? fallbackLegacyProfile(stored, provider);
  const requestedModel: string | undefined = overrides?.model?.trim() || undefined;
  const modelId: string = requestedModel ?? baseProfile.model;

  const matchedModel: LlmModelConfig | undefined = targetSavedProfile?.models.find(
    (candidate: LlmModelConfig): boolean => candidate.id === modelId,
  );
  const modelMeta: LlmModelConfig =
    matchedModel ?? inferModelCapabilities(provider, modelId, baseProfile.protocol);
  const protocol = modelMeta.protocol ?? baseProfile.protocol;
  const effectiveBudget = resolveEffectiveLlmBudget(modelId, context.config.llm);
  const rawMaxTokens = overrides?.params?.maxTokens;
  const maxOutputTokens: number =
    typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens)
      ? Math.max(128, Math.min(384_000, Math.floor(rawMaxTokens)))
      : effectiveBudget.maxOutputTokens;
  const rawTemperature = overrides?.params?.temperature;
  const temperature: number | undefined =
    typeof rawTemperature === 'number' && Number.isFinite(rawTemperature) ? rawTemperature : undefined;

  const supportsReasoning: boolean = Boolean(modelMeta.supportsReasoning);
  const reasoningWireMode: ReasoningWireMode = supportsReasoning
    ? (modelMeta.reasoningWireMode && modelMeta.reasoningWireMode !== 'none'
        ? modelMeta.reasoningWireMode
        : 'openai_effort')
    : 'none';
  const effort: ReasoningEffort | undefined =
    overrides?.reasoningEffort && isReasoningEffort(overrides.reasoningEffort)
      ? overrides.reasoningEffort
      : supportsReasoning
        ? (modelMeta.defaultReasoningEffort ?? context.config.llm.effort)
        : context.config.llm.effort;

  const configured: boolean =
    Boolean(baseProfile.apiKey?.trim()) ||
    isTemplateApiKeyOptional(provider, targetSavedProfile?.templateId ?? null);

  return {
    ...context.config.llm,
    enabled: stored.enabled,
    provider,
    baseUrl: baseProfile.baseUrl,
    protocol,
    model: modelId,
    apiKey: baseProfile.apiKey,
    effort,
    reasoningWireMode,
    ...(temperature !== undefined ? { temperature } : {}),
    profileId: targetSavedProfile?.id ?? null,
    maxInputCharacters: effectiveBudget.maxInputCharacters,
    maxOutputTokens,
    configured,
  };
}

export async function resolveLlmConfig(
  context: LlmSettingsContext,
  overrides?: LlmConfigOverrides,
): Promise<ResolvedLlmConfig> {
  const stored: LlmSettingsRecord = await context.db.llmSettings.ensure(context.config.llm);
  const requestedProfileId: string | undefined = overrides?.profileId?.trim() || undefined;
  if (requestedProfileId && requestedProfileId !== 'default') {
    const requestedProfile: LlmSavedProfile | undefined =
      await context.db.llmSettings.getSavedProfile(requestedProfileId);
    if (!requestedProfile || !requestedProfile.enabled) {
      const fallback: LlmProviderProfileRecord = fallbackLegacyProfile(stored, stored.provider);
      return {
        ...context.config.llm,
        enabled: stored.enabled,
        provider: stored.provider,
        baseUrl: fallback.baseUrl,
        protocol: fallback.protocol,
        model: overrides?.model?.trim() || fallback.model,
        profileId: requestedProfileId,
        configured: false,
      };
    }
    return buildResolvedConfig(context, stored, requestedProfile, overrides);
  }
  const activeSavedProfile: LlmSavedProfile | undefined = stored.activeProfileId
    ? await context.db.llmSettings.getSavedProfile(stored.activeProfileId)
    : undefined;
  const usableActiveProfile: LlmSavedProfile | undefined =
    activeSavedProfile && activeSavedProfile.enabled !== false ? activeSavedProfile : undefined;
  return buildResolvedConfig(context, stored, usableActiveProfile, overrides);
}

export type ResolvedLlmRequestResult =
  | { ok: true; config: ResolvedLlmConfig }
  | { ok: false; statusCode: number; code: string; error: string };

export async function resolveRequestedLlmConfig(
  context: LlmSettingsContext,
  overrides?: LlmConfigOverrides,
): Promise<ResolvedLlmRequestResult> {
  if (overrides?.reasoningEffort !== undefined && overrides.reasoningEffort !== null) {
    if (!isReasoningEffort(overrides.reasoningEffort)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_LLM_PARAMS',
        error: 'reasoningEffort is invalid',
      };
    }
  }
  if (overrides?.params) {
    const { temperature, maxTokens } = overrides.params;
    if (
      temperature !== undefined &&
      (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)
    ) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_LLM_PARAMS',
        error: 'params.temperature must be between 0 and 2',
      };
    }
    if (
      maxTokens !== undefined &&
      (typeof maxTokens !== 'number' ||
        !Number.isInteger(maxTokens) ||
        maxTokens < 128 ||
        maxTokens > 384_000)
    ) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_LLM_PARAMS',
        error: 'params.maxTokens must be an integer between 128 and 384000',
      };
    }
  }

  const stored: LlmSettingsRecord = await context.db.llmSettings.ensure(context.config.llm);
  const requestedProfileId: string | undefined = overrides?.profileId?.trim() || undefined;
  if (requestedProfileId && requestedProfileId !== 'default') {
    const requestedProfile: LlmSavedProfile | undefined =
      await context.db.llmSettings.getSavedProfile(requestedProfileId);
    if (!requestedProfile || !requestedProfile.enabled) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_LLM_PROFILE',
        error: 'The selected LLM profile was not found or is disabled',
      };
    }
    const requestedModel: string | undefined = overrides?.model?.trim() || undefined;
    if (requestedModel) {
      const matched: LlmModelConfig | undefined = requestedProfile.models.find(
        (item: LlmModelConfig): boolean => item.id === requestedModel,
      );
      if (matched && !matched.enabled) {
        return {
          ok: false,
          statusCode: 400,
          code: 'INVALID_LLM_MODEL',
          error: 'The selected model is disabled for this profile',
        };
      }
    }
    return {
      ok: true,
      config: buildResolvedConfig(context, stored, requestedProfile, overrides),
    };
  }

  const activeSavedProfile: LlmSavedProfile | undefined = stored.activeProfileId
    ? await context.db.llmSettings.getSavedProfile(stored.activeProfileId)
    : undefined;
  const usableActiveProfile: LlmSavedProfile | undefined =
    activeSavedProfile && activeSavedProfile.enabled !== false ? activeSavedProfile : undefined;
  return {
    ok: true,
    config: buildResolvedConfig(context, stored, usableActiveProfile, overrides),
  };
}

export async function listAvailableAiModels(
  context: LlmSettingsContext,
  resolved?: ResolvedLlmConfig,
): Promise<{ activeProfileId: string | null; availableModels: AiSelectableModel[] }> {
  const stored: LlmSettingsRecord = await context.db.llmSettings.ensure(context.config.llm);
  const effective: ResolvedLlmConfig = resolved ?? (await resolveLlmConfig(context));
  const savedProfiles: LlmSavedProfile[] = context.db.llmSettings.listSavedProfiles
    ? await context.db.llmSettings.listSavedProfiles()
    : [];

  const availableModels: AiSelectableModel[] = [];
  for (const profile of savedProfiles) {
    if (!profile.enabled) continue;
    const usable: boolean =
      Boolean(profile.apiKey.trim()) || isTemplateApiKeyOptional(profile.provider, profile.templateId);
    if (!usable) continue;
    const profileModels: readonly LlmModelConfig[] =
      profile.models.length > 0
        ? profile.models
        : [{ ...inferModelCapabilities(profile.provider, profile.model, profile.protocol), enabled: true }];
    for (const model of profileModels) {
      if (!model.enabled) continue;
      const inferred: LlmModelConfig = inferModelCapabilities(
        profile.provider,
        model.id,
        model.protocol ?? profile.protocol,
      );
      const supportsReasoning: boolean = Boolean(model.supportsReasoning);
      const reasoningWireMode: ReasoningWireMode = supportsReasoning
        ? (model.reasoningWireMode && model.reasoningWireMode !== 'none'
            ? model.reasoningWireMode
            : inferred.reasoningWireMode && inferred.reasoningWireMode !== 'none'
              ? inferred.reasoningWireMode
              : 'openai_effort')
        : 'none';
      const reasoningEfforts: ReasoningEffort[] = supportsReasoning
        ? model.reasoningEfforts && model.reasoningEfforts.length > 0
          ? [...model.reasoningEfforts]
          : inferred.reasoningEfforts && inferred.reasoningEfforts.length > 0
            ? [...inferred.reasoningEfforts]
            : ['off', 'low', 'medium', 'high']
        : [];
      const defaultReasoningEffort: ReasoningEffort | null = supportsReasoning
        ? (model.defaultReasoningEffort ?? inferred.defaultReasoningEffort ?? 'medium')
        : null;
      const supportsVision: boolean = Boolean(model.supportsVision);
      const contextWindow: number | null =
        typeof model.contextWindow === 'number' && model.contextWindow > 0 ? model.contextWindow : null;
      availableModels.push({
        profileId: profile.id,
        profileName: profile.name,
        provider: profile.provider,
        templateId: profile.templateId,
        modelId: model.id,
        modelName: model.name?.trim() || model.id,
        protocol: model.protocol ?? profile.protocol,
        supportsReasoning,
        reasoningWireMode,
        reasoningEfforts,
        defaultReasoningEffort,
        supportsVision,
        contextWindow,
        isDefault: stored.activeProfileId === profile.id && model.id === profile.model,
      });
    }
  }

  if (savedProfiles.length === 0 && effective.configured) {
    const inferred: LlmModelConfig = inferModelCapabilities(
      effective.provider,
      effective.model,
      effective.protocol,
    );
    const supportsReasoning: boolean = Boolean(inferred.supportsReasoning);
    const template = getLlmProviderTemplate(effective.provider);
    availableModels.push({
      profileId: 'default',
      profileName: template?.name ?? effective.provider,
      provider: effective.provider,
      templateId: template?.id ?? null,
      modelId: effective.model,
      modelName: inferred.name?.trim() || effective.model,
      protocol: effective.protocol,
      supportsReasoning,
      reasoningWireMode: supportsReasoning
        ? (inferred.reasoningWireMode && inferred.reasoningWireMode !== 'none'
            ? inferred.reasoningWireMode
            : 'openai_effort')
        : 'none',
      reasoningEfforts: supportsReasoning
        ? inferred.reasoningEfforts && inferred.reasoningEfforts.length > 0
          ? [...inferred.reasoningEfforts]
          : ['off', 'low', 'medium', 'high']
        : [],
      defaultReasoningEffort: supportsReasoning ? (inferred.defaultReasoningEffort ?? 'medium') : null,
      supportsVision: Boolean(inferred.supportsVision),
      contextWindow:
        typeof inferred.contextWindow === 'number' && inferred.contextWindow > 0
          ? inferred.contextWindow
          : null,
      isDefault: true,
    });
  }

  return {
    activeProfileId: stored.activeProfileId,
    availableModels,
  };
}
