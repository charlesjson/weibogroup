import { desc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { LlmConfig, LlmProvider } from '../../llm/config.js';
import {
  LLM_PROVIDERS,
  LLM_PROVIDER_PRESETS,
  resolveLlmProviderApiKey,
  type LlmProviderPreset,
} from '../../llm/config.js';
import { parseLlmTransportProtocol } from '../../llm/protocol.js';
import {
  llmSettings,
  llmSavedProfiles,
  type LlmProviderProfileRecord,
  type LlmProviderProfilesJson,
} from '../schema.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type * as schema from '../schema.js';

const LLM_SETTINGS_ID: number = 1;
export type LlmProviderProfile = LlmProviderProfileRecord;
export type LlmProviderProfiles = Record<LlmProvider, LlmProviderProfile>;

export interface LlmSettingsRecord {
  enabled: boolean;
  provider: LlmProvider;
  profiles: LlmProviderProfiles;
  activeProfileId: string | null;
  updatedAt: number;
}

export interface LlmSettingsWrite {
  enabled: boolean;
  provider: LlmProvider;
  profiles: LlmProviderProfiles;
  activeProfileId?: string | null;
}

export type LlmSettingsMutation = LlmSettingsWrite | { error: string };

export interface LlmSavedProfile {
  id: string;
  name: string;
  provider: LlmProvider;
  protocol: LlmProviderProfileRecord['protocol'];
  baseUrl: string;
  model: string;
  apiKey: string;
  createdAt: number;
  updatedAt: number;
}

export interface SaveLlmSavedProfileInput {
  profileId?: string;
  name: string;
  provider: LlmProvider;
  protocol: LlmProviderProfileRecord['protocol'];
  baseUrl: string;
  model: string;
  apiKey: string;
}

type SavedProfileValues = Pick<
  LlmSavedProfile,
  'name' | 'provider' | 'protocol' | 'baseUrl' | 'model' | 'apiKey'
>;

function savedProfileValues(input: SaveLlmSavedProfileInput): SavedProfileValues {
  return {
    name: input.name,
    provider: input.provider,
    protocol: input.protocol,
    baseUrl: input.baseUrl,
    model: input.model,
    apiKey: input.apiKey,
  };
}

function newSavedProfile(input: SaveLlmSavedProfileInput, now: number): LlmSavedProfile {
  return {
    id: randomUUID(),
    ...savedProfileValues(input),
    createdAt: now,
    updatedAt: now,
  };
}

function profileFromPreset(provider: LlmProvider): LlmProviderProfile {
  const preset: LlmProviderPreset = LLM_PROVIDER_PRESETS[provider];
  return { baseUrl: preset.baseUrl, model: preset.model, protocol: preset.protocol };
}

function normalizeProfiles(rawProfiles: LlmProviderProfilesJson | null | undefined): LlmProviderProfiles {
  const profiles: Partial<LlmProviderProfiles> = {};
  for (const provider of LLM_PROVIDERS) {
    const rawProfile: LlmProviderProfileRecord | undefined = rawProfiles?.[provider];
    const presetProfile: LlmProviderProfile = profileFromPreset(provider);
    if (!rawProfile) {
      if (!rawProfiles) {
        profiles[provider] = presetProfile;
        continue;
      }
      throw new Error(`llm profile ${provider} is missing from persisted settings`);
    }
    if (typeof rawProfile.baseUrl !== 'string' || !rawProfile.baseUrl.trim()) {
      throw new Error(`llm profile ${provider}.baseUrl must not be blank`);
    }
    if (typeof rawProfile.model !== 'string' || !rawProfile.model.trim()) {
      throw new Error(`llm profile ${provider}.model must not be blank`);
    }
    profiles[provider] = {
      baseUrl: rawProfile.baseUrl.trim(),
      model: rawProfile.model.trim(),
      protocol: parseLlmTransportProtocol(rawProfile.protocol, `llm profile ${provider}.protocol`),
      ...(typeof rawProfile.apiKey === 'string' && rawProfile.apiKey.trim()
        ? { apiKey: rawProfile.apiKey.trim() }
        : {}),
    };
  }
  return profiles as LlmProviderProfiles;
}

function initialProfiles(fallback: LlmConfig): LlmProviderProfiles {
  const profiles: LlmProviderProfilesJson = {};
  for (const provider of LLM_PROVIDERS) {
    const preset: LlmProviderPreset = LLM_PROVIDER_PRESETS[provider];
    const environmentApiKey: string | undefined = resolveLlmProviderApiKey(preset);
    profiles[provider] = {
      baseUrl: preset.baseUrl,
      model: preset.model,
      protocol: preset.protocol,
      ...(environmentApiKey ? { apiKey: environmentApiKey } : {}),
    };
  }
  profiles[fallback.provider] = {
    baseUrl: fallback.baseUrl,
    model: fallback.model,
    protocol: fallback.protocol,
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
      activeProfileId: row.activeProfileId,
      updatedAt: row.updatedAt,
    };
  }

  private savedProfileFromRow(row: typeof llmSavedProfiles.$inferSelect): LlmSavedProfile {
    return {
      id: row.id,
      name: row.name,
      provider: row.provider as LlmProvider,
      protocol: row.protocol as LlmProviderProfileRecord['protocol'],
      baseUrl: row.baseUrl,
      model: row.model,
      apiKey: row.apiKey,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async get(): Promise<LlmSettingsRecord | undefined> {
    const rows: (typeof llmSettings.$inferSelect)[] = await this.db
      .select()
      .from(llmSettings)
      .where(eq(llmSettings.id, LLM_SETTINGS_ID))
      .limit(1);
    const row: (typeof rows)[number] = rows[0];
    if (!row) return undefined;
    return this.recordFromRow(row);
  }

  async ensure(fallback: LlmConfig): Promise<LlmSettingsRecord> {
    const current: LlmSettingsRecord | undefined = await this.get();
    if (current) return current;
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

  async listSavedProfiles(): Promise<LlmSavedProfile[]> {
    const rows: (typeof llmSavedProfiles.$inferSelect)[] = await this.db
      .select()
      .from(llmSavedProfiles)
      .orderBy(desc(llmSavedProfiles.updatedAt), desc(llmSavedProfiles.id));
    return rows.map(
      (row: typeof llmSavedProfiles.$inferSelect): LlmSavedProfile => this.savedProfileFromRow(row),
    );
  }

  async getSavedProfile(id: string): Promise<LlmSavedProfile | undefined> {
    const rows: (typeof llmSavedProfiles.$inferSelect)[] = await this.db
      .select()
      .from(llmSavedProfiles)
      .where(eq(llmSavedProfiles.id, id))
      .limit(1);
    const row: (typeof rows)[number] = rows[0];
    return row ? this.savedProfileFromRow(row) : undefined;
  }

  async createSavedProfile(input: SaveLlmSavedProfileInput): Promise<LlmSavedProfile> {
    const now: number = Math.floor(Date.now() / 1000);
    const saved: LlmSavedProfile = newSavedProfile(input, now);
    await this.db.insert(llmSavedProfiles).values(saved).execute();
    return saved;
  }

  async saveAndActivateSavedProfile(
    fallback: LlmConfig,
    input: SaveLlmSavedProfileInput,
    activate: boolean,
  ): Promise<{ profile: LlmSavedProfile; settings: LlmSettingsRecord } | undefined> {
    await this.ensure(fallback);
    return this.db.transaction(async (tx) => {
      const now: number = Math.floor(Date.now() / 1000);
      const settingRows: (typeof llmSettings.$inferSelect)[] = await tx
        .select()
        .from(llmSettings)
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .limit(1)
        .for('update');
      const settingRow: (typeof settingRows)[number] = settingRows[0];
      if (!settingRow) throw new Error('LLM settings row could not be initialized');
      const current: LlmSettingsRecord = this.recordFromRow(settingRow);
      let profile: LlmSavedProfile;
      if (input.profileId) {
        const profileRows: (typeof llmSavedProfiles.$inferSelect)[] = await tx
          .select()
          .from(llmSavedProfiles)
          .where(eq(llmSavedProfiles.id, input.profileId))
          .limit(1)
          .for('update');
        const profileRow: (typeof profileRows)[number] = profileRows[0];
        if (!profileRow) return undefined;
        const existing: LlmSavedProfile = this.savedProfileFromRow(profileRow);
        profile = {
          ...existing,
          ...savedProfileValues(input),
          updatedAt: now,
        };
        await tx
          .update(llmSavedProfiles)
          .set({
            name: profile.name,
            provider: profile.provider,
            protocol: profile.protocol,
            baseUrl: profile.baseUrl,
            model: profile.model,
            apiKey: profile.apiKey,
            updatedAt: profile.updatedAt,
          })
          .where(eq(llmSavedProfiles.id, profile.id))
          .execute();
      } else {
        profile = newSavedProfile(input, now);
        await tx.insert(llmSavedProfiles).values(profile).execute();
      }
      if (!activate) return { profile, settings: current };
      await tx
        .update(llmSettings)
        .set({ activeProfileId: profile.id, provider: profile.provider, updatedAt: now })
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .execute();
      return {
        profile,
        settings: { ...current, activeProfileId: profile.id, provider: profile.provider, updatedAt: now },
      };
    });
  }

  async activateSavedProfile(fallback: LlmConfig, profileId: string): Promise<LlmSettingsRecord | undefined> {
    await this.ensure(fallback);
    return this.db.transaction(async (tx) => {
      const settingRows: (typeof llmSettings.$inferSelect)[] = await tx
        .select()
        .from(llmSettings)
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .limit(1)
        .for('update');
      const settingRow: (typeof settingRows)[number] = settingRows[0];
      if (!settingRow) throw new Error('LLM settings row could not be initialized');
      const profileRows: (typeof llmSavedProfiles.$inferSelect)[] = await tx
        .select()
        .from(llmSavedProfiles)
        .where(eq(llmSavedProfiles.id, profileId))
        .limit(1)
        .for('update');
      const profileRow: (typeof profileRows)[number] = profileRows[0];
      if (!profileRow) return undefined;
      const current: LlmSettingsRecord = this.recordFromRow(settingRow);
      const profile: LlmSavedProfile = this.savedProfileFromRow(profileRow);
      const updatedAt: number = Math.floor(Date.now() / 1000);
      await tx
        .update(llmSettings)
        .set({ activeProfileId: profile.id, provider: profile.provider, updatedAt })
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .execute();
      return { ...current, activeProfileId: profile.id, provider: profile.provider, updatedAt };
    });
  }

  async deleteSavedProfile(fallback: LlmConfig, profileId: string): Promise<LlmSettingsRecord | undefined> {
    await this.ensure(fallback);
    return this.db.transaction(async (tx) => {
      const settingRows: (typeof llmSettings.$inferSelect)[] = await tx
        .select()
        .from(llmSettings)
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .limit(1)
        .for('update');
      const settingRow: (typeof settingRows)[number] = settingRows[0];
      if (!settingRow) throw new Error('LLM settings row could not be initialized');
      const deletedRows: { id: string }[] = await tx
        .delete(llmSavedProfiles)
        .where(eq(llmSavedProfiles.id, profileId))
        .returning({ id: llmSavedProfiles.id });
      if (deletedRows.length === 0) return undefined;
      const current: LlmSettingsRecord = this.recordFromRow(settingRow);
      if (current.activeProfileId !== profileId) return current;
      const updatedAt: number = Math.floor(Date.now() / 1000);
      await tx
        .update(llmSettings)
        .set({ activeProfileId: null, updatedAt })
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .execute();
      return { ...current, activeProfileId: null, updatedAt };
    });
  }

  async update(
    fallback: LlmConfig,
    mutate: (current: LlmSettingsRecord) => LlmSettingsMutation,
  ): Promise<LlmSettingsRecord | { error: string }> {
    return this.db.transaction(async (tx) => {
      const transactionDb: typeof tx = tx;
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
      const rows: (typeof llmSettings.$inferSelect)[] = await transactionDb
        .select()
        .from(llmSettings)
        .where(eq(llmSettings.id, LLM_SETTINGS_ID))
        .limit(1)
        .for('update');
      const row: (typeof rows)[number] = rows[0];
      if (!row) throw new Error('LLM settings row could not be initialized');
      const current: LlmSettingsRecord = this.recordFromRow(row);
      const result: LlmSettingsMutation = mutate(current);
      if ('error' in result) return result;
      const saved: LlmSettingsRecord = {
        ...result,
        activeProfileId: Object.hasOwn(result, 'activeProfileId')
          ? (result.activeProfileId ?? null)
          : current.activeProfileId,
        updatedAt: Math.floor(Date.now() / 1000),
      };
      await transactionDb
        .update(llmSettings)
        .set({
          enabled: saved.enabled ? 1 : 0,
          provider: saved.provider,
          profilesJson: saved.profiles,
          activeProfileId: saved.activeProfileId,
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
    activeProfileId?: string | null;
  }): Promise<LlmSettingsRecord> {
    const updatedAt: number = Math.floor(Date.now() / 1000);
    await this.db
      .insert(llmSettings)
      .values({
        id: LLM_SETTINGS_ID,
        enabled: input.enabled ? 1 : 0,
        provider: input.provider,
        profilesJson: input.profiles,
        activeProfileId: input.activeProfileId ?? null,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: llmSettings.id,
        set: {
          enabled: input.enabled ? 1 : 0,
          provider: input.provider,
          profilesJson: input.profiles,
          activeProfileId: input.activeProfileId ?? null,
          updatedAt,
        },
      })
      .execute();
    return {
      enabled: input.enabled,
      provider: input.provider,
      profiles: input.profiles,
      activeProfileId: input.activeProfileId ?? null,
      updatedAt,
    };
  }
}
