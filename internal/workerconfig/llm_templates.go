package workerconfig

import (
	"regexp"
	"slices"
	"strings"
)

// ReasoningEfforts enumerates all supported reasoning effort tiers.
var ReasoningEfforts = []string{"off", "minimal", "low", "medium", "high", "max"}

// ReasoningWireModes enumerates all supported provider reasoning wire encodings.
var ReasoningWireModes = []string{
	"none",
	"openai_effort",
	"deepseek_thinking",
	"anthropic_thinking",
	"gemini_thinking",
	"qwen_thinking",
	"zhipu_thinking",
	"ark_thinking",
}

// ProviderTemplateCategories enumerates built-in template categories.
var ProviderTemplateCategories = []string{"china", "global", "router", "local"}

// LLMModelConfig mirrors src/llm/config.ts LlmModelConfig.
type LLMModelConfig struct {
	ID                     string   `json:"id"`
	Name                   string   `json:"name,omitempty"`
	Enabled                bool     `json:"enabled"`
	Protocol               string   `json:"protocol,omitempty"`
	SupportsReasoning      bool     `json:"supportsReasoning"`
	ReasoningWireMode      string   `json:"reasoningWireMode,omitempty"`
	ReasoningEfforts       []string `json:"reasoningEfforts,omitempty"`
	DefaultReasoningEffort string   `json:"defaultReasoningEffort,omitempty"`
	SupportsVision         bool     `json:"supportsVision,omitempty"`
	ContextWindow          int      `json:"contextWindow,omitempty"`
}

// LLMProviderTemplate mirrors src/llm/config.ts LlmProviderTemplate.
type LLMProviderTemplate struct {
	ID                string           `json:"id"`
	Provider          string           `json:"provider"`
	Name              string           `json:"name"`
	NameEn            string           `json:"nameEn"`
	Category          string           `json:"category"`
	Protocol          string           `json:"protocol"`
	BaseURL           string           `json:"baseUrl"`
	APIKeyRequired    bool             `json:"apiKeyRequired"`
	APIKeyPlaceholder string           `json:"apiKeyPlaceholder,omitempty"`
	DocsURL           string           `json:"docsUrl,omitempty"`
	BadgeColor        string           `json:"badgeColor,omitempty"`
	Description       string           `json:"description"`
	DescriptionEn     string           `json:"descriptionEn"`
	DefaultModels     []LLMModelConfig `json:"defaultModels"`
}

// LLMJobParams mirrors src/llm/config.ts LlmJobParams.
type LLMJobParams struct {
	Temperature *float64 `json:"temperature,omitempty"`
	MaxTokens   *int     `json:"maxTokens,omitempty"`
}

func IsValidReasoningEffort(v string) bool {
	return slices.Contains(ReasoningEfforts, v)
}

func IsValidReasoningWireMode(v string) bool {
	return slices.Contains(ReasoningWireModes, v)
}

var llmProviderTemplates = []LLMProviderTemplate{
	// ---- china ----
	{
		ID:                "deepseek",
		Provider:          "deepseek",
		Name:              "DeepSeek",
		NameEn:            "DeepSeek",
		Category:          "china",
		Protocol:          "chat-completions",
		BaseURL:           "https://api.deepseek.com/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-...",
		DocsURL:           "https://api-docs.deepseek.com/",
		BadgeColor:        "#4d6bfe",
		Description:       "深度求索官方 API，支持 V3 / R1 推理及 V4 Responses 系列模型。",
		DescriptionEn:     "Official DeepSeek API supporting V3, R1 reasoning, and V4 Responses models.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                "deepseek-chat",
				Name:              "DeepSeek Chat (V3)",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     128000,
			},
			{
				ID:                     "deepseek-reasoner",
				Name:                   "DeepSeek Reasoner (R1)",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "deepseek_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          128000,
			},
			{
				ID:                     "deepseek-v4-flash",
				Name:                   "DeepSeek V4 Flash",
				Enabled:                true,
				Protocol:               "responses",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          1000000,
			},
			{
				ID:                     "deepseek-v4-pro",
				Name:                   "DeepSeek V4 Pro",
				Enabled:                false,
				Protocol:               "responses",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          1000000,
			},
		},
	},
	{
		ID:                "qwen",
		Provider:          "qwen",
		Name:              "通义千问 (DashScope)",
		NameEn:            "Qwen (DashScope)",
		Category:          "china",
		Protocol:          "chat-completions",
		BaseURL:           "https://dashscope.aliyuncs.com/compatible-mode/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-...",
		DocsURL:           "https://help.aliyun.com/zh/model-studio/",
		BadgeColor:        "#6366f1",
		Description:       "阿里云百炼通义千问 OpenAI 兼容接口，支持 Qwen3 / QwQ 深度思考开关。",
		DescriptionEn:     "Alibaba Cloud DashScope OpenAI-compatible API with Qwen3 / QwQ thinking support.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "qwen-plus",
				Name:                   "Qwen Plus",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "qwen_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "off",
				ContextWindow:          131072,
			},
			{
				ID:                     "qwen-max",
				Name:                   "Qwen Max",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "qwen_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "off",
				ContextWindow:          131072,
			},
			{
				ID:                     "qwq-plus",
				Name:                   "QwQ Plus",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "qwen_thinking",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          131072,
			},
			{
				ID:                     "qwen3-235b-a22b",
				Name:                   "Qwen3 235B A22B",
				Enabled:                false,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "qwen_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          131072,
			},
		},
	},
	{
		ID:                "zhipu",
		Provider:          "zhipu",
		Name:              "智谱 AI (GLM)",
		NameEn:            "Zhipu AI (GLM)",
		Category:          "china",
		Protocol:          "chat-completions",
		BaseURL:           "https://open.bigmodel.cn/api/paas/v4",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "id.secret",
		DocsURL:           "https://open.bigmodel.cn/dev/api",
		BadgeColor:        "#3b82f6",
		Description:       "智谱开放平台 GLM 系列与 Z1 推理模型。",
		DescriptionEn:     "Zhipu AI open platform supporting GLM-4.5 and Z1 reasoning models.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "glm-4.5",
				Name:                   "GLM-4.5",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "zhipu_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          128000,
			},
			{
				ID:                     "glm-4.5-air",
				Name:                   "GLM-4.5 Air",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "zhipu_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "off",
				ContextWindow:          128000,
			},
			{
				ID:                     "glm-z1-air",
				Name:                   "GLM-Z1 Air",
				Enabled:                false,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "zhipu_thinking",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          128000,
			},
		},
	},
	{
		ID:                "moonshot",
		Provider:          "moonshot",
		Name:              "月之暗面 (Kimi)",
		NameEn:            "Moonshot (Kimi)",
		Category:          "china",
		Protocol:          "chat-completions",
		BaseURL:           "https://api.moonshot.cn/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-...",
		DocsURL:           "https://platform.moonshot.cn/docs",
		BadgeColor:        "#111827",
		Description:       "Moonshot AI 开放平台，支持 Kimi K2 与 Kimi Thinking。",
		DescriptionEn:     "Moonshot AI platform supporting Kimi K2 and Kimi Thinking models.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                "kimi-k2-0711-preview",
				Name:              "Kimi K2",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     128000,
			},
			{
				ID:                     "kimi-thinking-preview",
				Name:                   "Kimi Thinking",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          128000,
			},
		},
	},
	{
		ID:                "volcengine",
		Provider:          "volcengine",
		Name:              "火山引擎方舟 (豆包 Ark)",
		NameEn:            "Volcengine Ark (Doubao)",
		Category:          "china",
		Protocol:          "chat-completions",
		BaseURL:           "https://ark.cn-beijing.volces.com/api/v3",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "ark-...",
		DocsURL:           "https://www.volcengine.com/docs/82379",
		BadgeColor:        "#0ea5e9",
		Description:       "火山引擎方舟大模型平台，支持豆包 Seed / Thinking 与自定义接入点 ID。",
		DescriptionEn:     "Volcengine Ark platform supporting Doubao Seed, Thinking, and custom endpoint IDs.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "doubao-seed-1-6-250615",
				Name:                   "Doubao Seed 1.6",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "ark_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          256000,
			},
			{
				ID:                     "doubao-1-5-thinking-pro-250415",
				Name:                   "Doubao 1.5 Thinking Pro",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "ark_thinking",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          128000,
			},
			{
				ID:                "ark-code-latest",
				Name:              "Ark Code Latest",
				Enabled:           false,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     128000,
			},
		},
	},
	{
		ID:                "minimax",
		Provider:          "minimax",
		Name:              "MiniMax",
		NameEn:            "MiniMax",
		Category:          "china",
		Protocol:          "chat-completions",
		BaseURL:           "https://api.minimaxi.com/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "eyJ...",
		DocsURL:           "https://platform.minimaxi.com/document",
		BadgeColor:        "#ec4899",
		Description:       "MiniMax 开放平台，支持超长上下文 MiniMax-M1 推理模型。",
		DescriptionEn:     "MiniMax platform supporting long-context MiniMax-M1 reasoning models.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "MiniMax-M1",
				Name:                   "MiniMax M1",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          1000000,
			},
			{
				ID:                "MiniMax-Text-01",
				Name:              "MiniMax Text 01",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     1000000,
			},
		},
	},
	{
		ID:                "opencodego",
		Provider:          "opencodego",
		Name:              "OpenCode Go",
		NameEn:            "OpenCode Go",
		Category:          "china",
		Protocol:          "chat-completions",
		BaseURL:           "https://opencode.ai/zen/go/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-...",
		DocsURL:           "https://opencode.ai/docs",
		BadgeColor:        "#14b8a6",
		Description:       "OpenCode Go 统一接口，按模型显式选择 Chat Completions / Responses / Anthropic 协议。",
		DescriptionEn:     "OpenCode Go unified gateway supporting explicit per-model protocols.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "deepseek-v4-flash",
				Name:                   "DeepSeek V4 Flash",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          1000000,
			},
			{
				ID:                     "deepseek-v4-pro",
				Name:                   "DeepSeek V4 Pro",
				Enabled:                true,
				Protocol:               "responses",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          1000000,
			},
		},
	},

	// ---- global ----
	{
		ID:                "openai",
		Provider:          "openai",
		Name:              "OpenAI",
		NameEn:            "OpenAI",
		Category:          "global",
		Protocol:          "responses",
		BaseURL:           "https://api.openai.com/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-...",
		DocsURL:           "https://platform.openai.com/docs",
		BadgeColor:        "#10a37f",
		Description:       "OpenAI 官方 API，支持 Responses API、GPT-5 / GPT-4.1 与 o3 / o4-mini 推理强度调节。",
		DescriptionEn:     "Official OpenAI API supporting Responses API, GPT-5, GPT-4.1, and o3/o4-mini reasoning effort.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                "gpt-4o-mini",
				Name:              "GPT-4o mini",
				Enabled:           true,
				Protocol:          "responses",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				SupportsVision:    true,
				ContextWindow:     128000,
			},
			{
				ID:                "gpt-4.1",
				Name:              "GPT-4.1",
				Enabled:           true,
				Protocol:          "responses",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				SupportsVision:    true,
				ContextWindow:     1047576,
			},
			{
				ID:                     "o3",
				Name:                   "OpenAI o3",
				Enabled:                true,
				Protocol:               "responses",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
			{
				ID:                     "o4-mini",
				Name:                   "OpenAI o4-mini",
				Enabled:                true,
				Protocol:               "responses",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
			{
				ID:                     "gpt-5",
				Name:                   "GPT-5",
				Enabled:                false,
				Protocol:               "responses",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"minimal", "low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          400000,
			},
		},
	},
	{
		ID:                "anthropic",
		Provider:          "anthropic",
		Name:              "Anthropic (Claude)",
		NameEn:            "Anthropic (Claude)",
		Category:          "global",
		Protocol:          "anthropic-messages",
		BaseURL:           "https://api.anthropic.com",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-ant-...",
		DocsURL:           "https://docs.anthropic.com/",
		BadgeColor:        "#d97757",
		Description:       "Anthropic 原生 Messages 协议，支持 Claude 4 / 3.7 Extended Thinking 预算调节。",
		DescriptionEn:     "Native Anthropic Messages API with Extended Thinking budgets for Claude 4 and 3.7.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "claude-sonnet-4-20250514",
				Name:                   "Claude Sonnet 4",
				Enabled:                true,
				Protocol:               "anthropic-messages",
				SupportsReasoning:      true,
				ReasoningWireMode:      "anthropic_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high", "max"},
				DefaultReasoningEffort: "off",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
			{
				ID:                     "claude-opus-4-20250514",
				Name:                   "Claude Opus 4",
				Enabled:                true,
				Protocol:               "anthropic-messages",
				SupportsReasoning:      true,
				ReasoningWireMode:      "anthropic_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high", "max"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
			{
				ID:                     "claude-3-7-sonnet-latest",
				Name:                   "Claude 3.7 Sonnet",
				Enabled:                false,
				Protocol:               "anthropic-messages",
				SupportsReasoning:      true,
				ReasoningWireMode:      "anthropic_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high", "max"},
				DefaultReasoningEffort: "off",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
		},
	},
	{
		ID:                "gemini",
		Provider:          "gemini",
		Name:              "Google Gemini",
		NameEn:            "Google Gemini",
		Category:          "global",
		Protocol:          "chat-completions",
		BaseURL:           "https://generativelanguage.googleapis.com/v1beta/openai",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "AIza...",
		DocsURL:           "https://ai.google.dev/gemini-api/docs/openai",
		BadgeColor:        "#4285f4",
		Description:       "Google Gemini OpenAI 兼容接口，支持百万上下文与 2.5 Pro/Flash 思考控制。",
		DescriptionEn:     "Google Gemini OpenAI-compatible endpoint with 1M context and 2.5 thinking controls.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "gemini-2.5-pro",
				Name:                   "Gemini 2.5 Pro",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "gemini_thinking",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          1048576,
			},
			{
				ID:                     "gemini-2.5-flash",
				Name:                   "Gemini 2.5 Flash",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "gemini_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "off",
				SupportsVision:         true,
				ContextWindow:          1048576,
			},
		},
	},
	{
		ID:                "xai",
		Provider:          "xai",
		Name:              "xAI (Grok)",
		NameEn:            "xAI (Grok)",
		Category:          "global",
		Protocol:          "chat-completions",
		BaseURL:           "https://api.x.ai/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "xai-...",
		DocsURL:           "https://docs.x.ai/",
		BadgeColor:        "#18181b",
		Description:       "xAI 官方接口，支持 Grok 3 与 Grok 3 Mini 推理强度调节。",
		DescriptionEn:     "Official xAI API supporting Grok 3 and Grok 3 Mini reasoning effort.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                "grok-3",
				Name:              "Grok 3",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     131072,
			},
			{
				ID:                     "grok-3-mini",
				Name:                   "Grok 3 Mini",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "high"},
				DefaultReasoningEffort: "low",
				ContextWindow:          131072,
			},
		},
	},

	// ---- router ----
	{
		ID:                "openrouter",
		Provider:          "openrouter",
		Name:              "OpenRouter",
		NameEn:            "OpenRouter",
		Category:          "router",
		Protocol:          "chat-completions",
		BaseURL:           "https://openrouter.ai/api/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-or-...",
		DocsURL:           "https://openrouter.ai/docs",
		BadgeColor:        "#7c3aed",
		Description:       "聚合路由平台，一个密钥接入 OpenAI / Anthropic / DeepSeek / Gemini 等数百模型。",
		DescriptionEn:     "Multi-provider aggregator exposing OpenAI, Anthropic, DeepSeek, Gemini, and more via one key.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "deepseek/deepseek-r1",
				Name:                   "DeepSeek R1",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          128000,
			},
			{
				ID:                     "anthropic/claude-sonnet-4",
				Name:                   "Claude Sonnet 4",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "off",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
			{
				ID:                     "openai/o4-mini",
				Name:                   "OpenAI o4-mini",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
		},
	},
	{
		ID:                "siliconflow",
		Provider:          "siliconflow",
		Name:              "硅基流动 (SiliconFlow)",
		NameEn:            "SiliconFlow",
		Category:          "router",
		Protocol:          "chat-completions",
		BaseURL:           "https://api.siliconflow.cn/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-...",
		DocsURL:           "https://docs.siliconflow.cn/",
		BadgeColor:        "#6d28d9",
		Description:       "国内高速开源模型聚合平台，提供 DeepSeek-R1/V3、QwQ 等满血托管模型。",
		DescriptionEn:     "Domestic open-weight model router hosting DeepSeek-R1/V3, QwQ, and Qwen models.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "deepseek-ai/DeepSeek-R1",
				Name:                   "DeepSeek-R1",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "deepseek_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          128000,
			},
			{
				ID:                "deepseek-ai/DeepSeek-V3",
				Name:              "DeepSeek-V3",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     128000,
			},
			{
				ID:                     "Qwen/QwQ-32B",
				Name:                   "QwQ-32B",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "qwen_thinking",
				ReasoningEfforts:       []string{"low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          131072,
			},
		},
	},

	// ---- local ----
	{
		ID:                "ollama",
		Provider:          "ollama",
		Name:              "Ollama (本地)",
		NameEn:            "Ollama (Local)",
		Category:          "local",
		Protocol:          "chat-completions",
		BaseURL:           "http://127.0.0.1:11434/v1",
		APIKeyRequired:    false,
		APIKeyPlaceholder: "ollama (可选)",
		DocsURL:           "https://ollama.com/docs",
		BadgeColor:        "#374151",
		Description:       "本地 Ollama 服务（默认端口 11434），免 API Key 运行本地模型。",
		DescriptionEn:     "Local Ollama server on port 11434 with no API key required.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "deepseek-r1:8b",
				Name:                   "DeepSeek R1 8B",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "deepseek_thinking",
				ReasoningEfforts:       []string{"off", "high"},
				DefaultReasoningEffort: "high",
				ContextWindow:          128000,
			},
			{
				ID:                     "qwen3:8b",
				Name:                   "Qwen3 8B",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "qwen_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          128000,
			},
			{
				ID:                "llama3.2",
				Name:              "Llama 3.2",
				Enabled:           false,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     128000,
			},
		},
	},
	{
		ID:                "lmstudio",
		Provider:          "lmstudio",
		Name:              "LM Studio (本地)",
		NameEn:            "LM Studio (Local)",
		Category:          "local",
		Protocol:          "chat-completions",
		BaseURL:           "http://127.0.0.1:1234/v1",
		APIKeyRequired:    false,
		APIKeyPlaceholder: "lm-studio (可选)",
		DocsURL:           "https://lmstudio.ai/docs",
		BadgeColor:        "#4f46e5",
		Description:       "本地 LM Studio OpenAI 兼容服务（默认端口 1234），免 API Key。",
		DescriptionEn:     "Local LM Studio OpenAI-compatible server on port 1234 with no API key required.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                "local-model",
				Name:              "Local Model",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     32768,
			},
		},
	},
	{
		ID:                "magpie",
		Provider:          "magpie",
		Name:              "Magpie 本地网关",
		NameEn:            "Magpie Local Gateway",
		Category:          "local",
		Protocol:          "chat-completions",
		BaseURL:           "http://127.0.0.1:3425/v1",
		APIKeyRequired:    false,
		APIKeyPlaceholder: "可选，若网关启用鉴权请填写",
		DocsURL:           "https://github.com/yetone/magpie",
		BadgeColor:        "#f59e0b",
		Description:       "接入本地运行的 Magpie 多供应商 AI 网关（默认端口 3425），建议拉取远端模型列表。",
		DescriptionEn:     "Connect to a local Magpie multi-provider AI gateway (default port 3425).",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "deepseek-reasoner",
				Name:                   "DeepSeek Reasoner",
				Enabled:                true,
				Protocol:               "chat-completions",
				SupportsReasoning:      true,
				ReasoningWireMode:      "openai_effort",
				ReasoningEfforts:       []string{"off", "low", "medium", "high"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          128000,
			},
			{
				ID:                "gpt-4o-mini",
				Name:              "GPT-4o mini",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				SupportsVision:    true,
				ContextWindow:     128000,
			},
		},
	},
	{
		ID:                "custom",
		Provider:          "custom",
		Name:              "自定义 OpenAI 兼容",
		NameEn:            "Custom OpenAI-Compatible",
		Category:          "local",
		Protocol:          "chat-completions",
		BaseURL:           "https://api.openai.com/v1",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-...",
		BadgeColor:        "#64748b",
		Description:       "任意 OpenAI Chat Completions 或 Responses 兼容中转站 / 自建网关（如 One API、New API、vLLM）。",
		DescriptionEn:     "Any OpenAI Chat Completions or Responses compatible relay or self-hosted gateway.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                "gpt-4o-mini",
				Name:              "GPT-4o mini",
				Enabled:           true,
				Protocol:          "chat-completions",
				SupportsReasoning: false,
				ReasoningWireMode: "none",
				ContextWindow:     128000,
			},
		},
	},
	{
		ID:                "custom-anthropic",
		Provider:          "custom-anthropic",
		Name:              "自定义 Anthropic 兼容",
		NameEn:            "Custom Anthropic-Compatible",
		Category:          "local",
		Protocol:          "anthropic-messages",
		BaseURL:           "https://api.anthropic.com",
		APIKeyRequired:    true,
		APIKeyPlaceholder: "sk-ant-...",
		BadgeColor:        "#b45309",
		Description:       "任意 Anthropic Messages 协议兼容中转站或代理服务。",
		DescriptionEn:     "Any Anthropic Messages API compatible proxy or relay service.",
		DefaultModels: []LLMModelConfig{
			{
				ID:                     "claude-sonnet-4-20250514",
				Name:                   "Claude Sonnet 4",
				Enabled:                true,
				Protocol:               "anthropic-messages",
				SupportsReasoning:      true,
				ReasoningWireMode:      "anthropic_thinking",
				ReasoningEfforts:       []string{"off", "low", "medium", "high", "max"},
				DefaultReasoningEffort: "off",
				SupportsVision:         true,
				ContextWindow:          200000,
			},
		},
	},
}

func cloneLLMModelConfig(m LLMModelConfig, overrideID, overrideProtocol string) LLMModelConfig {
	out := m
	if overrideID != "" {
		out.ID = overrideID
	}
	if overrideProtocol != "" {
		out.Protocol = overrideProtocol
	}
	if len(m.ReasoningEfforts) > 0 {
		out.ReasoningEfforts = append([]string(nil), m.ReasoningEfforts...)
	}
	return out
}

func cloneLLMProviderTemplate(t LLMProviderTemplate) LLMProviderTemplate {
	out := t
	out.DefaultModels = make([]LLMModelConfig, len(t.DefaultModels))
	for i, m := range t.DefaultModels {
		out.DefaultModels[i] = cloneLLMModelConfig(m, "", "")
	}
	return out
}

// LLMProviderTemplates returns a copy of all built-in Magpie-inspired provider templates.
func LLMProviderTemplates() []LLMProviderTemplate {
	out := make([]LLMProviderTemplate, len(llmProviderTemplates))
	for i, t := range llmProviderTemplates {
		out[i] = cloneLLMProviderTemplate(t)
	}
	return out
}

// FindLLMProviderTemplate looks up a built-in template by template ID or provider slug.
func FindLLMProviderTemplate(idOrProvider string) (LLMProviderTemplate, bool) {
	normalized := strings.ToLower(strings.TrimSpace(idOrProvider))
	if normalized == "" {
		return LLMProviderTemplate{}, false
	}
	if normalized == "opencode-go" {
		normalized = "opencodego"
	}
	for _, t := range llmProviderTemplates {
		if t.ID == normalized || t.Provider == normalized {
			return cloneLLMProviderTemplate(t), true
		}
	}
	return LLMProviderTemplate{}, false
}

var (
	reVisionModel         = regexp.MustCompile(`(gpt-4o|gpt-4\.1|gpt-5|^o3($|[-_.])|^o4($|[-_.])|claude-3|claude-4|claude-(sonnet|opus|haiku)-4|gemini-|doubao-seed|qwen(\d+(\.\d+)?)?-vl|glm-4v|kimi-thinking|vision)`)
	reClaudeThinking      = regexp.MustCompile(`^claude-(3[.-]7|4|sonnet-4|opus-4)`)
	reGPT5                = regexp.MustCompile(`^gpt-5([._-]|$)`)
	reOpenAIOSeries       = regexp.MustCompile(`^o[134]([._-]|$)`)
	reDeepSeekV4          = regexp.MustCompile(`^deepseek-v4-(flash|pro)([._-]|$)`)
	reDeepSeekR1          = regexp.MustCompile(`deepseek-r1|deepseek-reasoner|(^|[-_/:])r1([-_.:]|$)`)
	reGeminiThinking      = regexp.MustCompile(`^gemini-(2\.5|3)`)
	reQwenThinking        = regexp.MustCompile(`^(qwq|qvq|qwen3)([-_.:]|$)`)
	reQwenPlusMax         = regexp.MustCompile(`^qwen-(plus|max)`)
	reZhipuThinking       = regexp.MustCompile(`^glm-(z1|4\.5)`)
	reDoubaoThinking      = regexp.MustCompile(`^doubao-(seed|.*thinking)`)
	reGrokThinking        = regexp.MustCompile(`^grok-(3-mini|4)`)
	reMiniMaxM1           = regexp.MustCompile(`^minimax-m1`)
	reGenericReasoning    = regexp.MustCompile(`(thinking|reasoner)`)
	reGPT41               = regexp.MustCompile(`^gpt-4\.1`)
	reDeepSeekV4Base      = regexp.MustCompile(`^deepseek-v4($|[-_.])`)
	reGPT56Family         = regexp.MustCompile(`^gpt-5\.6-(luna|terra|sol)$`)
)

func inferWireModeForProvider(provider, protocol string) string {
	if protocol == "anthropic-messages" {
		return "anthropic_thinking"
	}
	switch provider {
	case "anthropic", "custom-anthropic":
		return "anthropic_thinking"
	case "deepseek":
		if protocol == "responses" {
			return "openai_effort"
		}
		return "deepseek_thinking"
	case "qwen":
		return "qwen_thinking"
	case "zhipu":
		return "zhipu_thinking"
	case "volcengine":
		return "ark_thinking"
	case "gemini":
		return "gemini_thinking"
	default:
		return "openai_effort"
	}
}

// InferModelCapabilities infers sensible reasoning/vision/context defaults for a model ID.
// Mirrors src/llm/config.ts inferModelCapabilities.
func InferModelCapabilities(provider, modelID, protocol string) LLMModelConfig {
	trimmedID := strings.TrimSpace(modelID)
	normalizedProvider := strings.ToLower(strings.TrimSpace(provider))
	if normalizedProvider == "opencode-go" {
		normalizedProvider = "opencodego"
	}
	lowerID := strings.ToLower(trimmedID)

	// 1. Exact match in matching provider template.
	if tpl, ok := FindLLMProviderTemplate(normalizedProvider); ok {
		for _, m := range tpl.DefaultModels {
			if strings.ToLower(m.ID) == lowerID {
				p := protocol
				if p == "" {
					p = m.Protocol
				}
				return cloneLLMModelConfig(m, trimmedID, p)
			}
		}
	}

	// 2. Exact match across any built-in template.
	for _, tpl := range llmProviderTemplates {
		for _, m := range tpl.DefaultModels {
			if strings.ToLower(m.ID) == lowerID {
				p := protocol
				if p == "" {
					p = m.Protocol
				}
				cloned := cloneLLMModelConfig(m, trimmedID, p)
				if normalizedProvider == "openrouter" && cloned.SupportsReasoning {
					cloned.ReasoningWireMode = "openai_effort"
				}
				return cloned
			}
		}
	}

	// 3. Heuristic inference from stripped model name.
	bare := lowerID
	if idx := strings.LastIndex(bare, "/"); idx >= 0 {
		bare = bare[idx+1:]
	}

	out := LLMModelConfig{
		ID:                trimmedID,
		Enabled:           true,
		Protocol:          protocol,
		SupportsReasoning: false,
		ReasoningWireMode: "none",
		SupportsVision:    !strings.HasPrefix(bare, "o3-mini") && reVisionModel.MatchString(bare),
		ContextWindow:     128000,
	}

	// Known budget preset context windows.
	strippedOpenCode := strings.TrimPrefix(lowerID, "opencode-go/")
	if reGPT56Family.MatchString(strippedOpenCode) {
		out.ContextWindow = 1050000
	} else if strings.HasPrefix(strippedOpenCode, "deepseek-v4") {
		out.ContextWindow = 1000000
	}

	// Anthropic Claude 3.7 / 4 thinking family.
	if reClaudeThinking.MatchString(bare) || (strings.HasPrefix(bare, "claude-") && strings.Contains(bare, "thinking")) {
		wire := "anthropic_thinking"
		if normalizedProvider == "openrouter" {
			wire = "openai_effort"
		}
		out.SupportsReasoning = true
		out.ReasoningWireMode = wire
		out.ReasoningEfforts = []string{"off", "low", "medium", "high", "max"}
		out.DefaultReasoningEffort = "off"
		out.SupportsVision = true
		out.ContextWindow = 200000
		return out
	}

	// OpenAI GPT-5 family.
	if reGPT5.MatchString(bare) {
		out.SupportsReasoning = true
		out.ReasoningWireMode = "openai_effort"
		out.ReasoningEfforts = []string{"minimal", "low", "medium", "high"}
		out.DefaultReasoningEffort = "medium"
		out.SupportsVision = true
		if !reGPT56Family.MatchString(strippedOpenCode) {
			out.ContextWindow = 400000
		}
		return out
	}

	// OpenAI o1 / o3 / o4 family.
	if reOpenAIOSeries.MatchString(bare) {
		out.SupportsReasoning = true
		out.ReasoningWireMode = "openai_effort"
		out.ReasoningEfforts = []string{"low", "medium", "high"}
		out.DefaultReasoningEffort = "medium"
		out.ContextWindow = 200000
		return out
	}

	// DeepSeek V4 Flash / Pro.
	if reDeepSeekV4.MatchString(bare) {
		def := "medium"
		if strings.Contains(bare, "pro") {
			def = "high"
		}
		out.SupportsReasoning = true
		out.ReasoningWireMode = "openai_effort"
		out.ReasoningEfforts = []string{"low", "medium", "high"}
		out.DefaultReasoningEffort = def
		out.ContextWindow = 1000000
		return out
	}

	// DeepSeek R1 / Reasoner.
	if reDeepSeekR1.MatchString(bare) {
		wire := "deepseek_thinking"
		if normalizedProvider == "openrouter" {
			wire = "openai_effort"
		}
		out.SupportsReasoning = true
		out.ReasoningWireMode = wire
		out.ReasoningEfforts = []string{"off", "low", "medium", "high"}
		out.DefaultReasoningEffort = "high"
		out.ContextWindow = 128000
		return out
	}

	// Google Gemini 2.5 / 3 / thinking.
	if reGeminiThinking.MatchString(bare) || (strings.HasPrefix(bare, "gemini-") && strings.Contains(bare, "thinking")) {
		wire := "gemini_thinking"
		if normalizedProvider == "openrouter" {
			wire = "openai_effort"
		}
		isFlash := strings.Contains(bare, "flash")
		efforts := []string{"low", "medium", "high"}
		def := "medium"
		if isFlash {
			efforts = []string{"off", "low", "medium", "high"}
			def = "off"
		}
		out.SupportsReasoning = true
		out.ReasoningWireMode = wire
		out.ReasoningEfforts = efforts
		out.DefaultReasoningEffort = def
		out.SupportsVision = true
		out.ContextWindow = 1048576
		return out
	}

	// Qwen QwQ / QvQ / Qwen3 / DashScope plus/max.
	if reQwenThinking.MatchString(bare) || (normalizedProvider == "qwen" && reQwenPlusMax.MatchString(bare)) {
		wire := "qwen_thinking"
		if normalizedProvider == "openrouter" {
			wire = "openai_effort"
		}
		alwaysOn := strings.HasPrefix(bare, "qwq") || strings.HasPrefix(bare, "qvq")
		efforts := []string{"off", "low", "medium", "high"}
		def := "off"
		if alwaysOn {
			efforts = []string{"low", "medium", "high"}
			def = "medium"
		}
		out.SupportsReasoning = true
		out.ReasoningWireMode = wire
		out.ReasoningEfforts = efforts
		out.DefaultReasoningEffort = def
		out.ContextWindow = 131072
		return out
	}

	// Zhipu GLM-Z1 / GLM-4.5.
	if reZhipuThinking.MatchString(bare) {
		wire := "zhipu_thinking"
		if normalizedProvider == "openrouter" {
			wire = "openai_effort"
		}
		isZ1 := strings.HasPrefix(bare, "glm-z1")
		efforts := []string{"off", "low", "medium", "high"}
		def := "medium"
		if isZ1 {
			efforts = []string{"low", "medium", "high"}
			def = "high"
		}
		out.SupportsReasoning = true
		out.ReasoningWireMode = wire
		out.ReasoningEfforts = efforts
		out.DefaultReasoningEffort = def
		out.ContextWindow = 128000
		return out
	}

	// Volcengine Doubao Seed / Thinking.
	if reDoubaoThinking.MatchString(bare) {
		ctx := 128000
		if strings.HasPrefix(bare, "doubao-seed") {
			ctx = 256000
		}
		out.SupportsReasoning = true
		out.ReasoningWireMode = "ark_thinking"
		out.ReasoningEfforts = []string{"off", "low", "medium", "high"}
		out.DefaultReasoningEffort = "medium"
		out.ContextWindow = ctx
		return out
	}

	// xAI Grok 3 Mini / Grok 4.
	if reGrokThinking.MatchString(bare) {
		out.SupportsReasoning = true
		out.ReasoningWireMode = "openai_effort"
		out.ReasoningEfforts = []string{"low", "high"}
		out.DefaultReasoningEffort = "low"
		out.ContextWindow = 131072
		return out
	}

	// MiniMax M1.
	if reMiniMaxM1.MatchString(bare) {
		out.SupportsReasoning = true
		out.ReasoningWireMode = "openai_effort"
		out.ReasoningEfforts = []string{"off", "low", "medium", "high"}
		out.DefaultReasoningEffort = "medium"
		out.ContextWindow = 1000000
		return out
	}

	// Generic reasoning keywords.
	if reGenericReasoning.MatchString(bare) {
		out.SupportsReasoning = true
		out.ReasoningWireMode = inferWireModeForProvider(normalizedProvider, protocol)
		out.ReasoningEfforts = []string{"off", "low", "medium", "high"}
		out.DefaultReasoningEffort = "medium"
		return out
	}

	if reGPT41.MatchString(bare) {
		out.ContextWindow = 1047576
	} else if strings.HasPrefix(bare, "minimax-text-01") || reDeepSeekV4Base.MatchString(bare) {
		out.ContextWindow = 1000000
	} else if strings.HasPrefix(bare, "claude-") {
		out.ContextWindow = 200000
	}

	return out
}
