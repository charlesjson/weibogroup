import { eq } from 'drizzle-orm';
import type { LlmConfig, LlmProvider } from '../../config.js';
import { LLM_PROVIDER_PRESETS, resolveLlmProviderApiKey } from '../../config.js';
import {
  llmSettings,
  type LlmProviderProfileRecord,
  type LlmProviderProfilesJson,
} from '../schema.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../schema.js';

const LLM_SETTINGS_ID: number = 1;
const LLM_PROVIDERS: readonly LlmProvider[] = ['openai', 'deepseek', 'volcengine', 'custom'];

export type LlmProviderProfile = LlmProviderProfileRecord;
export type LlmProviderProfiles = Record<LlmProvider, LlmProviderProfile>;

export interface LlmSettingsRecord {
  enabled: boolean;
  provider: LlmProvider;
  profiles: LlmProviderProfiles;
  updatedAt: number;
}

export interface LlmSettingsWrite {
  enabled: boolean;
  provider: LlmProvider;
  profiles: LlmProviderProfiles;
}

export type LlmSettingsMutation = LlmSettingsWrite | { error: string };

function profileFromPreset(provider: LlmProvider): LlmProviderProfile {
  const preset = LLM_PROVIDER_PRESETS[provider];
  return { baseUrl: preset.baseUrl, model: preset.model };
}

function normalizeProfiles(rawProfiles: LlmProviderProfilesJson | null | undefined): LlmProviderProfiles {
  const profiles: Partial<LlmProviderProfiles> = {};
  for (const provider of LLM_PROVIDERS) {
    const rawProfile: LlmProviderProfileRecord | undefined = rawProfiles?.[provider];
    const presetProfile: LlmProviderProfile = profileFromPreset(provider);
    profiles[provider] = {
      baseUrl: typeof rawProfile?.baseUrl === 'string' && rawProfile.baseUrl.trim()
        ? rawProfile.baseUrl.trim()
        : presetProfile.baseUrl,
      model: typeof rawProfile?.model === 'string' && rawProfile.model.trim()
        ? rawProfile.model.trim()
        : presetProfile.model,
      ...(typeof rawProfile?.apiKey === 'string' && rawProfile.apiKey.trim()
        ? { apiKey: rawProfile.apiKey.trim() }
        : {}),
    };
  }
  return profiles as LlmProviderProfiles;
}

function initialProfiles(fallback: LlmConfig): LlmProviderProfiles {
  const profiles: LlmProviderProfilesJson = {};
  for (const provider of LLM_PROVIDERS) {
    const preset = LLM_PROVIDER_PRESETS[provider];
    const environmentApiKey: string | undefined = resolveLlmProviderApiKey(preset);
    profiles[provider] = {
      baseUrl: preset.baseUrl,
      model: preset.model,
      ...(environmentApiKey ? { apiKey: environmentApiKey } : {}),
    };
  }
  profiles[fallback.provider] = {
    baseUrl: fallback.baseUrl,
    model: fallback.model,
    ...(fallback.apiKey ? { apiKey: fallback.apiKey } : {}),
  };
  return normalizeProfiles(profiles);
}

export class LlmSettingsRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  private recordFromRow(row: typeof llmSettings.$inferSelect): LlmSettingsRecord {
    return {
      enabled: row.enabled === 1,
      provider: row.provider as LlmProvider,
      profiles: normalizeProfiles(row.profilesJson),
      updatedAt: row.updatedAt,
    };
  }

  async get(): Promise<LlmSettingsRecord | undefined> {
    const rows = await this.db
      .select()
      .from(llmSettings)
      .where(eq(llmSettings.id, LLM_SETTINGS_ID))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    return this.recordFromRow(row);
  }

  async ensure(fallback: LlmConfig): Promise<LlmSettingsRecord> {
    const profiles: LlmProviderProfiles = initialProfiles(fallback);
    const updatedAt: number = Math.floor(Date.now() / 1000);
    await this.db
      .insert(llmSettings)
      .values({
        id: LLM_SETTINGS_ID,
        enabled: fallback.enabled ? 1 : 0,
        provider: fallback.provider,
        profilesJson: profiles,
        updatedAt,
      })
      .onConflictDoNothing({ target: llmSettings.id })
      .execute();
    const existing: LlmSettingsRecord | undefined = await this.get();
    if (!existing) throw new Error('LLM settings row could not be initialized');
    return existing;
  }

  async update(
    fallback: LlmConfig,
    mutate: (current: LlmSettingsRecord) => LlmSettingsMutation,
  ): Promise<LlmSettingsRecord | { error: string }> {
    return this.db.transaction(async (tx) => {
      const transactionDb = tx;
      const profiles: LlmProviderProfiles = initialProfiles(fallback);
      const updatedAt: number = Math.floor(Date.now() / 1000);
      await transactionDb
        .insert(llmSettings)
        .values({
          id: LLM_SETTINGS_ID,
          enabled: fallback.enabled ? 1 : 0,
          provider: fallback.provider,
          profilesJson: profiles,
          updatedAt,
        })
        .onConflictDoNothing({ target: llmSettings.id })
        .execute();
      const rows = await transactionDb
        .select()
        .from(llmSettings)
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .limit(1)
        .for('update');
      const row = rows[0];
      if (!row) throw new Error('LLM settings row could not be initialized');
      const result: LlmSettingsMutation = mutate(this.recordFromRow(row));
      if ('error' in result) return result;
      const saved: LlmSettingsRecord = { ...result, updatedAt: Math.floor(Date.now() / 1000) };
      await transactionDb
        .update(llmSettings)
        .set({
          enabled: saved.enabled ? 1 : 0,
          provider: saved.provider,
          profilesJson: saved.profiles,
          updatedAt: saved.updatedAt,
        })
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .execute();
      return saved;
    });
  }

  async upsert(input: {
    enabled: boolean;
    provider: LlmProvider;
    profiles: LlmProviderProfiles;
  }): Promise<LlmSettingsRecord> {
    const updatedAt: number = Math.floor(Date.now() / 1000);
    await this.db
      .insert(llmSettings)
      .values({
        id: LLM_SETTINGS_ID,
        enabled: input.enabled ? 1 : 0,
        provider: input.provider,
        profilesJson: input.profiles,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: llmSettings.id,
        set: {
          enabled: input.enabled ? 1 : 0,
          provider: input.provider,
          profilesJson: input.profiles,
          updatedAt,
        },
      })
      .execute();
    return {
      enabled: input.enabled,
      provider: input.provider,
      profiles: input.profiles,
      updatedAt,
    };
  }
}
