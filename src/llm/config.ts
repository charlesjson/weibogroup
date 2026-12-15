import type { LlmTransportProtocol } from './protocol.js';
export type { LlmTransportProtocol } from './protocol.js';

export const LLM_PROVIDERS = ['openai', 'deepseek', 'volcengine', 'opencodego', 'custom'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];
export type LlmProviderId = string;
export type LlmReasoningEffort = 'low' | 'medium' | 'high';

export const REASONING_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const REASONING_WIRE_MODES = [
  'none',
  'openai_effort',
  'deepseek_thinking',
  'anthropic_thinking',
  'gemini_thinking',
  'qwen_thinking',
  'zhipu_thinking',
  'ark_thinking',
] as const;
export type ReasoningWireMode = (typeof REASONING_WIRE_MODES)[number];

export const PROVIDER_TEMPLATE_CATEGORIES = ['china', 'global', 'router', 'local'] as const;
export type ProviderTemplateCategory = (typeof PROVIDER_TEMPLATE_CATEGORIES)[number];

export interface LlmModelConfig {
  id: string;
  name?: string;
  enabled: boolean;
  protocol?: LlmTransportProtocol;
  supportsReasoning?: boolean;
  reasoningWireMode?: ReasoningWireMode;
  reasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
  supportsVision?: boolean;
  contextWindow?: number;
}

export interface LlmProviderTemplate {
  id: string;
  provider: string;
  name: string;
  nameEn: string;
  category: ProviderTemplateCategory;
  protocol: LlmTransportProtocol;
  baseUrl: string;
  apiKeyRequired: boolean;
  apiKeyPlaceholder?: string;
  docsUrl?: string;
  badgeColor?: string;
  description: string;
  descriptionEn: string;
  defaultModels: LlmModelConfig[];
}

export interface LlmJobParams {
  temperature?: number;
  maxTokens?: number;
}

export interface LlmProviderPreset {
  baseUrl: string;
  model: string;
  protocol: LlmTransportProtocol;
  apiKeyEnv: string;
  apiKeyAliases?: readonly string[];
}

/** Bootstrap defaults for every supported provider; live profiles are persisted in the database. */
export const LLM_PROVIDER_PRESETS: Readonly<Record<LlmProvider, LlmProviderPreset>> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    protocol: 'responses',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-v4-flash',
    protocol: 'responses',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  volcengine: {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    model: 'ark-code-latest',
    protocol: 'chat-completions',
    apiKeyEnv: 'ARK_API_KEY',
    apiKeyAliases: ['VOLCENGINE_API_KEY'],
  },
  opencodego: {
    // OpenCode Go exposes all documented model protocols below one /v1 service;
    // the selected profile stores the explicit protocol for each model.
    baseUrl: 'https://opencode.ai/zen/go/v1',
    model: 'deepseek-v4-flash',
    protocol: 'chat-completions',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
  },
  custom: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    protocol: 'chat-completions',
    apiKeyEnv: 'LLM_API_KEY',
  },
};

export function isLlmProvider(value: unknown): value is LlmProvider {
  return typeof value === 'string' && (LLM_PROVIDERS as readonly string[]).includes(value);
}

/** Normalize user-facing provider aliases to the canonical stored provider ID. */
export function normalizeLlmProvider(value: unknown): LlmProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized: string = value.trim().toLowerCase();
  if (normalized === 'opencode-go') return 'opencodego';
  return isLlmProvider(normalized) ? normalized : undefined;
}

export function isLlmReasoningEffort(value: unknown): value is LlmReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high';
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

export function isReasoningWireMode(value: unknown): value is ReasoningWireMode {
  return typeof value === 'string' && (REASONING_WIRE_MODES as readonly string[]).includes(value);
}

/**
 * Built-in Magpie-inspired provider templates organized into 4 categories.
 * Kept in sync with internal/workerconfig/llm_templates.go and emitted into analysisworker/catalog.json.
 */
export const LLM_PROVIDER_TEMPLATES: readonly LlmProviderTemplate[] = [
  // ---- china ----
  {
    id: 'deepseek',
    provider: 'deepseek',
    name: 'DeepSeek',
    nameEn: 'DeepSeek',
    category: 'china',
    protocol: 'chat-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-...',
    docsUrl: 'https://api-docs.deepseek.com/',
    badgeColor: '#4d6bfe',
    description: '深度求索官方 API，支持 V3 / R1 推理及 V4 Responses 系列模型。',
    descriptionEn: 'Official DeepSeek API supporting V3, R1 reasoning, and V4 Responses models.',
    defaultModels: [
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat (V3)',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 128_000,
      },
      {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner (R1)',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'deepseek_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 128_000,
      },
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        enabled: true,
        protocol: 'responses',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 1_000_000,
      },
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        enabled: false,
        protocol: 'responses',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 1_000_000,
      },
    ],
  },
  {
    id: 'qwen',
    provider: 'qwen',
    name: '通义千问 (DashScope)',
    nameEn: 'Qwen (DashScope)',
    category: 'china',
    protocol: 'chat-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-...',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/',
    badgeColor: '#6366f1',
    description: '阿里云百炼通义千问 OpenAI 兼容接口，支持 Qwen3 / QwQ 深度思考开关。',
    descriptionEn: 'Alibaba Cloud DashScope OpenAI-compatible API with Qwen3 / QwQ thinking support.',
    defaultModels: [
      {
        id: 'qwen-plus',
        name: 'Qwen Plus',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'qwen_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'off',
        contextWindow: 131_072,
      },
      {
        id: 'qwen-max',
        name: 'Qwen Max',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'qwen_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'off',
        contextWindow: 131_072,
      },
      {
        id: 'qwq-plus',
        name: 'QwQ Plus',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'qwen_thinking',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 131_072,
      },
      {
        id: 'qwen3-235b-a22b',
        name: 'Qwen3 235B A22B',
        enabled: false,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'qwen_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 131_072,
      },
    ],
  },
  {
    id: 'zhipu',
    provider: 'zhipu',
    name: '智谱 AI (GLM)',
    nameEn: 'Zhipu AI (GLM)',
    category: 'china',
    protocol: 'chat-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'id.secret',
    docsUrl: 'https://open.bigmodel.cn/dev/api',
    badgeColor: '#3b82f6',
    description: '智谱开放平台 GLM 系列与 Z1 推理模型。',
    descriptionEn: 'Zhipu AI open platform supporting GLM-4.5 and Z1 reasoning models.',
    defaultModels: [
      {
        id: 'glm-4.5',
        name: 'GLM-4.5',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'zhipu_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 128_000,
      },
      {
        id: 'glm-4.5-air',
        name: 'GLM-4.5 Air',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'zhipu_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'off',
        contextWindow: 128_000,
      },
      {
        id: 'glm-z1-air',
        name: 'GLM-Z1 Air',
        enabled: false,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'zhipu_thinking',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 128_000,
      },
    ],
  },
  {
    id: 'moonshot',
    provider: 'moonshot',
    name: '月之暗面 (Kimi)',
    nameEn: 'Moonshot (Kimi)',
    category: 'china',
    protocol: 'chat-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-...',
    docsUrl: 'https://platform.moonshot.cn/docs',
    badgeColor: '#111827',
    description: 'Moonshot AI 开放平台，支持 Kimi K2 与 Kimi Thinking。',
    descriptionEn: 'Moonshot AI platform supporting Kimi K2 and Kimi Thinking models.',
    defaultModels: [
      {
        id: 'kimi-k2-0711-preview',
        name: 'Kimi K2',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 128_000,
      },
      {
        id: 'kimi-thinking-preview',
        name: 'Kimi Thinking',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 128_000,
      },
    ],
  },
  {
    id: 'volcengine',
    provider: 'volcengine',
    name: '火山引擎方舟 (豆包 Ark)',
    nameEn: 'Volcengine Ark (Doubao)',
    category: 'china',
    protocol: 'chat-completions',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'ark-...',
    docsUrl: 'https://www.volcengine.com/docs/82379',
    badgeColor: '#0ea5e9',
    description: '火山引擎方舟大模型平台，支持豆包 Seed / Thinking 与自定义接入点 ID。',
    descriptionEn: 'Volcengine Ark platform supporting Doubao Seed, Thinking, and custom endpoint IDs.',
    defaultModels: [
      {
        id: 'doubao-seed-1-6-250615',
        name: 'Doubao Seed 1.6',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'ark_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 256_000,
      },
      {
        id: 'doubao-1-5-thinking-pro-250415',
        name: 'Doubao 1.5 Thinking Pro',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'ark_thinking',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 128_000,
      },
      {
        id: 'ark-code-latest',
        name: 'Ark Code Latest',
        enabled: false,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 128_000,
      },
    ],
  },
  {
    id: 'minimax',
    provider: 'minimax',
    name: 'MiniMax',
    nameEn: 'MiniMax',
    category: 'china',
    protocol: 'chat-completions',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'eyJ...',
    docsUrl: 'https://platform.minimaxi.com/document',
    badgeColor: '#ec4899',
    description: 'MiniMax 开放平台，支持超长上下文 MiniMax-M1 推理模型。',
    descriptionEn: 'MiniMax platform supporting long-context MiniMax-M1 reasoning models.',
    defaultModels: [
      {
        id: 'MiniMax-M1',
        name: 'MiniMax M1',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 1_000_000,
      },
      {
        id: 'MiniMax-Text-01',
        name: 'MiniMax Text 01',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 1_000_000,
      },
    ],
  },
  {
    id: 'opencodego',
    provider: 'opencodego',
    name: 'OpenCode Go',
    nameEn: 'OpenCode Go',
    category: 'china',
    protocol: 'chat-completions',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-...',
    docsUrl: 'https://opencode.ai/docs',
    badgeColor: '#14b8a6',
    description: 'OpenCode Go 统一接口，按模型显式选择 Chat Completions / Responses / Anthropic 协议。',
    descriptionEn: 'OpenCode Go unified gateway supporting explicit per-model protocols.',
    defaultModels: [
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 1_000_000,
      },
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        enabled: true,
        protocol: 'responses',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 1_000_000,
      },
    ],
  },

  // ---- global ----
  {
    id: 'openai',
    provider: 'openai',
    name: 'OpenAI',
    nameEn: 'OpenAI',
    category: 'global',
    protocol: 'responses',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-...',
    docsUrl: 'https://platform.openai.com/docs',
    badgeColor: '#10a37f',
    description: 'OpenAI 官方 API，支持 Responses API、GPT-5 / GPT-4.1 与 o3 / o4-mini 推理强度调节。',
    descriptionEn: 'Official OpenAI API supporting Responses API, GPT-5, GPT-4.1, and o3/o4-mini reasoning effort.',
    defaultModels: [
      {
        id: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        enabled: true,
        protocol: 'responses',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        supportsVision: true,
        contextWindow: 128_000,
      },
      {
        id: 'gpt-4.1',
        name: 'GPT-4.1',
        enabled: true,
        protocol: 'responses',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        supportsVision: true,
        contextWindow: 1_047_576,
      },
      {
        id: 'o3',
        name: 'OpenAI o3',
        enabled: true,
        protocol: 'responses',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 200_000,
      },
      {
        id: 'o4-mini',
        name: 'OpenAI o4-mini',
        enabled: true,
        protocol: 'responses',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 200_000,
      },
      {
        id: 'gpt-5',
        name: 'GPT-5',
        enabled: false,
        protocol: 'responses',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 400_000,
      },
    ],
  },
  {
    id: 'anthropic',
    provider: 'anthropic',
    name: 'Anthropic (Claude)',
    nameEn: 'Anthropic (Claude)',
    category: 'global',
    protocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-ant-...',
    docsUrl: 'https://docs.anthropic.com/',
    badgeColor: '#d97757',
    description: 'Anthropic 原生 Messages 协议，支持 Claude 4 / 3.7 Extended Thinking 预算调节。',
    descriptionEn: 'Native Anthropic Messages API with Extended Thinking budgets for Claude 4 and 3.7.',
    defaultModels: [
      {
        id: 'claude-sonnet-4-20250514',
        name: 'Claude Sonnet 4',
        enabled: true,
        protocol: 'anthropic-messages',
        supportsReasoning: true,
        reasoningWireMode: 'anthropic_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
        defaultReasoningEffort: 'off',
        supportsVision: true,
        contextWindow: 200_000,
      },
      {
        id: 'claude-opus-4-20250514',
        name: 'Claude Opus 4',
        enabled: true,
        protocol: 'anthropic-messages',
        supportsReasoning: true,
        reasoningWireMode: 'anthropic_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 200_000,
      },
      {
        id: 'claude-3-7-sonnet-latest',
        name: 'Claude 3.7 Sonnet',
        enabled: false,
        protocol: 'anthropic-messages',
        supportsReasoning: true,
        reasoningWireMode: 'anthropic_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
        defaultReasoningEffort: 'off',
        supportsVision: true,
        contextWindow: 200_000,
      },
    ],
  },
  {
    id: 'gemini',
    provider: 'gemini',
    name: 'Google Gemini',
    nameEn: 'Google Gemini',
    category: 'global',
    protocol: 'chat-completions',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'AIza...',
    docsUrl: 'https://ai.google.dev/gemini-api/docs/openai',
    badgeColor: '#4285f4',
    description: 'Google Gemini OpenAI 兼容接口，支持百万上下文与 2.5 Pro/Flash 思考控制。',
    descriptionEn: 'Google Gemini OpenAI-compatible endpoint with 1M context and 2.5 thinking controls.',
    defaultModels: [
      {
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'gemini_thinking',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 1_048_576,
      },
      {
        id: 'gemini-2.5-flash',
        name: 'Gemini 2.5 Flash',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'gemini_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'off',
        supportsVision: true,
        contextWindow: 1_048_576,
      },
    ],
  },
  {
    id: 'xai',
    provider: 'xai',
    name: 'xAI (Grok)',
    nameEn: 'xAI (Grok)',
    category: 'global',
    protocol: 'chat-completions',
    baseUrl: 'https://api.x.ai/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'xai-...',
    docsUrl: 'https://docs.x.ai/',
    badgeColor: '#18181b',
    description: 'xAI 官方接口，支持 Grok 3 与 Grok 3 Mini 推理强度调节。',
    descriptionEn: 'Official xAI API supporting Grok 3 and Grok 3 Mini reasoning effort.',
    defaultModels: [
      {
        id: 'grok-3',
        name: 'Grok 3',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 131_072,
      },
      {
        id: 'grok-3-mini',
        name: 'Grok 3 Mini',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'high'],
        defaultReasoningEffort: 'low',
        contextWindow: 131_072,
      },
    ],
  },

  // ---- router ----
  {
    id: 'openrouter',
    provider: 'openrouter',
    name: 'OpenRouter',
    nameEn: 'OpenRouter',
    category: 'router',
    protocol: 'chat-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-or-...',
    docsUrl: 'https://openrouter.ai/docs',
    badgeColor: '#7c3aed',
    description: '聚合路由平台，一个密钥接入 OpenAI / Anthropic / DeepSeek / Gemini 等数百模型。',
    descriptionEn: 'Multi-provider aggregator exposing OpenAI, Anthropic, DeepSeek, Gemini, and more via one key.',
    defaultModels: [
      {
        id: 'deepseek/deepseek-r1',
        name: 'DeepSeek R1',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 128_000,
      },
      {
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'off',
        supportsVision: true,
        contextWindow: 200_000,
      },
      {
        id: 'openai/o4-mini',
        name: 'OpenAI o4-mini',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        supportsVision: true,
        contextWindow: 200_000,
      },
    ],
  },
  {
    id: 'siliconflow',
    provider: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    nameEn: 'SiliconFlow',
    category: 'router',
    protocol: 'chat-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-...',
    docsUrl: 'https://docs.siliconflow.cn/',
    badgeColor: '#6d28d9',
    description: '国内高速开源模型聚合平台，提供 DeepSeek-R1/V3、QwQ 等满血托管模型。',
    descriptionEn: 'Domestic open-weight model router hosting DeepSeek-R1/V3, QwQ, and Qwen models.',
    defaultModels: [
      {
        id: 'deepseek-ai/DeepSeek-R1',
        name: 'DeepSeek-R1',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'deepseek_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 128_000,
      },
      {
        id: 'deepseek-ai/DeepSeek-V3',
        name: 'DeepSeek-V3',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 128_000,
      },
      {
        id: 'Qwen/QwQ-32B',
        name: 'QwQ-32B',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'qwen_thinking',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 131_072,
      },
    ],
  },

  // ---- local ----
  {
    id: 'ollama',
    provider: 'ollama',
    name: 'Ollama (本地)',
    nameEn: 'Ollama (Local)',
    category: 'local',
    protocol: 'chat-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyRequired: false,
    apiKeyPlaceholder: 'ollama (可选)',
    docsUrl: 'https://ollama.com/docs',
    badgeColor: '#374151',
    description: '本地 Ollama 服务（默认端口 11434），免 API Key 运行本地模型。',
    descriptionEn: 'Local Ollama server on port 11434 with no API key required.',
    defaultModels: [
      {
        id: 'deepseek-r1:8b',
        name: 'DeepSeek R1 8B',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'deepseek_thinking',
        reasoningEfforts: ['off', 'high'],
        defaultReasoningEffort: 'high',
        contextWindow: 128_000,
      },
      {
        id: 'qwen3:8b',
        name: 'Qwen3 8B',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'qwen_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 128_000,
      },
      {
        id: 'llama3.2',
        name: 'Llama 3.2',
        enabled: false,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 128_000,
      },
    ],
  },
  {
    id: 'lmstudio',
    provider: 'lmstudio',
    name: 'LM Studio (本地)',
    nameEn: 'LM Studio (Local)',
    category: 'local',
    protocol: 'chat-completions',
    baseUrl: 'http://127.0.0.1:1234/v1',
    apiKeyRequired: false,
    apiKeyPlaceholder: 'lm-studio (可选)',
    docsUrl: 'https://lmstudio.ai/docs',
    badgeColor: '#4f46e5',
    description: '本地 LM Studio OpenAI 兼容服务（默认端口 1234），免 API Key。',
    descriptionEn: 'Local LM Studio OpenAI-compatible server on port 1234 with no API key required.',
    defaultModels: [
      {
        id: 'local-model',
        name: 'Local Model',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 32_768,
      },
    ],
  },
  {
    id: 'magpie',
    provider: 'magpie',
    name: 'Magpie 本地网关',
    nameEn: 'Magpie Local Gateway',
    category: 'local',
    protocol: 'chat-completions',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKeyRequired: false,
    apiKeyPlaceholder: '可选，若网关启用鉴权请填写',
    docsUrl: 'https://github.com/yetone/magpie',
    badgeColor: '#f59e0b',
    description: '接入本地运行的 Magpie 多供应商 AI 网关（默认端口 3425），建议拉取远端模型列表。',
    descriptionEn: 'Connect to a local Magpie multi-provider AI gateway (default port 3425).',
    defaultModels: [
      {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: true,
        reasoningWireMode: 'openai_effort',
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
        contextWindow: 128_000,
      },
      {
        id: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        supportsVision: true,
        contextWindow: 128_000,
      },
    ],
  },
  {
    id: 'custom',
    provider: 'custom',
    name: '自定义 OpenAI 兼容',
    nameEn: 'Custom OpenAI-Compatible',
    category: 'local',
    protocol: 'chat-completions',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-...',
    badgeColor: '#64748b',
    description: '任意 OpenAI Chat Completions 或 Responses 兼容中转站 / 自建网关（如 One API、New API、vLLM）。',
    descriptionEn: 'Any OpenAI Chat Completions or Responses compatible relay or self-hosted gateway.',
    defaultModels: [
      {
        id: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        enabled: true,
        protocol: 'chat-completions',
        supportsReasoning: false,
        reasoningWireMode: 'none',
        contextWindow: 128_000,
      },
    ],
  },
  {
    id: 'custom-anthropic',
    provider: 'custom-anthropic',
    name: '自定义 Anthropic 兼容',
    nameEn: 'Custom Anthropic-Compatible',
    category: 'local',
    protocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    apiKeyRequired: true,
    apiKeyPlaceholder: 'sk-ant-...',
    badgeColor: '#b45309',
    description: '任意 Anthropic Messages 协议兼容中转站或代理服务。',
    descriptionEn: 'Any Anthropic Messages API compatible proxy or relay service.',
    defaultModels: [
      {
        id: 'claude-sonnet-4-20250514',
        name: 'Claude Sonnet 4',
        enabled: true,
        protocol: 'anthropic-messages',
        supportsReasoning: true,
        reasoningWireMode: 'anthropic_thinking',
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
        defaultReasoningEffort: 'off',
        supportsVision: true,
        contextWindow: 200_000,
      },
    ],
  },
];

export function getLlmProviderTemplate(idOrProvider: string): LlmProviderTemplate | undefined {
  const normalized: string = idOrProvider.trim().toLowerCase();
  if (!normalized) return undefined;
  const canonical: string = normalized === 'opencode-go' ? 'opencodego' : normalized;
  return LLM_PROVIDER_TEMPLATES.find((tpl) => tpl.id === canonical || tpl.provider === canonical);
}

function cloneModelConfig(model: LlmModelConfig, overrideId?: string, overrideProtocol?: LlmTransportProtocol): LlmModelConfig {
  return {
    ...model,
    ...(overrideId ? { id: overrideId } : {}),
    ...(overrideProtocol ? { protocol: overrideProtocol } : {}),
    ...(model.reasoningEfforts ? { reasoningEfforts: [...model.reasoningEfforts] } : {}),
  };
}

function inferWireModeForProvider(provider: string, protocol?: LlmTransportProtocol): ReasoningWireMode {
  if (protocol === 'anthropic-messages') return 'anthropic_thinking';
  switch (provider) {
    case 'anthropic':
    case 'custom-anthropic':
      return 'anthropic_thinking';
    case 'deepseek':
      return protocol === 'responses' ? 'openai_effort' : 'deepseek_thinking';
    case 'qwen':
      return 'qwen_thinking';
    case 'zhipu':
      return 'zhipu_thinking';
    case 'volcengine':
      return 'ark_thinking';
    case 'gemini':
      return 'gemini_thinking';
    default:
      return 'openai_effort';
  }
}

/**
 * Infer sensible capability & reasoning metadata for a remote-fetched or manually-entered model ID.
 * Mirrors workerconfig.InferModelCapabilities in Go.
 */
export function inferModelCapabilities(
  provider: string,
  modelId: string,
  protocol?: LlmTransportProtocol,
): LlmModelConfig {
  const trimmedId: string = modelId.trim();
  const normalizedProvider: string =
    provider.trim().toLowerCase() === 'opencode-go' ? 'opencodego' : provider.trim().toLowerCase();
  const lowerId: string = trimmedId.toLowerCase();

  // 1. Exact match in the matching provider template first.
  const matchedTemplate: LlmProviderTemplate | undefined = getLlmProviderTemplate(normalizedProvider);
  if (matchedTemplate) {
    const exactInProvider: LlmModelConfig | undefined = matchedTemplate.defaultModels.find(
      (m) => m.id.toLowerCase() === lowerId,
    );
    if (exactInProvider) {
      return cloneModelConfig(exactInProvider, trimmedId, protocol ?? exactInProvider.protocol);
    }
  }

  // 2. Exact match across any built-in template (useful for routers/relays).
  for (const tpl of LLM_PROVIDER_TEMPLATES) {
    const exact: LlmModelConfig | undefined = tpl.defaultModels.find((m) => m.id.toLowerCase() === lowerId);
    if (exact) {
      const cloned: LlmModelConfig = cloneModelConfig(exact, trimmedId, protocol ?? exact.protocol);
      if (normalizedProvider === 'openrouter' && cloned.supportsReasoning) {
        cloned.reasoningWireMode = 'openai_effort';
      }
      return cloned;
    }
  }

  // 3. Heuristic inference from stripped model name.
  const slashIdx: number = lowerId.lastIndexOf('/');
  const bare: string = slashIdx >= 0 ? lowerId.slice(slashIdx + 1) : lowerId;

  const supportsVision: boolean =
    !bare.startsWith('o3-mini') &&
    /(?:gpt-4o|gpt-4\.1|gpt-5|^o3(?:$|[-_.])|^o4(?:$|[-_.])|claude-3|claude-4|claude-(?:sonnet|opus|haiku)-4|gemini-|doubao-seed|qwen(?:\d+(?:\.\d+)?)?-vl|glm-4v|kimi-thinking|vision)/u.test(
      bare,
    );

  const base: LlmModelConfig = {
    id: trimmedId,
    enabled: true,
    ...(protocol ? { protocol } : {}),
    supportsReasoning: false,
    reasoningWireMode: 'none',
    ...(supportsVision ? { supportsVision: true } : {}),
    contextWindow: 128_000,
  };

  // Known budget preset context window override.
  const budgetPresetId: LlmModelPresetId | undefined = parseLlmModelId(trimmedId);
  if (budgetPresetId) {
    base.contextWindow = LLM_MODEL_BUDGET_PRESETS[budgetPresetId].totalContext;
  }

  // Anthropic Claude 3.7 / 4 thinking family
  if (
    /^claude-(?:3[.-]7|4|sonnet-4|opus-4)/u.test(bare) ||
    (bare.startsWith('claude-') && bare.includes('thinking'))
  ) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: normalizedProvider === 'openrouter' ? 'openai_effort' : 'anthropic_thinking',
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
      defaultReasoningEffort: 'off',
      supportsVision: true,
      contextWindow: 200_000,
    };
  }

  // OpenAI GPT-5 family
  if (/^gpt-5(?:[._-]|$)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: 'openai_effort',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
      supportsVision: true,
      contextWindow: budgetPresetId ? base.contextWindow : 400_000,
    };
  }

  // OpenAI o1 / o3 / o4 family
  if (/^o[134](?:[._-]|$)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: 'openai_effort',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
      contextWindow: 200_000,
    };
  }

  // DeepSeek V4 Flash / Pro
  if (/^deepseek-v4-(?:flash|pro)(?:[._-]|$)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: 'openai_effort',
      reasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: bare.includes('pro') ? 'high' : 'medium',
      contextWindow: 1_000_000,
    };
  }

  // DeepSeek R1 / Reasoner
  if (/deepseek-r1|deepseek-reasoner|(?:^|[-_/:])r1(?:[-_.:]|$)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: normalizedProvider === 'openrouter' ? 'openai_effort' : 'deepseek_thinking',
      reasoningEfforts: ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: 'high',
      contextWindow: 128_000,
    };
  }

  // Google Gemini 2.5 / 3 / thinking
  if (/^gemini-(?:2\.5|3)/u.test(bare) || (bare.startsWith('gemini-') && bare.includes('thinking'))) {
    const isFlash: boolean = bare.includes('flash');
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: normalizedProvider === 'openrouter' ? 'openai_effort' : 'gemini_thinking',
      reasoningEfforts: isFlash ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high'],
      defaultReasoningEffort: isFlash ? 'off' : 'medium',
      supportsVision: true,
      contextWindow: 1_048_576,
    };
  }

  // Qwen QwQ / QvQ / Qwen3 / DashScope plus/max
  if (/^(?:qwq|qvq|qwen3)(?:[-_.:]|$)/u.test(bare) || (normalizedProvider === 'qwen' && /^qwen-(?:plus|max)/u.test(bare))) {
    const alwaysOn: boolean = /^(?:qwq|qvq)/u.test(bare);
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: normalizedProvider === 'openrouter' ? 'openai_effort' : 'qwen_thinking',
      reasoningEfforts: alwaysOn ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: alwaysOn ? 'medium' : 'off',
      contextWindow: 131_072,
    };
  }

  // Zhipu GLM-Z1 / GLM-4.5
  if (/^glm-(?:z1|4\.5)/u.test(bare)) {
    const isZ1: boolean = bare.startsWith('glm-z1');
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: normalizedProvider === 'openrouter' ? 'openai_effort' : 'zhipu_thinking',
      reasoningEfforts: isZ1 ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: isZ1 ? 'high' : 'medium',
      contextWindow: 128_000,
    };
  }

  // Volcengine Doubao Seed / Thinking
  if (/^doubao-(?:seed|.*thinking)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: 'ark_thinking',
      reasoningEfforts: ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
      contextWindow: bare.startsWith('doubao-seed') ? 256_000 : 128_000,
    };
  }

  // xAI Grok 3 Mini / Grok 4
  if (/^grok-(?:3-mini|4)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: 'openai_effort',
      reasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'low',
      contextWindow: 131_072,
    };
  }

  // MiniMax M1
  if (/^minimax-m1/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: 'openai_effort',
      reasoningEfforts: ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
      contextWindow: 1_000_000,
    };
  }

  // Generic reasoning keywords (thinking / reasoner)
  if (/(?:thinking|reasoner)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: inferWireModeForProvider(normalizedProvider, protocol),
      reasoningEfforts: ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    };
  }

  // Context window hints for common non-reasoning models
  if (/^gpt-4\.1/u.test(bare)) {
    base.contextWindow = 1_047_576;
  } else if (/^minimax-text-01/u.test(bare) || /^deepseek-v4(?:$|[-_.])/u.test(bare)) {
    base.contextWindow = 1_000_000;
  } else if (/^claude-/u.test(bare)) {
    base.contextWindow = 200_000;
  }

  return base;
}

export function resolveLlmProviderApiKey(preset: LlmProviderPreset): string | undefined {
  const environmentNames: readonly string[] = [preset.apiKeyEnv, ...(preset.apiKeyAliases ?? [])];
  for (let environmentIndex: number = 0; environmentIndex < environmentNames.length; environmentIndex += 1) {
    const environmentName: string = environmentNames[environmentIndex]!;
    const value: string | undefined = process.env[environmentName]?.trim();
    if (value) return value;
  }
  return undefined;
}

export interface LlmConfig {
  enabled: boolean;
  provider: LlmProvider;
  /** Explicit wire protocol selected for this provider profile. */
  protocol: LlmTransportProtocol;
  /** Provider service base URL. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Optional reasoning intensity; currently emitted only for Responses API models. */
  effort?: LlmReasoningEffort;
  maxMessages: number;
  maxInputCharacters: number;
  maxOutputTokens: number;
  requestsPerWindow: number;
  rateLimitWindowSeconds: number;
  maxConcurrentRequests: number;
  /** Maximum time allowed for an LLM request, including streamed body reads. */
  requestTimeoutMs: number;
  /** Maximum bytes buffered from one provider response. */
  maxResponseBytes: number;
  /** Maximum queued or running analysis jobs retained for one application user. */
  maxQueuedJobsPerUser: number;
}

export const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 60_000 as const;
export const DEFAULT_LLM_MAX_RESPONSE_BYTES = 2_097_152 as const;
export const DEFAULT_LLM_MAX_QUEUED_JOBS_PER_USER = 8 as const;

/**
 * Provider-independent LLM budget definitions and model presets.
 *
 * Keep defaults, validation ceilings, and recognized model budgets together so
 * runtime paths cannot drift into separate context-limit tables.
 */
export const LLM_BUDGET_LIMITS = {
  inputCharacters: {
    minimum: 1_000,
    default: 1_050_000,
    maximum: 1_050_000,
  },
  outputTokens: {
    minimum: 128,
    default: 384_000,
    maximum: 384_000,
  },
} as const;

/** Budget used when a model has no known provider preset. */
export const LLM_UNKNOWN_MODEL_BUDGET = {
  maxInputCharacters: 1_000_000,
  maxOutputTokens: 100_000,
} as const;

/**
 * Model context/output budgets used by the analysis runtime.
 *
 * `maxInputCharacters` deliberately keeps the existing serialized-character
 * accounting used by ConversationAiService. It is a conservative input
 * budget, not a tokenizer-derived context-window measurement.
 */
export interface LlmModelBudget {
  maxInputCharacters: number;
  maxOutputTokens: number;
}

export interface LlmModelBudgetPreset extends LlmModelBudget {
  totalContext: number;
  protocol: LlmTransportProtocol;
}

/** Canonical model budgets with the wire protocol documented for each family. */
export const LLM_MODEL_BUDGET_PRESETS = {
  'gpt-4o-mini': {
    totalContext: 128_000,
    // Character accounting is deliberately below the token context limit,
    // leaving room for Chinese text, framing, and the maximum output.
    maxInputCharacters: 64_000,
    maxOutputTokens: 16_384,
    protocol: 'responses',
  },
  'deepseek-v4': {
    totalContext: 1_000_000,
    maxInputCharacters: 1_000_000,
    maxOutputTokens: 384_000,
    protocol: 'chat-completions',
  },
  'deepseek-v4-flash': {
    totalContext: 1_000_000,
    maxInputCharacters: 1_000_000,
    maxOutputTokens: 384_000,
    protocol: 'responses',
  },
  'deepseek-v4-pro': {
    totalContext: 1_000_000,
    maxInputCharacters: 1_000_000,
    maxOutputTokens: 384_000,
    protocol: 'responses',
  },
  'gpt-5.6-luna': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
    protocol: 'responses',
  },
  'gpt-5.6-terra': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
    protocol: 'responses',
  },
  'gpt-5.6-sol': {
    totalContext: 1_050_000,
    maxInputCharacters: 922_000,
    maxOutputTokens: 128_000,
    protocol: 'responses',
  },
} as const satisfies Readonly<Record<string, LlmModelBudgetPreset>>;

export type LlmModelPresetId = keyof typeof LLM_MODEL_BUDGET_PRESETS;

/** Remove provider decoration and normalize model IDs before family matching. */
export function normalizeLlmModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^opencode-go\//u, '');
}

/** Resolve a model ID to a canonical budget-family key, or undefined when unknown. */
export function parseLlmModelId(model: string): LlmModelPresetId | undefined {
  const normalized: string = normalizeLlmModelId(model);
  if (/^gpt-4o-mini(?:-\d{4}-\d{2}-\d{2})?$/u.test(normalized)) return 'gpt-4o-mini';
  if (/^deepseek-v4-flash(?:[-_.]|$)/u.test(normalized)) return 'deepseek-v4-flash';
  if (/^deepseek-v4-pro(?:[-_.]|$)/u.test(normalized)) return 'deepseek-v4-pro';
  if (/^deepseek-v4(?:[-_.]|$)/u.test(normalized)) return 'deepseek-v4';
  if (normalized === 'gpt-5.6-luna') return 'gpt-5.6-luna';
  if (normalized === 'gpt-5.6-terra') return 'gpt-5.6-terra';
  if (normalized === 'gpt-5.6-sol') return 'gpt-5.6-sol';
  return undefined;
}

/** Resolve a known model's declared protocol; unknown models remain explicit-only. */
export function resolveLlmModelProtocol(model: string): LlmTransportProtocol | undefined {
  const presetId: LlmModelPresetId | undefined = parseLlmModelId(model);
  return presetId ? LLM_MODEL_BUDGET_PRESETS[presetId].protocol : undefined;
}

/** Return the model preset, or the configured unknown-model budget. */
export function resolveLlmModelBudget(model: string): LlmModelBudget {
  const presetId: LlmModelPresetId | undefined = parseLlmModelId(model);
  if (presetId) {
    const preset: LlmModelBudgetPreset = LLM_MODEL_BUDGET_PRESETS[presetId];
    return {
      maxInputCharacters: preset.maxInputCharacters,
      maxOutputTokens: preset.maxOutputTokens,
    };
  }
  return {
    maxInputCharacters: LLM_UNKNOWN_MODEL_BUDGET.maxInputCharacters,
    maxOutputTokens: LLM_UNKNOWN_MODEL_BUDGET.maxOutputTokens,
  };
}

export interface LlmBudgetCeiling {
  maxInputCharacters: number;
  maxOutputTokens: number;
}

/**
 * Resolve the active model budget. Known model presets are authoritative;
 * configured values are the explicit budget for custom/unknown models.
 */
export function resolveEffectiveLlmBudget(model: string, ceiling: LlmBudgetCeiling): LlmModelBudget {
  if (parseLlmModelId(model)) return resolveLlmModelBudget(model);
  return {
    maxInputCharacters: ceiling.maxInputCharacters,
    maxOutputTokens: ceiling.maxOutputTokens,
  };
}

export interface LlmAnalysisOutputBudgets {
  requestTokens: number;
  mapTokens: number;
}

/** Use the active model budget for every analysis stage. */
export function resolveLlmAnalysisOutputBudgets(maxOutputTokens: number): LlmAnalysisOutputBudgets {
  return {
    requestTokens: maxOutputTokens,
    mapTokens: maxOutputTokens,
  };
}
