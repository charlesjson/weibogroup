import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { LLM_PROVIDER_PRESETS, type LlmProvider } from '../../config.js';
import type {
  LlmProviderProfiles,
  LlmSettingsMutation,
  LlmSettingsRecord,
} from '../../db/repo/llm-settings.js';
import { isAdministrator, requirePrincipal } from '../user-auth.js';
import type { ViewerContext } from '../context.js';
import { registerContractRoute } from '../contracts/common.js';
import {
  getLlmSettingsContract,
  updateLlmSettingsContract,
  type LlmProfileResponses,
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
    if (url.username || url.password) return undefined;
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

function publicSettings(settings: LlmSettingsRecord): LlmSettingsResponse {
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
  const activeProfile = settings.profiles[settings.provider];
  return {
    enabled: settings.enabled,
    provider: settings.provider,
    baseUrl: activeProfile.baseUrl,
    model: activeProfile.model,
    profiles,
    updatedAt: settings.updatedAt,
  };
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
  return {
    enabled: body.enabled ?? current.enabled,
    provider,
    profiles,
  };
}

export function registerLlmSettingsRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, getLlmSettingsContract, {}, async (request, reply) => {
    if (!requireAdministrator(request, reply)) return reply;
    const settings: LlmSettingsRecord = await context.db.llmSettings.ensure(context.config.llm);
    return publicSettings(settings);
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
    return publicSettings(saved);
  });
}
