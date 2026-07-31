import type { LlmProvider } from '../../config.js';
import { apiErrorSchema, defineRouteContract } from './common.js';

const providers: readonly LlmProvider[] = ['openai', 'deepseek', 'volcengine', 'custom'];
const providerEnum: string[] = [...providers];

export interface LlmProfileResponse {
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
}

export type LlmProfileResponses = Record<LlmProvider, LlmProfileResponse>;

export interface LlmSettingsResponse {
  enabled: boolean;
  provider: LlmProvider;
  baseUrl: string;
  model: string;
  profiles: LlmProfileResponses;
  updatedAt: number;
}

export interface UpdateLlmSettingsBody {
  enabled?: boolean;
  provider?: LlmProvider;
  baseUrl?: string;
  model?: string;
  /** null clears the selected provider key; an omitted value keeps it unchanged. */
  apiKey?: string | null;
}

const providerProfileSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['baseUrl', 'model', 'apiKeyConfigured'],
  properties: {
    baseUrl: { type: 'string' },
    model: { type: 'string' },
    apiKeyConfigured: { type: 'boolean' },
  },
};

const providerProfilesSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: providerEnum,
  properties: Object.fromEntries(providers.map((provider: LlmProvider) => [provider, providerProfileSchema])),
};

const llmSettingsResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['enabled', 'provider', 'baseUrl', 'model', 'profiles', 'updatedAt'],
  properties: {
    enabled: { type: 'boolean' },
    provider: { type: 'string', enum: providerEnum },
    baseUrl: { type: 'string' },
    model: { type: 'string' },
    profiles: providerProfilesSchema,
    updatedAt: { type: 'integer' },
  },
};

export const getLlmSettingsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/llm-settings',
  schema: { hide: true, response: { 200: llmSettingsResponseSchema, 403: apiErrorSchema } },
});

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
        baseUrl: { type: 'string', minLength: 1, maxLength: 2000 },
        model: { type: 'string', minLength: 1, maxLength: 200 },
        apiKey: { type: ['string', 'null'], maxLength: 1000 },
      },
    },
    response: { 200: llmSettingsResponseSchema, 400: apiErrorSchema, 403: apiErrorSchema },
  },
});

export const llmSettingsContracts = [getLlmSettingsContract, updateLlmSettingsContract] as const;
