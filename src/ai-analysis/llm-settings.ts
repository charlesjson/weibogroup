import { resolveEffectiveLlmBudget, type LlmConfig } from '../llm/config.js';
import type { LlmSettingsRepo, LlmSavedProfile } from '../db/repo/llm-settings.js';
import type { LlmProviderProfileRecord } from '../db/schema.js';

export interface LlmSettingsContext {
  config: { llm: LlmConfig };
  db: { llmSettings: Pick<LlmSettingsRepo, 'ensure' | 'getSavedProfile'> };
}

export interface ResolvedLlmConfig extends LlmConfig {
  configured: boolean;
}

export async function resolveLlmConfig(context: LlmSettingsContext): Promise<ResolvedLlmConfig> {
  const stored: Awaited<ReturnType<typeof context.db.llmSettings.ensure>> =
    await context.db.llmSettings.ensure(context.config.llm);
  const activeSavedProfile: LlmSavedProfile | undefined = stored.activeProfileId
    ? await context.db.llmSettings.getSavedProfile(stored.activeProfileId)
    : undefined;
  const provider: 'openai' | 'deepseek' | 'volcengine' | 'opencodego' | 'custom' =
    activeSavedProfile?.provider ?? stored.provider;
  const profile: LlmProviderProfileRecord = activeSavedProfile ?? stored.profiles[provider];
  const effectiveBudget: ReturnType<typeof resolveEffectiveLlmBudget> = resolveEffectiveLlmBudget(
    profile.model,
    context.config.llm,
  );
  return {
    ...context.config.llm,
    enabled: stored.enabled,
    provider,
    baseUrl: profile.baseUrl,
    protocol: profile.protocol,
    model: profile.model,
    apiKey: profile.apiKey,
    maxInputCharacters: effectiveBudget.maxInputCharacters,
    maxOutputTokens: effectiveBudget.maxOutputTokens,
    configured: Boolean(profile.apiKey),
  };
}
