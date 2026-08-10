import { existsSync, readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';
import { LLM_BUDGET_LIMITS } from './llm/limits.js';
import {
  parseLlmTransportProtocol,
  type LlmTransportProtocol,
} from './llm/protocol.js';
import { requireQueryMessagesCount } from './weibo/urls.js';
import { loadMarketDataConfig } from './market-data/config.js';
import type { MarketDataConfig } from './market-data/types.js';
import { normalizePublicBaseUrl } from './utils/message-links.js';

export interface AppConfig {
  chatUrl: string;
  profileDir: string;
  /** Root containing per-account browser profile directories created by onboarding. */
  profilesRootDir: string;
  databaseUrl: string;
  captureDir: string;
  pollIntervalMs: number;
  /** How often the collector refreshes the relatively-static contact/group list. */
  contactSyncIntervalMs: number;
  realtimeEnabled: boolean;
  realtimeConnectTimeoutMs: number;
  historyScrollPages: number;
  queryCount: number;
  webPort: number;
  /** Public browser origin/base path used in links sent outside the application. */
  publicBaseUrl: string;
  headless: boolean;
  executablePath?: string;
  chromiumArgs: string[];
  redisUrl?: string;
  redisChannel: string;
  redisConnectTimeoutMs: number;
  /** Allow self-service registrations after the bootstrap administrator has been activated. */
  registrationEnabled: boolean;
  semanticSearch: SemanticSearchConfig;
  llm: LlmConfig;
  marketData: MarketDataConfig;
  governorMode: 'observe' | 'enforce';
  weiboRateLimit: {
    burst: number;
    intervalMs: number;
  };
  catchupIntervalMsRange: [number, number];
  /** IANA timezone used to resolve `YYYY-MM-DD` query filters to day boundaries. */
  timezone: string;
}

export const SEMANTIC_SEARCH_DIMENSIONS = 1536 as const;

export interface SemanticSearchConfig {
  enabled: boolean;
  /** OpenAI-compatible base URL, normally ending in /v1. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Fixed to the pgvector column dimension used by this release. */
  dimensions: typeof SEMANTIC_SEARCH_DIMENSIONS;
  batchSize: number;
  pollIntervalMs: number;
  reconcileLimit: number;
  candidateLimit: number;
  requestTimeoutMs: number;
  maxInputCharacters: number;
  lexicalWeight: number;
  semanticWeight: number;
}

export type LlmProvider = 'openai' | 'deepseek' | 'volcengine' | 'opencodego' | 'custom';
export type LlmReasoningEffort = 'low' | 'medium' | 'high';

export interface LlmProviderPreset {
  baseUrl: string;
  model: string;
  protocol: LlmTransportProtocol;
  apiKeyEnv: string;
  apiKeyAliases?: readonly string[];
}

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
  return value === 'openai' || value === 'deepseek' || value === 'volcengine' || value === 'opencodego' || value === 'custom';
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

function resolveConfigPath(envPath?: string): string {
  if (envPath && existsSync(envPath)) return envPath;

  // Search in order: config/config.yaml (Docker), config.yaml (local), then fail.
  const candidates = ['config/config.yaml', 'config.yaml'];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(
    `No config file found. Searched: ${candidates.join(', ')}.\n` +
      'Set WEIBO_CHAT_CONFIG=/path/to/config.yaml or copy config.example.yaml to config.yaml.',
  );
}

function parseBooleanSetting(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === true || value === 1 || value === 'true' || value === '1') return true;
  if (value === false || value === 0 || value === 'false' || value === '0') return false;
  throw new Error(`${name} must be one of true, false, 1, or 0`);
}

export function loadConfig(path?: string): AppConfig {
  const resolved = resolveConfigPath(path ?? process.env.WEIBO_CHAT_CONFIG);
  const text = readFileSync(resolved, 'utf8');
  const raw = (resolved.endsWith('.json') ? JSON.parse(text) : loadYaml(text)) as Partial<AppConfig> & {
    accounts?: unknown;
    targetGroups?: unknown;
    semanticSearch?: Partial<SemanticSearchConfig>;
    llm?: Partial<LlmConfig>;
    marketData?: unknown;
  };

  if (raw.accounts != null || raw.targetGroups != null) {
    throw new Error(
      'Static accounts/targetGroups config is no longer supported. ' +
        'Remove those keys and configure accounts/groups from the admin UI backed by the database.',
    );
  }

  const rawCatchupRange = raw.catchupIntervalMsRange;
  const catchupIntervalMsRange: [number, number] = Array.isArray(rawCatchupRange) && rawCatchupRange.length >= 2
    ? [Number(rawCatchupRange[0]), Number(rawCatchupRange[1])]
    : [3000, 8000];
  const rawSemanticSearch = (raw.semanticSearch ?? {}) as Partial<SemanticSearchConfig>;
  const registrationEnabled = parseBooleanSetting(
    process.env.REGISTRATION_ENABLED !== undefined ? process.env.REGISTRATION_ENABLED : raw.registrationEnabled,
    'REGISTRATION_ENABLED',
  ) ?? true;
  const semanticSearchEnabled = parseBooleanSetting(
    process.env.SEMANTIC_SEARCH_ENABLED !== undefined
      ? process.env.SEMANTIC_SEARCH_ENABLED
      : rawSemanticSearch.enabled,
    'SEMANTIC_SEARCH_ENABLED',
  ) ?? false;
  const semanticSearch: SemanticSearchConfig = {
    enabled: semanticSearchEnabled,
    baseUrl: (process.env.EMBEDDING_BASE_URL
      || (typeof rawSemanticSearch.baseUrl === 'string' ? rawSemanticSearch.baseUrl : '')
      || 'https://api.openai.com/v1').trim(),
    apiKey: (process.env.EMBEDDING_API_KEY
      || (typeof rawSemanticSearch.apiKey === 'string' ? rawSemanticSearch.apiKey : '')
      || undefined)?.trim() || undefined,
    model: (process.env.EMBEDDING_MODEL
      || (typeof rawSemanticSearch.model === 'string' ? rawSemanticSearch.model : '')
      || 'text-embedding-3-small').trim(),
    dimensions: SEMANTIC_SEARCH_DIMENSIONS,
    batchSize: rawSemanticSearch.batchSize ?? 64,
    pollIntervalMs: rawSemanticSearch.pollIntervalMs ?? 5000,
    reconcileLimit: rawSemanticSearch.reconcileLimit ?? 1000,
    candidateLimit: rawSemanticSearch.candidateLimit ?? 200,
    requestTimeoutMs: rawSemanticSearch.requestTimeoutMs ?? 30_000,
    maxInputCharacters: rawSemanticSearch.maxInputCharacters ?? 6000,
    lexicalWeight: rawSemanticSearch.lexicalWeight ?? 0.45,
    semanticWeight: rawSemanticSearch.semanticWeight ?? 0.55,
  };
  const rawLlm: Partial<LlmConfig> = (raw.llm ?? {}) as Partial<LlmConfig>;
  const rawProvider: unknown = process.env.LLM_PROVIDER ?? rawLlm.provider ?? 'openai';
  const provider: LlmProvider | undefined = normalizeLlmProvider(rawProvider);
  if (!provider) {
    throw new Error(`LLM_PROVIDER must be one of openai, deepseek, volcengine, opencodego (or opencode-go), or custom; got ${String(rawProvider)}`);
  }
  const providerPreset: LlmProviderPreset = LLM_PROVIDER_PRESETS[provider];
  const rawEffort: unknown = process.env.LLM_EFFORT ?? rawLlm.effort;
  const effort: LlmReasoningEffort | undefined = rawEffort === undefined || rawEffort === null || rawEffort === ''
    ? undefined
    : String(rawEffort).trim().toLowerCase() as LlmReasoningEffort;
  if (effort !== undefined && !isLlmReasoningEffort(effort)) {
    throw new Error(`LLM_EFFORT must be one of low, medium, or high; got ${String(rawEffort)}`);
  }
  const configuredBaseUrl: string | undefined = process.env.LLM_BASE_URL
    || (typeof rawLlm.baseUrl === 'string' && rawLlm.baseUrl.trim() ? rawLlm.baseUrl.trim() : undefined);
  const configuredModel: string = (process.env.LLM_MODEL
    || (typeof rawLlm.model === 'string' ? rawLlm.model : '')
    || providerPreset.model).trim();
  const configuredProtocol: unknown = process.env.LLM_PROTOCOL ?? rawLlm.protocol;
  if (configuredProtocol === undefined || configuredProtocol === null
    || (typeof configuredProtocol === 'string' && configuredProtocol.trim() === '')) {
    throw new Error('LLM_PROTOCOL or llm.protocol must be explicitly configured');
  }
  const protocol: LlmTransportProtocol = parseLlmTransportProtocol(
    configuredProtocol,
    process.env.LLM_PROTOCOL !== undefined ? 'LLM_PROTOCOL' : 'llm.protocol',
  );
  const providerApiKey: string | undefined = resolveLlmProviderApiKey(providerPreset);
  const llmEnabled: boolean = parseBooleanSetting(
    process.env.LLM_ENABLED !== undefined ? process.env.LLM_ENABLED : rawLlm.enabled,
    'LLM_ENABLED',
  ) ?? false;
  const llm: LlmConfig = {
    enabled: llmEnabled,
    provider,
    protocol,
    baseUrl: configuredBaseUrl || providerPreset.baseUrl,
    apiKey: (process.env.LLM_API_KEY
      || providerApiKey
      || (typeof rawLlm.apiKey === 'string' ? rawLlm.apiKey : '')
      || undefined)?.trim() || undefined,
    model: configuredModel,
    effort,
    maxMessages: Number(process.env.LLM_MAX_MESSAGES ?? rawLlm.maxMessages ?? 2_000),
    maxInputCharacters: Number(
      process.env.LLM_MAX_INPUT_CHARACTERS
      ?? rawLlm.maxInputCharacters
      ?? LLM_BUDGET_LIMITS.inputCharacters.default,
    ),
    maxOutputTokens: Number(
      process.env.LLM_MAX_OUTPUT_TOKENS
      ?? rawLlm.maxOutputTokens
      ?? LLM_BUDGET_LIMITS.outputTokens.default,
    ),
    requestsPerWindow: Number(process.env.LLM_REQUESTS_PER_WINDOW ?? rawLlm.requestsPerWindow ?? 10),
    rateLimitWindowSeconds: Number(process.env.LLM_RATE_LIMIT_WINDOW_SECONDS ?? rawLlm.rateLimitWindowSeconds ?? 60),
    maxConcurrentRequests: Number(process.env.LLM_MAX_CONCURRENT_REQUESTS ?? rawLlm.maxConcurrentRequests ?? 2),
    requestTimeoutMs: Number(process.env.LLM_REQUEST_TIMEOUT_MS ?? rawLlm.requestTimeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS),
    maxResponseBytes: Number(process.env.LLM_MAX_RESPONSE_BYTES ?? rawLlm.maxResponseBytes ?? DEFAULT_LLM_MAX_RESPONSE_BYTES),
    maxQueuedJobsPerUser: Number(process.env.LLM_MAX_QUEUED_JOBS_PER_USER ?? rawLlm.maxQueuedJobsPerUser ?? DEFAULT_LLM_MAX_QUEUED_JOBS_PER_USER),
  };
  const marketData: MarketDataConfig = loadMarketDataConfig(raw.marketData);
  const webPort: number = raw.webPort ?? 8787;

  const result: AppConfig = {
    chatUrl: raw.chatUrl || 'https://api.weibo.com/chat#/chat',
    profileDir: raw.profileDir || '.weibo-profile',
    profilesRootDir: process.env.WEIBO_PROFILES_DIR
      || (typeof raw.profilesRootDir === 'string' && raw.profilesRootDir.trim() ? raw.profilesRootDir.trim() : 'profiles'),
    databaseUrl: raw.databaseUrl || process.env.WEIBO_CHAT_DB_URL || 'postgres://postgres:postgres@localhost:5432/weibogroup',
    captureDir: raw.captureDir || 'captures',
    pollIntervalMs: raw.pollIntervalMs ?? 15_000,
    contactSyncIntervalMs: raw.contactSyncIntervalMs ?? 15 * 60 * 1000,
    realtimeEnabled: raw.realtimeEnabled ?? true,
    realtimeConnectTimeoutMs: raw.realtimeConnectTimeoutMs ?? 30_000,
    historyScrollPages: raw.historyScrollPages ?? 30,
    queryCount: raw.queryCount ?? 20,
    webPort,
    publicBaseUrl: normalizePublicBaseUrl(
      process.env.WEIBOGROUP_PUBLIC_BASE_URL
        || (typeof raw.publicBaseUrl === 'string' ? raw.publicBaseUrl : '')
        || `http://localhost:${webPort}`,
    ),
    headless: raw.headless ?? true,
    executablePath: raw.executablePath,
    chromiumArgs: Array.isArray(raw.chromiumArgs) ? raw.chromiumArgs.map((value) => String(value)) : [],
    redisUrl: typeof raw.redisUrl === 'string' && raw.redisUrl.trim() ? raw.redisUrl : undefined,
    redisChannel: typeof raw.redisChannel === 'string' && raw.redisChannel.trim() ? raw.redisChannel : 'weibogroup:group-updates',
    redisConnectTimeoutMs: raw.redisConnectTimeoutMs ?? 2000,
    registrationEnabled,
    semanticSearch,
    llm,
    marketData,
    governorMode: raw.governorMode === 'observe' ? 'observe' : 'enforce',
    weiboRateLimit: {
      burst: Number((raw.weiboRateLimit as { burst?: unknown } | undefined)?.burst ?? 3),
      intervalMs: Number((raw.weiboRateLimit as { intervalMs?: unknown } | undefined)?.intervalMs ?? 2000),
    },
    catchupIntervalMsRange,
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : 'Asia/Shanghai',
  };

  // ── Validation ────────────────────────────────────────────────────────────

  // Port range
  if (result.webPort < 1 || result.webPort > 65535) {
    throw new Error(`Invalid webPort: ${result.webPort}. Must be 1–65535.`);
  }
  if (result.pollIntervalMs < 1000) {
    throw new Error(`pollIntervalMs must be >= 1000, got ${result.pollIntervalMs}`);
  }
  if (!Number.isInteger(result.contactSyncIntervalMs) || result.contactSyncIntervalMs < 60_000 || result.contactSyncIntervalMs > 24 * 60 * 60 * 1000) {
    throw new Error(`contactSyncIntervalMs must be an integer from 60000 to 86400000, got ${result.contactSyncIntervalMs}`);
  }
  requireQueryMessagesCount(result.queryCount, 'queryCount');
  if (result.realtimeConnectTimeoutMs < 1000) {
    throw new Error(`realtimeConnectTimeoutMs must be >= 1000, got ${result.realtimeConnectTimeoutMs}`);
  }
  if (!Number.isFinite(result.weiboRateLimit.burst) || result.weiboRateLimit.burst < 1) {
    throw new Error(`weiboRateLimit.burst must be >= 1, got ${result.weiboRateLimit.burst}`);
  }
  if (!Number.isFinite(result.weiboRateLimit.intervalMs) || result.weiboRateLimit.intervalMs < 100) {
    throw new Error(`weiboRateLimit.intervalMs must be >= 100, got ${result.weiboRateLimit.intervalMs}`);
  }
  if (
    !Number.isFinite(result.catchupIntervalMsRange[0])
    || !Number.isFinite(result.catchupIntervalMsRange[1])
    || result.catchupIntervalMsRange[0] < 0
    || result.catchupIntervalMsRange[1] < result.catchupIntervalMsRange[0]
  ) {
    throw new Error(`catchupIntervalMsRange must be [min,max] with 0 <= min <= max, got ${result.catchupIntervalMsRange.join(',')}`);
  }
  try {
    const embeddingUrl = new URL(result.semanticSearch.baseUrl);
    if (embeddingUrl.protocol !== 'http:' && embeddingUrl.protocol !== 'https:') throw new Error('unsupported protocol');
  } catch {
    throw new Error(`semanticSearch.baseUrl must be an HTTP(S) URL, got "${result.semanticSearch.baseUrl}"`);
  }
  if (!result.semanticSearch.model) throw new Error('semanticSearch.model must not be blank');
  for (const [name, value, min, max] of [
    ['batchSize', result.semanticSearch.batchSize, 1, 256],
    ['pollIntervalMs', result.semanticSearch.pollIntervalMs, 1000, 3_600_000],
    ['reconcileLimit', result.semanticSearch.reconcileLimit, 1, 100_000],
    ['candidateLimit', result.semanticSearch.candidateLimit, 20, 1000],
    ['requestTimeoutMs', result.semanticSearch.requestTimeoutMs, 1000, 30_000],
    ['maxInputCharacters', result.semanticSearch.maxInputCharacters, 100, 100_000],
  ] as const) {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`semanticSearch.${name} must be an integer from ${min} to ${max}, got ${value}`);
    }
  }
  if (result.semanticSearch.reconcileLimit < result.semanticSearch.batchSize) {
    throw new Error('semanticSearch.reconcileLimit must be greater than or equal to semanticSearch.batchSize');
  }
  if (
    !Number.isFinite(result.semanticSearch.lexicalWeight)
    || result.semanticSearch.lexicalWeight < 0
    || !Number.isFinite(result.semanticSearch.semanticWeight)
    || result.semanticSearch.semanticWeight < 0
    || result.semanticSearch.lexicalWeight + result.semanticSearch.semanticWeight <= 0
  ) {
    throw new Error('semanticSearch lexicalWeight and semanticWeight must be finite non-negative values with a positive sum');
  }

  try {
    const llmUrl: URL = new URL(result.llm.baseUrl);
    if (llmUrl.protocol !== 'http:' && llmUrl.protocol !== 'https:') throw new Error('unsupported protocol');
  } catch {
    throw new Error(`llm.baseUrl must be an HTTP(S) URL, got "${result.llm.baseUrl}"`);
  }
  if (!result.llm.model) throw new Error('llm.model must not be blank');
  const llmValidationRanges: ReadonlyArray<readonly [string, number, number, number]> = [
    ['maxMessages', result.llm.maxMessages, 1, 20_000],
    [
      'maxInputCharacters',
      result.llm.maxInputCharacters,
      LLM_BUDGET_LIMITS.inputCharacters.minimum,
      LLM_BUDGET_LIMITS.inputCharacters.maximum,
    ],
    [
      'maxOutputTokens',
      result.llm.maxOutputTokens,
      LLM_BUDGET_LIMITS.outputTokens.minimum,
      LLM_BUDGET_LIMITS.outputTokens.maximum,
    ],
    ['requestsPerWindow', result.llm.requestsPerWindow, 1, 1000],
    ['rateLimitWindowSeconds', result.llm.rateLimitWindowSeconds, 1, 86_400],
    ['maxConcurrentRequests', result.llm.maxConcurrentRequests, 1, 32],
    ['requestTimeoutMs', result.llm.requestTimeoutMs, 1000, 300_000],
    ['maxResponseBytes', result.llm.maxResponseBytes, 64 * 1024, 64 * 1024 * 1024],
    ['maxQueuedJobsPerUser', result.llm.maxQueuedJobsPerUser, 1, 128],
  ];
  for (let validationIndex: number = 0; validationIndex < llmValidationRanges.length; validationIndex += 1) {
    const validationRange: readonly [string, number, number, number] = llmValidationRanges[validationIndex]!;
    const name: string = validationRange[0];
    const value: number = validationRange[1];
    const min: number = validationRange[2];
    const max: number = validationRange[3];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`llm.${name} must be an integer from ${min} to ${max}, got ${value}`);
    }
  }

  // chatUrl must be a valid URL
  try {
    new URL(result.chatUrl);
  } catch {
    throw new Error(`Invalid chatUrl: "${result.chatUrl}". Must be a valid URL.`);
  }

  // timezone must be a valid IANA zone (Intl throws RangeError otherwise)
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: result.timezone });
  } catch {
    throw new Error(`Invalid timezone: "${result.timezone}". Must be an IANA zone like "Asia/Shanghai".`);
  }

  return result;
}
