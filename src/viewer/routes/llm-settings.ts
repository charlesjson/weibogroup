import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { LLM_PROVIDER_PRESETS, type LlmProvider } from '../../config.js';
import type {
  CreateLlmSavedProfileInput,
  LlmSavedProfile,
  LlmProviderProfiles,
  LlmSettingsMutation,
  LlmSettingsRecord,
} from '../../db/repo/llm-settings.js';
import { listOpenAiCompatibleModels, OpenAiChatClient } from '../../llm/chat-client.js';
import { isAdministrator, requirePrincipal } from '../user-auth.js';
import type { ViewerContext } from '../context.js';
import { registerContractRoute } from '../contracts/common.js';
import {
  getLlmSettingsContract,
  createLlmSavedProfileContract,
  activateLlmSavedProfileContract,
  deleteLlmSavedProfileContract,
  listLlmModelsContract,
  testLlmConnectionContract,
  type CreateLlmSavedProfileBody,
  type LlmProfileIdParams,
  type ListLlmModelsBody,
  type TestLlmConnectionBody,
  updateLlmSettingsContract,
  type LlmProfileResponses,
  type LlmSavedProfileResponse,
  type LlmSettingsResponse,
  type UpdateLlmSettingsBody,
} from '../contracts/llm-settings.js';

function requireAdministrator(request: FastifyRequest, reply: FastifyReply): boolean {
  if (isAdministrator(request)) return true;
  void reply.code(403).send({ code: 'ADMINISTRATOR_REQUIRED', error: 'Administrator role is required' });
  return false;
}

function validateHttpUrl(value: string): string | undefined {
  try {
    const url: URL = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

function publicSettings(settings: LlmSettingsRecord, savedProfiles: readonly LlmSavedProfile[]): LlmSettingsResponse {
  const profiles: LlmProfileResponses = {
    openai: {
      baseUrl: settings.profiles.openai.baseUrl,
      model: settings.profiles.openai.model,
      apiKeyConfigured: Boolean(settings.profiles.openai.apiKey),
    },
    deepseek: {
      baseUrl: settings.profiles.deepseek.baseUrl,
      model: settings.profiles.deepseek.model,
      apiKeyConfigured: Boolean(settings.profiles.deepseek.apiKey),
    },
    volcengine: {
      baseUrl: settings.profiles.volcengine.baseUrl,
      model: settings.profiles.volcengine.model,
      apiKeyConfigured: Boolean(settings.profiles.volcengine.apiKey),
    },
    custom: {
      baseUrl: settings.profiles.custom.baseUrl,
      model: settings.profiles.custom.model,
      apiKeyConfigured: Boolean(settings.profiles.custom.apiKey),
    },
  };
  const activeSavedProfile: LlmSavedProfile | undefined = savedProfiles.find(
    (profile: LlmSavedProfile): boolean => profile.id === settings.activeProfileId,
  );
  const activeProfile = activeSavedProfile ?? settings.profiles[settings.provider];
  const publicSavedProfiles: LlmSavedProfileResponse[] = savedProfiles.map(
    (profile: LlmSavedProfile): LlmSavedProfileResponse => ({
      id: profile.id,
      name: profile.name,
      provider: profile.provider,
      baseUrl: profile.baseUrl,
      model: profile.model,
      apiKeyConfigured: Boolean(profile.apiKey),
      isActive: profile.id === settings.activeProfileId,
    }),
  );
  return {
    enabled: settings.enabled,
    provider: activeSavedProfile?.provider ?? settings.provider,
    baseUrl: activeProfile.baseUrl,
    model: activeProfile.model,
    profiles,
    savedProfiles: publicSavedProfiles,
    updatedAt: settings.updatedAt,
  };
}

async function loadPublicSettings(context: ViewerContext, settings?: LlmSettingsRecord): Promise<LlmSettingsResponse> {
  const current: LlmSettingsRecord = settings ?? await context.db.llmSettings.ensure(context.config.llm);
  const savedProfiles: LlmSavedProfile[] = await context.db.llmSettings.listSavedProfiles();
  return publicSettings(current, savedProfiles);
}

function updateProfiles(
  current: LlmSettingsRecord,
  body: UpdateLlmSettingsBody,
): LlmSettingsMutation {
  const provider: LlmProvider = body.provider ?? current.provider;
  const currentProfile = current.profiles[provider];
  const baseUrl: string = body.baseUrl?.trim() || currentProfile.baseUrl || LLM_PROVIDER_PRESETS[provider].baseUrl;
  const model: string = body.model?.trim() || currentProfile.model || LLM_PROVIDER_PRESETS[provider].model;
  const normalizedBaseUrl: string | undefined = validateHttpUrl(baseUrl);
  if (!normalizedBaseUrl) return { error: 'baseUrl must be a valid HTTP(S) URL' };
  if (!model) return { error: 'model must not be blank' };
  const nextProfile = {
    baseUrl: normalizedBaseUrl,
    model,
    ...(body.apiKey === null
      ? {}
      : body.apiKey === undefined || !body.apiKey.trim()
        ? (currentProfile.apiKey ? { apiKey: currentProfile.apiKey } : {})
        : { apiKey: body.apiKey.trim() }),
  };
  const profiles: LlmProviderProfiles = { ...current.profiles, [provider]: nextProfile };
  const changesProviderProfile: boolean = body.provider !== undefined
    || body.baseUrl !== undefined
    || body.model !== undefined
    || body.apiKey !== undefined;
  return {
    enabled: body.enabled ?? current.enabled,
    provider,
    profiles,
    activeProfileId: changesProviderProfile ? null : current.activeProfileId,
  };
}

interface LlmConnectionInput {
  baseUrl: string;
  apiKey: string;
}

function connectionInput(body: LlmConnectionInput): { baseUrl: string; apiKey: string } | { error: string } {
  const baseUrl: string | undefined = validateHttpUrl(body.baseUrl.trim());
  const apiKey: string = body.apiKey.trim();
  if (!baseUrl) return { error: 'baseUrl must be a valid HTTP(S) URL' };
  if (!apiKey) return { error: 'apiKey must not be blank' };
  return { baseUrl, apiKey };
}

function saveProfileInput(body: CreateLlmSavedProfileBody): CreateLlmSavedProfileInput | { error: string } {
  const connection = connectionInput(body);
  const name: string = body.name.trim();
  const model: string = body.model.trim();
  if ('error' in connection) return connection;
  if (!name) return { error: 'name must not be blank' };
  if (!model) return { error: 'model must not be blank' };
  return { name, provider: body.provider, model, ...connection };
}

export function registerLlmSettingsRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, getLlmSettingsContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    return loadPublicSettings(context);
  });

  registerContractRoute<{ Body: UpdateLlmSettingsBody }>(app, updateLlmSettingsContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const updated = await context.db.llmSettings.update(
      context.config.llm,
      (current: LlmSettingsRecord): LlmSettingsMutation => updateProfiles(current, request.body),
    );
    if ('error' in updated) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: updated.error });
    const saved: LlmSettingsRecord = updated;
    const actor = requirePrincipal(request);
    await context.db.auth.recordSecurityEvent({
      actorUserId: actor.userId,
      action: 'llm.settings.update',
      detailJson: { provider: saved.provider, enabled: saved.enabled },
    });
    return loadPublicSettings(context, saved);
  });

  registerContractRoute<{ Body: CreateLlmSavedProfileBody }>(app, createLlmSavedProfileContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const input = saveProfileInput(request.body);
    if ('error' in input) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: input.error });
    const created = await context.db.llmSettings.createAndActivateSavedProfile(
      context.config.llm,
      input,
      request.body.activate === true,
    );
    const savedProfile: LlmSavedProfile = created.profile;
    const settings: LlmSettingsRecord = created.settings;
    const actor = requirePrincipal(request);
    await context.db.auth.recordSecurityEvent({
      actorUserId: actor.userId,
      action: 'llm.profile.create',
      detailJson: { profileId: savedProfile.id, provider: savedProfile.provider, activated: request.body.activate === true },
    });
    return loadPublicSettings(context, settings);
  });

  registerContractRoute<{ Params: LlmProfileIdParams }>(app, activateLlmSavedProfileContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const settings: LlmSettingsRecord | undefined = await context.db.llmSettings.activateSavedProfile(
      context.config.llm,
      request.params.id,
    );
    if (!settings) return reply.code(404).send({ code: 'LLM_PROFILE_NOT_FOUND', error: 'The saved profile was not found' });
    const actor = requirePrincipal(request);
    await context.db.auth.recordSecurityEvent({
      actorUserId: actor.userId,
      action: 'llm.profile.activate',
      detailJson: { profileId: request.params.id },
    });
    return loadPublicSettings(context, settings);
  });

  registerContractRoute<{ Params: LlmProfileIdParams }>(app, deleteLlmSavedProfileContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const settings: LlmSettingsRecord | undefined = await context.db.llmSettings.deleteSavedProfile(
      context.config.llm,
      request.params.id,
    );
    if (!settings) return reply.code(404).send({ code: 'LLM_PROFILE_NOT_FOUND', error: 'The saved profile was not found' });
    const actor = requirePrincipal(request);
    await context.db.auth.recordSecurityEvent({
      actorUserId: actor.userId,
      action: 'llm.profile.delete',
      detailJson: { profileId: request.params.id },
    });
    return loadPublicSettings(context, settings);
  });

  registerContractRoute<{ Body: ListLlmModelsBody }>(app, listLlmModelsContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const input = connectionInput(request.body);
    if ('error' in input) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: input.error });
    try {
      return { models: await listOpenAiCompatibleModels(input) };
    } catch (error: unknown) {
      const detail: string = error instanceof Error ? error.message : 'The provider could not list models';
      return reply.code(502).send({ code: 'LLM_MODEL_LIST_FAILED', error: detail });
    }
  });

  registerContractRoute<{ Body: TestLlmConnectionBody }>(app, testLlmConnectionContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const input = connectionInput(request.body);
    const model: string = request.body.model.trim();
    if ('error' in input) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: input.error });
    if (!model) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: 'model must not be blank' });
    try {
      const client = new OpenAiChatClient({
        ...input,
        model,
        maxOutputTokens: 16,
      });
      await client.complete([{ role: 'user', content: 'Reply with OK.' }]);
      return { ok: true, model };
    } catch (error: unknown) {
      const detail: string = error instanceof Error ? error.message : 'The provider rejected the connection test';
      return reply.code(502).send({ code: 'LLM_CONNECTION_FAILED', error: detail });
    }
  });
}
