import type { FastifyInstance, FastifyReply } from 'fastify';
import { LLM_PROVIDERS, LLM_PROVIDER_PRESETS, type LlmProvider } from '../../llm/config.js';
import type { LlmTransportProtocol } from '../../llm/protocol.js';
import type {
  SaveLlmSavedProfileInput,
  LlmSavedProfile,
  LlmProviderProfile,
  LlmProviderProfiles,
  LlmSettingsMutation,
  LlmSettingsRecord,
} from '../../db/repo/llm-settings.js';
import {
  listOpenAiCompatibleModels,
  llmTransportErrorCode,
  OpenAiChatClient,
} from '../../llm/chat-client.js';
import { requireAdministrator, requirePrincipal } from '../user-auth.js';
import type { ViewerContext } from '../context.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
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
  type LlmProfileResponse,
  type LlmSavedProfileResponse,
  type LlmSettingsResponse,
  type UpdateLlmSettingsBody,
} from '../contracts/llm-settings.js';
import type { LlmProviderProfileRecord } from '../../db/schema.js';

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

function maskApiKey(apiKey: string | undefined): string | null {
  const value: string = apiKey?.trim() ?? '';
  if (!value) return null;
  if (value.length <= 8) return `${value.slice(0, 2)}…${value.slice(-2)}`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function providerRouteFailure(
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { statusCode: 502 | 504; body: { code: string; error: string } } {
  const detail: string = error instanceof Error ? error.message : fallbackMessage;
  const transportCode: ReturnType<typeof llmTransportErrorCode> = llmTransportErrorCode(error);
  const code: string =
    transportCode === 'LLM_PROVIDER_TIMEOUT' ||
    transportCode === 'LLM_PROVIDER_RESPONSE_TOO_LARGE' ||
    transportCode === 'LLM_PROVIDER_OUTPUT_TRUNCATED'
      ? transportCode
      : fallbackCode;
  return {
    statusCode: code === 'LLM_PROVIDER_TIMEOUT' ? 504 : 502,
    body: createApiError(code, detail),
  };
}

function publicProfile(profile: LlmProviderProfile): LlmProfileResponse {
  return {
    baseUrl: profile.baseUrl,
    model: profile.model,
    protocol: profile.protocol,
    apiKeyConfigured: Boolean(profile.apiKey),
    apiKeyHint: maskApiKey(profile.apiKey),
  };
}

function publicSettings(
  settings: LlmSettingsRecord,
  savedProfiles: readonly LlmSavedProfile[],
): LlmSettingsResponse {
  const profiles: LlmProfileResponses = {} as LlmProfileResponses;
  for (const provider of LLM_PROVIDERS) {
    profiles[provider] = publicProfile(settings.profiles[provider]);
  }
  const activeSavedProfile: LlmSavedProfile | undefined = savedProfiles.find(
    (profile: LlmSavedProfile): boolean => profile.id === settings.activeProfileId,
  );
  const activeProfile: LlmProviderProfileRecord = activeSavedProfile ?? settings.profiles[settings.provider];
  const publicSavedProfiles: LlmSavedProfileResponse[] = savedProfiles.map(
    (profile: LlmSavedProfile): LlmSavedProfileResponse => ({
      id: profile.id,
      name: profile.name,
      provider: profile.provider,
      protocol: profile.protocol,
      baseUrl: profile.baseUrl,
      model: profile.model,
      apiKeyConfigured: Boolean(profile.apiKey),
      apiKeyHint: maskApiKey(profile.apiKey),
      isActive: profile.id === settings.activeProfileId,
    }),
  );
  return {
    enabled: settings.enabled,
    provider: activeSavedProfile?.provider ?? settings.provider,
    protocol: activeProfile.protocol,
    baseUrl: activeProfile.baseUrl,
    model: activeProfile.model,
    profiles,
    savedProfiles: publicSavedProfiles,
    updatedAt: settings.updatedAt,
  };
}

async function loadPublicSettings(
  context: ViewerContext,
  settings?: LlmSettingsRecord,
): Promise<LlmSettingsResponse> {
  const current: LlmSettingsRecord = settings ?? (await context.db.llmSettings.ensure(context.config.llm));
  const savedProfiles: LlmSavedProfile[] = await context.db.llmSettings.listSavedProfiles();
  return publicSettings(current, savedProfiles);
}

function updateProfiles(current: LlmSettingsRecord, body: UpdateLlmSettingsBody): LlmSettingsMutation {
  const provider: LlmProvider = body.provider ?? current.provider;
  const currentProfile: LlmProviderProfileRecord = current.profiles[provider];
  const baseUrl: string =
    body.baseUrl?.trim() || currentProfile.baseUrl || LLM_PROVIDER_PRESETS[provider].baseUrl;
  const model: string = body.model?.trim() || currentProfile.model || LLM_PROVIDER_PRESETS[provider].model;
  const protocol: LlmTransportProtocol = body.protocol ?? currentProfile.protocol;
  const normalizedBaseUrl: string | undefined = validateHttpUrl(baseUrl);
  if (!normalizedBaseUrl) return { error: 'baseUrl must be a valid HTTP(S) URL' };
  if (!model) return { error: 'model must not be blank' };
  const nextProfile: {
    apiKey?: string | undefined;
    baseUrl: string;
    model: string;
    protocol: 'chat-completions' | 'responses' | 'anthropic-messages';
  } = {
    baseUrl: normalizedBaseUrl,
    model,
    protocol,
    ...(body.apiKey === null
      ? {}
      : body.apiKey === undefined || !body.apiKey.trim()
        ? currentProfile.apiKey
          ? { apiKey: currentProfile.apiKey }
          : {}
        : { apiKey: body.apiKey.trim() }),
  };
  const profiles: LlmProviderProfiles = { ...current.profiles, [provider]: nextProfile };
  const changesProviderProfile: boolean =
    body.provider !== undefined ||
    body.protocol !== undefined ||
    body.baseUrl !== undefined ||
    body.model !== undefined ||
    body.apiKey !== undefined;
  return {
    enabled: body.enabled ?? current.enabled,
    provider,
    profiles,
    activeProfileId: changesProviderProfile ? null : current.activeProfileId,
  };
}

async function storedApiKey(
  context: ViewerContext,
  baseUrl: string,
  profileId?: string,
  provider?: LlmProvider,
): Promise<string | undefined> {
  if (profileId) {
    const savedProfile: LlmSavedProfile | undefined = await context.db.llmSettings.getSavedProfile(profileId);
    if (
      savedProfile &&
      (!provider || savedProfile.provider === provider) &&
      validateHttpUrl(savedProfile.baseUrl) === baseUrl &&
      savedProfile.apiKey.trim()
    ) {
      return savedProfile.apiKey.trim();
    }
  }
  const settings: LlmSettingsRecord = await context.db.llmSettings.ensure(context.config.llm);
  const activeSavedProfile: LlmSavedProfile | undefined = settings.activeProfileId
    ? await context.db.llmSettings.getSavedProfile(settings.activeProfileId)
    : undefined;
  const candidates: LlmProviderProfileRecord[] = [
    ...(activeSavedProfile && (!provider || activeSavedProfile.provider === provider)
      ? [activeSavedProfile]
      : []),
    ...(provider ? [settings.profiles[provider]] : Object.values(settings.profiles)),
  ];
  const matched: LlmProviderProfileRecord | undefined = candidates.find(
    (profile): boolean => validateHttpUrl(profile.baseUrl) === baseUrl && Boolean(profile.apiKey?.trim()),
  );
  return matched?.apiKey?.trim();
}

interface LlmCredentialInput {
  provider?: LlmProvider;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKey?: string;
  profileId?: string;
}

async function connectionInput(
  context: ViewerContext,
  body: LlmCredentialInput,
): Promise<
  | { provider?: LlmProvider; protocol: LlmTransportProtocol; baseUrl: string; apiKey: string }
  | { error: string }
> {
  const baseUrl: string | undefined = validateHttpUrl(body.baseUrl.trim());
  const apiKey: string =
    body.apiKey?.trim() ||
    (baseUrl ? ((await storedApiKey(context, baseUrl, body.profileId, body.provider)) ?? '') : '');
  if (!baseUrl) return { error: 'baseUrl must be a valid HTTP(S) URL' };
  if (!apiKey) return { error: 'apiKey must not be blank; enter it once or select a saved profile' };
  return { provider: body.provider, protocol: body.protocol, baseUrl, apiKey };
}

async function saveProfileInput(
  context: ViewerContext,
  body: CreateLlmSavedProfileBody,
): Promise<SaveLlmSavedProfileInput | { error: string }> {
  const connection: Awaited<ReturnType<typeof connectionInput>> = await connectionInput(context, body);
  const name: string = body.name.trim();
  const model: string = body.model.trim();
  if ('error' in connection) return connection;
  if (!name) return { error: 'name must not be blank' };
  if (!model) return { error: 'model must not be blank' };
  return { profileId: body.profileId, name, provider: body.provider, model, ...connection };
}

export function registerLlmSettingsRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, getLlmSettingsContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    return loadPublicSettings(context);
  });

  registerContractRoute<{ Body: UpdateLlmSettingsBody }>(
    app,
    updateLlmSettingsContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const updated: Awaited<ReturnType<typeof context.db.llmSettings.update>> =
        await context.db.llmSettings.update(
          context.config.llm,
          (current: LlmSettingsRecord): LlmSettingsMutation => updateProfiles(current, request.body),
        );
      if ('error' in updated)
        return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: updated.error });
      const saved: LlmSettingsRecord = updated;
      const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
      await context.db.auth.recordSecurityEvent({
        actorUserId: actor.userId,
        action: 'llm.settings.update',
        detailJson: { provider: saved.provider, enabled: saved.enabled },
      });
      return loadPublicSettings(context, saved);
    },
  );

  registerContractRoute<{ Body: CreateLlmSavedProfileBody }>(
    app,
    createLlmSavedProfileContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const input: Awaited<ReturnType<typeof saveProfileInput>> = await saveProfileInput(
        context,
        request.body,
      );
      if ('error' in input) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: input.error });
      const saved: Awaited<ReturnType<typeof context.db.llmSettings.saveAndActivateSavedProfile>> =
        await context.db.llmSettings.saveAndActivateSavedProfile(
          context.config.llm,
          input,
          request.body.activate === true,
        );
      if (!saved)
        return reply
          .code(404)
          .send({ code: 'LLM_PROFILE_NOT_FOUND', error: 'The saved profile was not found' });
      const savedProfile: LlmSavedProfile = saved.profile;
      const settings: LlmSettingsRecord = saved.settings;
      const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
      await context.db.auth.recordSecurityEvent({
        actorUserId: actor.userId,
        action: request.body.profileId ? 'llm.profile.update' : 'llm.profile.create',
        detailJson: {
          profileId: savedProfile.id,
          provider: savedProfile.provider,
          activated: request.body.activate === true,
        },
      });
      return loadPublicSettings(context, settings);
    },
  );

  registerContractRoute<{ Params: LlmProfileIdParams }>(
    app,
    activateLlmSavedProfileContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const settings: LlmSettingsRecord | undefined = await context.db.llmSettings.activateSavedProfile(
        context.config.llm,
        request.params.id,
      );
      if (!settings)
        return reply
          .code(404)
          .send({ code: 'LLM_PROFILE_NOT_FOUND', error: 'The saved profile was not found' });
      const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
      await context.db.auth.recordSecurityEvent({
        actorUserId: actor.userId,
        action: 'llm.profile.activate',
        detailJson: { profileId: request.params.id },
      });
      return loadPublicSettings(context, settings);
    },
  );

  registerContractRoute<{ Params: LlmProfileIdParams }>(
    app,
    deleteLlmSavedProfileContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const settings: LlmSettingsRecord | undefined = await context.db.llmSettings.deleteSavedProfile(
        context.config.llm,
        request.params.id,
      );
      if (!settings)
        return reply
          .code(404)
          .send({ code: 'LLM_PROFILE_NOT_FOUND', error: 'The saved profile was not found' });
      const actor: ReturnType<typeof requirePrincipal> = requirePrincipal(request);
      await context.db.auth.recordSecurityEvent({
        actorUserId: actor.userId,
        action: 'llm.profile.delete',
        detailJson: { profileId: request.params.id },
      });
      return loadPublicSettings(context, settings);
    },
  );

  registerContractRoute<{ Body: ListLlmModelsBody }>(
    app,
    listLlmModelsContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const input: Awaited<ReturnType<typeof connectionInput>> = await connectionInput(context, request.body);
      if ('error' in input) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: input.error });
      try {
        return {
          models: await listOpenAiCompatibleModels({
            protocol: input.protocol,
            baseUrl: input.baseUrl,
            apiKey: input.apiKey,
            requestTimeoutMs: context.config.llm.requestTimeoutMs,
            maxResponseBytes: context.config.llm.maxResponseBytes,
          }),
        };
      } catch (error: unknown) {
        const failure: ReturnType<typeof providerRouteFailure> = providerRouteFailure(
          error,
          'LLM_MODEL_LIST_FAILED',
          'The provider could not list models',
        );
        return reply.code(failure.statusCode).send(failure.body);
      }
    },
  );

  registerContractRoute<{ Body: TestLlmConnectionBody }>(
    app,
    testLlmConnectionContract,
    {},
    async (request, reply) => {
      if (!requireAdministrator(request, reply)) return reply;
      const input: Awaited<ReturnType<typeof connectionInput>> = await connectionInput(context, request.body);
      const model: string = request.body.model.trim();
      if ('error' in input) return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: input.error });
      if (!model)
        return reply.code(400).send({ code: 'INVALID_LLM_SETTINGS', error: 'model must not be blank' });
      try {
        const client: OpenAiChatClient = new OpenAiChatClient({
          ...input,
          model,
          effort: context.config.llm.effort,
          maxOutputTokens: 16,
          requestTimeoutMs: context.config.llm.requestTimeoutMs,
          maxResponseBytes: context.config.llm.maxResponseBytes,
        });
        await client.complete([{ role: 'user', content: 'Reply with OK.' }]);
        return { ok: true, model };
      } catch (error: unknown) {
        // A valid completion that exhausted this deliberately tiny probe budget
        // proves connectivity and model access. Analysis jobs still reject it.
        if (llmTransportErrorCode(error) === 'LLM_PROVIDER_OUTPUT_TRUNCATED') return { ok: true, model };
        const failure: ReturnType<typeof providerRouteFailure> = providerRouteFailure(
          error,
          'LLM_CONNECTION_FAILED',
          'The provider rejected the connection test',
        );
        return reply.code(failure.statusCode).send(failure.body);
      }
    },
  );
}
