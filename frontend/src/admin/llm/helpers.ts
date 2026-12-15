import type {
  LlmModelConfig,
  LlmProviderTemplate,
  LlmTransportProtocol,
  ProviderTemplateCategory,
  ReasoningEffort,
  ReasoningWireMode,
} from '../../api/llmSettings';

export const PROTOCOL_LABELS: Readonly<Record<LlmTransportProtocol, string>> = {
  'chat-completions': 'Chat Completions',
  responses: 'Responses',
  'anthropic-messages': 'Anthropic Messages',
};

export const TEMPLATE_CATEGORY_ORDER: readonly ProviderTemplateCategory[] = [
  'china',
  'global',
  'router',
  'local',
];

/**
 * Client-side mirror of the 18 Magpie-inspired backend provider templates.
 * Used as a safe fallback when older API/mock responses omit `providerTemplates`.
 */
export const FALLBACK_PROVIDER_TEMPLATES: readonly LlmProviderTemplate[] = [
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

export function cloneModelConfig(
  model: LlmModelConfig,
  overrideId?: string,
  overrideProtocol?: LlmTransportProtocol,
): LlmModelConfig {
  return {
    ...model,
    ...(overrideId ? { id: overrideId } : {}),
    ...(overrideProtocol ? { protocol: overrideProtocol } : {}),
    ...(model.reasoningEfforts ? { reasoningEfforts: [...model.reasoningEfforts] } : {}),
  };
}

export function findProviderTemplate(
  templates: readonly LlmProviderTemplate[],
  templateId?: string | null,
  provider?: string | null,
): LlmProviderTemplate | undefined {
  const source: readonly LlmProviderTemplate[] =
    templates.length > 0 ? templates : FALLBACK_PROVIDER_TEMPLATES;
  const normalize = (value?: string | null): string => {
    const trimmed = (value ?? '').trim().toLowerCase();
    return trimmed === 'opencode-go' ? 'opencodego' : trimmed;
  };
  const tid = normalize(templateId);
  if (tid) {
    const byId = source.find((tpl) => tpl.id.toLowerCase() === tid);
    if (byId) return byId;
  }
  const prov = normalize(provider);
  if (prov) {
    return source.find((tpl) => tpl.id.toLowerCase() === prov || tpl.provider.toLowerCase() === prov);
  }
  return undefined;
}

export function inferWireModeForProvider(
  provider: string,
  protocol?: LlmTransportProtocol,
): ReasoningWireMode {
  if (protocol === 'anthropic-messages') return 'anthropic_thinking';
  switch (provider.trim().toLowerCase()) {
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

export function inferModelCapabilities(
  provider: string,
  modelId: string,
  protocol?: LlmTransportProtocol,
  templates: readonly LlmProviderTemplate[] = FALLBACK_PROVIDER_TEMPLATES,
): LlmModelConfig {
  const trimmedId = modelId.trim();
  const normalizedProvider =
    provider.trim().toLowerCase() === 'opencode-go' ? 'opencodego' : provider.trim().toLowerCase();
  const lowerId = trimmedId.toLowerCase();

  const matchedTemplate = findProviderTemplate(templates, normalizedProvider, normalizedProvider);
  if (matchedTemplate) {
    const exactInProvider = matchedTemplate.defaultModels.find((m) => m.id.toLowerCase() === lowerId);
    if (exactInProvider) {
      return cloneModelConfig(exactInProvider, trimmedId, protocol ?? exactInProvider.protocol);
    }
  }

  for (const tpl of templates) {
    const exact = tpl.defaultModels.find((m) => m.id.toLowerCase() === lowerId);
    if (exact) {
      const cloned = cloneModelConfig(exact, trimmedId, protocol ?? exact.protocol);
      if (normalizedProvider === 'openrouter' && cloned.supportsReasoning) {
        cloned.reasoningWireMode = 'openai_effort';
      }
      return cloned;
    }
  }

  const slashIdx = lowerId.lastIndexOf('/');
  const bare = slashIdx >= 0 ? lowerId.slice(slashIdx + 1) : lowerId;

  const supportsVision =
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

  if (/^gpt-5(?:[._-]|$)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: 'openai_effort',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
      supportsVision: true,
      contextWindow: 400_000,
    };
  }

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

  if (/^gemini-(?:2\.5|3)/u.test(bare) || (bare.startsWith('gemini-') && bare.includes('thinking'))) {
    const isFlash = bare.includes('flash');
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

  if (
    /^(?:qwq|qvq|qwen3)(?:[-_.:]|$)/u.test(bare) ||
    (normalizedProvider === 'qwen' && /^qwen-(?:plus|max)/u.test(bare))
  ) {
    const alwaysOn = /^(?:qwq|qvq)/u.test(bare);
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: normalizedProvider === 'openrouter' ? 'openai_effort' : 'qwen_thinking',
      reasoningEfforts: alwaysOn ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: alwaysOn ? 'medium' : 'off',
      contextWindow: 131_072,
    };
  }

  if (/^glm-(?:z1|4\.5)/u.test(bare)) {
    const isZ1 = bare.startsWith('glm-z1');
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: normalizedProvider === 'openrouter' ? 'openai_effort' : 'zhipu_thinking',
      reasoningEfforts: isZ1 ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: isZ1 ? 'high' : 'medium',
      contextWindow: 128_000,
    };
  }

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

  if (/(?:thinking|reasoner)/u.test(bare)) {
    return {
      ...base,
      supportsReasoning: true,
      reasoningWireMode: inferWireModeForProvider(normalizedProvider, protocol),
      reasoningEfforts: ['off', 'low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
    };
  }

  if (/^gpt-4\.1/u.test(bare)) {
    base.contextWindow = 1_047_576;
  } else if (/^minimax-text-01/u.test(bare) || /^deepseek-v4(?:$|[-_.])/u.test(bare)) {
    base.contextWindow = 1_000_000;
  } else if (/^claude-/u.test(bare)) {
    base.contextWindow = 200_000;
  }

  return base;
}

export function getTemplateName(template: LlmProviderTemplate, locale: string): string {
  return locale.toLowerCase().startsWith('en') ? template.nameEn || template.name : template.name;
}

export function getTemplateDescription(template: LlmProviderTemplate, locale: string): string {
  return locale.toLowerCase().startsWith('en')
    ? template.descriptionEn || template.description
    : template.description;
}

export function getProviderMonogram(name: string, fallback = 'AI'): string {
  const cleaned = name.trim();
  if (!cleaned) return fallback.slice(0, 2).toUpperCase();
  const ascii = cleaned.match(/[A-Za-z0-9]+/g);
  if (ascii && ascii.length >= 2) {
    return `${ascii[0]![0]}${ascii[1]![0]}`.toUpperCase();
  }
  if (ascii && ascii[0] && ascii[0].length >= 2 && /^[A-Za-z0-9]/.test(cleaned)) {
    return ascii[0].slice(0, 2).toUpperCase();
  }
  return cleaned.slice(0, 1).toUpperCase();
}

export function formatContextWindow(tokens?: number | null): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    const rounded = Math.abs(millions - Math.round(millions)) < 0.08 ? Math.round(millions) : Number(millions.toFixed(1));
    return `${rounded}M`;
  }
  if (tokens >= 1_000) {
    const thousands = Math.round(tokens / 1_024);
    const exactK = tokens % 1_000 === 0 ? tokens / 1_000 : thousands;
    return `${exactK}K`;
  }
  return String(tokens);
}

export function maskApiKey(value: string): string {
  if (value.length <= 8) return `${value.slice(0, 2)}…${value.slice(-2)}`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function normalizeEffortsOrder(efforts: readonly ReasoningEffort[]): ReasoningEffort[] {
  const order: readonly ReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'max'];
  const set = new Set<ReasoningEffort>(efforts);
  return order.filter((item) => set.has(item));
}
