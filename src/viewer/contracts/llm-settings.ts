import {
  LLM_PROVIDERS,
  PROVIDER_TEMPLATE_CATEGORIES,
  REASONING_EFFORTS,
  REASONING_WIRE_MODES,
  type LlmModelConfig,
  type LlmProvider,
  type LlmProviderId,
  type LlmProviderTemplate,
} from '../../llm/config.js';
import { LLM_PROTOCOLS, type LlmTransportProtocol } from '../../llm/protocol.js';
import { apiErrorSchema, defineRouteContract, type RouteContract } from './common.js';

const providers: readonly LlmProvider[] = LLM_PROVIDERS;
const providerEnum: string[] = [...providers];
const providerSlugPattern: string = '^[a-z0-9][a-z0-9_-]{0,63}$';
const protocolEnum: string[] = [...LLM_PROTOCOLS];
const reasoningEffortEnum: string[] = [...REASONING_EFFORTS];
const reasoningWireModeEnum: string[] = [...REASONING_WIRE_MODES];
const templateCategoryEnum: string[] = [...PROVIDER_TEMPLATE_CATEGORIES];

export interface LlmProfileResponse {
  baseUrl: string;
  model: string;
  protocol: LlmTransportProtocol;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
}

export type LlmProfileResponses = Record<LlmProvider, LlmProfileResponse>;

export interface LlmSettingsResponse {
  enabled: boolean;
  provider: LlmProviderId;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  profiles: LlmProfileResponses;
  savedProfiles: LlmSavedProfileResponse[];
  providerTemplates: readonly LlmProviderTemplate[];
  updatedAt: number;
}

export interface LlmSavedProfileResponse {
  id: string;
  name: string;
  provider: LlmProviderId;
  templateId: string | null;
  enabled: boolean;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model: string;
  models: LlmModelConfig[];
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  isActive: boolean;
}

export interface UpdateLlmSettingsBody {
  enabled?: boolean;
  provider?: LlmProvider;
  protocol?: LlmTransportProtocol;
  baseUrl?: string;
  model?: string;
  /** null clears the selected provider key; an omitted value keeps it unchanged. */
  apiKey?: string | null;
}

export interface CreateLlmSavedProfileBody {
  name: string;
  provider: LlmProviderId;
  templateId?: string | null;
  enabled?: boolean;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  model?: string;
  models?: LlmModelConfig[];
  apiKey?: string;
  profileId?: string;
  activate?: boolean;
}

export interface ActivateLlmSavedProfileBody {
  model?: string;
}

export interface LlmProfileIdParams {
  id: string;
}

export interface ListLlmModelsBody {
  provider?: LlmProviderId;
  templateId?: string | null;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKey?: string;
  profileId?: string;
}

export interface ListLlmModelsResponse {
  models: string[];
  modelDetails: LlmModelConfig[];
}

export interface TestLlmConnectionBody extends ListLlmModelsBody {
  model: string;
}

export interface TestLlmConnectionResponse {
  ok: boolean;
  model: string;
  latencyMs: number;
}

const providerProfileSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['baseUrl', 'model', 'protocol', 'apiKeyConfigured', 'apiKeyHint'],
  properties: {
    baseUrl: { type: 'string' },
    model: { type: 'string' },
    protocol: { type: 'string', enum: protocolEnum },
    apiKeyConfigured: { type: 'boolean' },
    apiKeyHint: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

const providerProfilesSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: providerEnum,
  properties: Object.fromEntries(providers.map((provider: LlmProvider) => [provider, providerProfileSchema])),
};

const llmModelConfigSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'enabled'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 200 },
    name: { type: 'string', maxLength: 200 },
    enabled: { type: 'boolean' },
    protocol: { type: 'string', enum: protocolEnum },
    supportsReasoning: { type: 'boolean' },
    reasoningWireMode: { type: 'string', enum: reasoningWireModeEnum },
    reasoningEfforts: { type: 'array', items: { type: 'string', enum: reasoningEffortEnum } },
    defaultReasoningEffort: { type: 'string', enum: reasoningEffortEnum },
    supportsVision: { type: 'boolean' },
    contextWindow: { type: 'integer', minimum: 1 },
  },
};

const llmProviderTemplateSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'provider',
    'name',
    'nameEn',
    'category',
    'protocol',
    'baseUrl',
    'apiKeyRequired',
    'description',
    'descriptionEn',
    'defaultModels',
  ],
  properties: {
    id: { type: 'string' },
    provider: { type: 'string' },
    name: { type: 'string' },
    nameEn: { type: 'string' },
    category: { type: 'string', enum: templateCategoryEnum },
    protocol: { type: 'string', enum: protocolEnum },
    baseUrl: { type: 'string' },
    apiKeyRequired: { type: 'boolean' },
    apiKeyPlaceholder: { type: 'string' },
    docsUrl: { type: 'string' },
    badgeColor: { type: 'string' },
    description: { type: 'string' },
    descriptionEn: { type: 'string' },
    defaultModels: { type: 'array', items: llmModelConfigSchema },
  },
};

const llmSettingsResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'enabled',
    'provider',
    'protocol',
    'baseUrl',
    'model',
    'profiles',
    'savedProfiles',
    'providerTemplates',
    'updatedAt',
  ],
  properties: {
    enabled: { type: 'boolean' },
    provider: { type: 'string', minLength: 1, maxLength: 64 },
    protocol: { type: 'string', enum: protocolEnum },
    baseUrl: { type: 'string' },
    model: { type: 'string' },
    profiles: providerProfilesSchema,
    savedProfiles: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'name',
          'provider',
          'templateId',
          'enabled',
          'protocol',
          'baseUrl',
          'model',
          'models',
          'apiKeyConfigured',
          'apiKeyHint',
          'isActive',
        ],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          provider: { type: 'string', minLength: 1, maxLength: 64 },
          templateId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          enabled: { type: 'boolean' },
          protocol: { type: 'string', enum: protocolEnum },
          baseUrl: { type: 'string' },
          model: { type: 'string' },
          models: { type: 'array', items: llmModelConfigSchema },
          apiKeyConfigured: { type: 'boolean' },
          apiKeyHint: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          isActive: { type: 'boolean' },
        },
      },
    },
    providerTemplates: { type: 'array', items: llmProviderTemplateSchema },
    updatedAt: { type: 'integer' },
  },
};

export const getLlmSettingsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/llm-settings',
  schema: { hide: true, response: { 200: llmSettingsResponseSchema, 403: apiErrorSchema } },
}) satisfies RouteContract;

export const updateLlmSettingsContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/llm-settings',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        enabled: { type: 'boolean' },
        provider: { type: 'string', enum: providerEnum },
        protocol: { type: 'string', enum: protocolEnum },
        baseUrl: { type: 'string', minLength: 1, maxLength: 2000 },
        model: { type: 'string', minLength: 1, maxLength: 200 },
        apiKey: { type: ['string', 'null'], maxLength: 1000 },
      },
    },
    response: { 200: llmSettingsResponseSchema, 400: apiErrorSchema, 403: apiErrorSchema },
  },
}) satisfies RouteContract;

const savedProfileBodySchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'provider', 'protocol', 'baseUrl'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    provider: { type: 'string', pattern: providerSlugPattern },
    templateId: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }] },
    enabled: { type: 'boolean' },
    protocol: { type: 'string', enum: protocolEnum },
    baseUrl: { type: 'string', minLength: 1, maxLength: 2000 },
    model: { type: 'string', maxLength: 200 },
    models: { type: 'array', items: llmModelConfigSchema, maxItems: 200 },
    apiKey: { type: 'string', maxLength: 1000 },
    profileId: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
    activate: { type: 'boolean' },
  },
};

const profileIdParamsSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' } },
};

export const createLlmSavedProfileContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/llm-settings/profiles',
  schema: {
    hide: true,
    body: savedProfileBodySchema,
    response: {
      200: llmSettingsResponseSchema,
      400: apiErrorSchema,
      403: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const activateLlmSavedProfileContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/llm-settings/profiles/:id/activate',
  schema: {
    hide: true,
    params: profileIdParamsSchema,
    response: {
      200: llmSettingsResponseSchema,
      400: apiErrorSchema,
      404: apiErrorSchema,
      403: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const deleteLlmSavedProfileContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/llm-settings/profiles/:id',
  schema: {
    hide: true,
    params: profileIdParamsSchema,
    response: { 200: llmSettingsResponseSchema, 404: apiErrorSchema, 403: apiErrorSchema },
  },
}) satisfies RouteContract;

export const listLlmModelsContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/llm-settings/models',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['baseUrl', 'protocol'],
      properties: {
        provider: { type: 'string', pattern: providerSlugPattern },
        templateId: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }] },
        protocol: { type: 'string', enum: protocolEnum },
        baseUrl: { type: 'string', minLength: 1, maxLength: 2000 },
        apiKey: { type: 'string', maxLength: 1000 },
        profileId: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['models', 'modelDetails'],
        properties: {
          models: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 200 },
          modelDetails: { type: 'array', items: llmModelConfigSchema, maxItems: 200 },
        },
      },
      400: apiErrorSchema,
      403: apiErrorSchema,
      502: apiErrorSchema,
      504: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const testLlmConnectionContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/llm-settings/test',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['baseUrl', 'protocol', 'model'],
      properties: {
        provider: { type: 'string', pattern: providerSlugPattern },
        templateId: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }] },
        protocol: { type: 'string', enum: protocolEnum },
        baseUrl: { type: 'string', minLength: 1, maxLength: 2000 },
        apiKey: { type: 'string', maxLength: 1000 },
        profileId: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
        model: { type: 'string', minLength: 1, maxLength: 200 },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'model', 'latencyMs'],
        properties: {
          ok: { type: 'boolean' },
          model: { type: 'string' },
          latencyMs: { type: 'integer', minimum: 0 },
        },
      },
      400: apiErrorSchema,
      403: apiErrorSchema,
      502: apiErrorSchema,
      504: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const llmSettingsContracts = [
  getLlmSettingsContract,
  updateLlmSettingsContract,
  createLlmSavedProfileContract,
  activateLlmSavedProfileContract,
  deleteLlmSavedProfileContract,
  listLlmModelsContract,
  testLlmConnectionContract,
] as const;
