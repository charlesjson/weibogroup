import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { loadConfig, type AppConfig } from './config.js';
import {
  LLM_BUDGET_LIMITS,
  parseLlmModelId,
  resolveEffectiveLlmBudget,
  resolveLlmAnalysisOutputBudgets,
  resolveLlmModelProtocol,
  resolveLlmModelBudget,
} from './llm/config.js';
import { loadMarketDataConfig, normalizeStoredMarketDataConfig } from './market-data/config.js';

function writeConfig(body: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'weibogroup-config-'));
  const path = join(dir, 'config.json');
  const rawLlm: unknown = body.llm;
  const llm: Record<string, unknown> = rawLlm && typeof rawLlm === 'object' && !Array.isArray(rawLlm)
    ? { ...(rawLlm as Record<string, unknown>) }
    : {};
  // Every normal fixture supplies the now-required explicit protocol. Tests
  // that exercise the missing-protocol rejection use writeConfigWithoutLlmProtocol.
  if (llm.protocol === undefined) llm.protocol = 'responses';
  writeFileSync(path, JSON.stringify({ ...body, llm }));
  return path;
}

function writeConfigWithoutLlmProtocol(body: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'weibogroup-config-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(body));
  return path;
}

describe('loadConfig', () => {
  test('uses one provider-independent source for LLM input and output budgets', () => {
    assert.deepEqual(LLM_BUDGET_LIMITS, {
      inputCharacters: { minimum: 1_000, default: 1_050_000, maximum: 1_050_000 },
      outputTokens: { minimum: 128, default: 384_000, maximum: 384_000 },
    });
    assert.deepEqual(resolveLlmAnalysisOutputBudgets(1_000), {
      requestTokens: 1_000,
      mapTokens: 1_000,
    });
    assert.deepEqual(resolveLlmAnalysisOutputBudgets(100_000), {
      requestTokens: 100_000,
      mapTokens: 100_000,
    });
  });

  test('resolves model budget families and uses configured values for unknown models', () => {
    assert.equal(parseLlmModelId('deepseek-v4'), 'deepseek-v4');
    assert.equal(parseLlmModelId('DeepSeek-V4-Pro'), 'deepseek-v4-pro');
    assert.equal(parseLlmModelId('opencode-go/deepseek-v4-flash'), 'deepseek-v4-flash');
    assert.equal(parseLlmModelId('OPENCODE-GO/GPT-5.6-TERRA'), 'gpt-5.6-terra');
    assert.equal(parseLlmModelId('gpt-5.6-luna'), 'gpt-5.6-luna');
    assert.equal(parseLlmModelId('gpt-5.6-sol'), 'gpt-5.6-sol');
    assert.equal(parseLlmModelId('test-model'), undefined);
    assert.equal(resolveLlmModelProtocol('deepseek-v4-flash'), 'responses');
    assert.equal(resolveLlmModelProtocol('deepseek-v4-pro'), 'chat-completions');
    assert.equal(resolveLlmModelProtocol('test-model'), undefined);

    assert.deepEqual(resolveLlmModelBudget('gpt-5.6-terra'), {
      maxInputCharacters: 922_000,
      maxOutputTokens: 128_000,
    });
    assert.deepEqual(resolveLlmModelBudget('deepseek-v4-pro'), {
      maxInputCharacters: 1_000_000,
      maxOutputTokens: 384_000,
    });
    assert.deepEqual(resolveLlmModelBudget('test-model'), {
      maxInputCharacters: 1_000_000,
      maxOutputTokens: 100_000,
    });
    assert.deepEqual(resolveEffectiveLlmBudget('gpt-5.6-terra', {
      maxInputCharacters: 500_000,
      maxOutputTokens: 50_000,
    }), {
      maxInputCharacters: 922_000,
      maxOutputTokens: 128_000,
    });
  });

  test('loads and validates the public browser base URL', () => {
    const previous = process.env.WEIBOGROUP_PUBLIC_BASE_URL;
    try {
      delete process.env.WEIBOGROUP_PUBLIC_BASE_URL;
      assert.equal(loadConfig(writeConfig({ webPort: 9000 })).publicBaseUrl, 'http://localhost:9000/');
      assert.equal(
        loadConfig(writeConfig({ publicBaseUrl: 'https://chat.example.test/weibogroup' })).publicBaseUrl,
        'https://chat.example.test/weibogroup/',
      );
      process.env.WEIBOGROUP_PUBLIC_BASE_URL = 'https://env.example.test';
      assert.equal(loadConfig(writeConfig({ publicBaseUrl: 'https://file.example.test' })).publicBaseUrl, 'https://env.example.test/');
      delete process.env.WEIBOGROUP_PUBLIC_BASE_URL;
      assert.throws(() => loadConfig(writeConfig({ publicBaseUrl: 'file:///tmp/chat' })), /publicBaseUrl/);
    } finally {
      if (previous == null) delete process.env.WEIBOGROUP_PUBLIC_BASE_URL;
      else process.env.WEIBOGROUP_PUBLIC_BASE_URL = previous;
    }
  });

  test('keeps intranet registration open by default and accepts explicit overrides', () => {
    const previous = process.env.REGISTRATION_ENABLED;
    try {
      delete process.env.REGISTRATION_ENABLED;
      assert.equal(loadConfig(writeConfig({})).registrationEnabled, true);
      assert.equal(loadConfig(writeConfig({ registrationEnabled: true })).registrationEnabled, true);
      assert.equal(loadConfig(writeConfig({ registrationEnabled: false })).registrationEnabled, false);
      process.env.REGISTRATION_ENABLED = 'false';
      assert.equal(loadConfig(writeConfig({ registrationEnabled: true })).registrationEnabled, false);
      process.env.REGISTRATION_ENABLED = 'invalid';
      assert.throws(() => loadConfig(writeConfig({})), /REGISTRATION_ENABLED/);
    } finally {
      if (previous == null) delete process.env.REGISTRATION_ENABLED;
      else process.env.REGISTRATION_ENABLED = previous;
    }
  });

  test('rejects legacy static account configuration', () => {
    assert.throws(
      () => loadConfig(writeConfig({ accounts: [{ id: 'default', profileDir: '.p', targetGroups: [] }] })),
      /Static accounts\/targetGroups config is no longer supported/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ targetGroups: [{ id: 'g1', name: 'Group 1' }] })),
      /Static accounts\/targetGroups config is no longer supported/,
    );
  });

  test('loads typed semantic-search settings and environment overrides', () => {
    const previousEnabled = process.env.SEMANTIC_SEARCH_ENABLED;
    const previousBaseUrl = process.env.EMBEDDING_BASE_URL;
    const previousModel = process.env.EMBEDDING_MODEL;
    try {
      process.env.SEMANTIC_SEARCH_ENABLED = 'true';
      process.env.EMBEDDING_BASE_URL = 'http://embeddings.internal/v1';
      process.env.EMBEDDING_MODEL = 'embedding-model';
      const config = loadConfig(writeConfig({
        semanticSearch: { batchSize: 16, candidateLimit: 300 },
      }));
      assert.equal(config.semanticSearch.enabled, true);
      assert.equal(config.semanticSearch.baseUrl, 'http://embeddings.internal/v1');
      assert.equal(config.semanticSearch.model, 'embedding-model');
      assert.equal(config.semanticSearch.dimensions, 1536);
      assert.equal(config.semanticSearch.batchSize, 16);
      assert.equal(config.semanticSearch.candidateLimit, 300);
    } finally {
      if (previousEnabled == null) delete process.env.SEMANTIC_SEARCH_ENABLED;
      else process.env.SEMANTIC_SEARCH_ENABLED = previousEnabled;
      if (previousBaseUrl == null) delete process.env.EMBEDDING_BASE_URL;
      else process.env.EMBEDDING_BASE_URL = previousBaseUrl;
      if (previousModel == null) delete process.env.EMBEDDING_MODEL;
      else process.env.EMBEDDING_MODEL = previousModel;
    }
  });

  test('loads disabled LLM settings and environment overrides', () => {
    const previousEnabled: string | undefined = process.env.LLM_ENABLED;
    const previousProvider: string | undefined = process.env.LLM_PROVIDER;
    const previousBaseUrl: string | undefined = process.env.LLM_BASE_URL;
    const previousModel: string | undefined = process.env.LLM_MODEL;
    const previousProtocol: string | undefined = process.env.LLM_PROTOCOL;
    const previousEffort: string | undefined = process.env.LLM_EFFORT;
    const previousArkApiKey: string | undefined = process.env.ARK_API_KEY;
    const previousVolcengineApiKey: string | undefined = process.env.VOLCENGINE_API_KEY;
    const previousOpenCodeGoApiKey: string | undefined = process.env.OPENCODE_GO_API_KEY;
    try {
      delete process.env.LLM_ENABLED;
      delete process.env.LLM_PROVIDER;
      delete process.env.LLM_BASE_URL;
      delete process.env.LLM_MODEL;
      delete process.env.LLM_PROTOCOL;
      delete process.env.LLM_EFFORT;
      delete process.env.ARK_API_KEY;
      delete process.env.VOLCENGINE_API_KEY;
      const defaults: AppConfig = loadConfig(writeConfig({}));
      assert.equal(defaults.llm.enabled, false);
      assert.equal(defaults.llm.provider, 'openai');
      assert.equal(defaults.llm.protocol, 'responses');
      assert.equal(defaults.llm.model, 'gpt-4o-mini');
      assert.equal(defaults.llm.maxInputCharacters, 1_050_000);
      assert.equal(defaults.llm.maxOutputTokens, 384_000);
      process.env.LLM_PROVIDER = 'deepseek';
      const deepseek: AppConfig = loadConfig(writeConfig({ llm: { enabled: true, protocol: 'responses' } }));
      assert.equal(deepseek.llm.provider, 'deepseek');
      assert.equal(deepseek.llm.baseUrl, 'https://api.deepseek.com');
      assert.equal(deepseek.llm.model, 'deepseek-v4-flash');
      assert.equal(deepseek.llm.protocol, 'responses');
      process.env.LLM_PROVIDER = 'volcengine';
      process.env.ARK_API_KEY = 'ark-test-key';
      const volcengine: AppConfig = loadConfig(writeConfig({ llm: { enabled: true, protocol: 'chat-completions' } }));
      assert.equal(volcengine.llm.provider, 'volcengine');
      assert.equal(volcengine.llm.baseUrl, 'https://ark.cn-beijing.volces.com/api/coding/v3');
      assert.equal(volcengine.llm.model, 'ark-code-latest');
      assert.equal(volcengine.llm.protocol, 'chat-completions');
      assert.equal(volcengine.llm.apiKey, 'ark-test-key');
      process.env.LLM_PROVIDER = 'opencodego';
      process.env.OPENCODE_GO_API_KEY = 'opencode-go-test-key';
      const opencodego: AppConfig = loadConfig(writeConfig({ llm: { enabled: true, protocol: 'chat-completions' } }));
      assert.equal(opencodego.llm.provider, 'opencodego');
      assert.equal(opencodego.llm.baseUrl, 'https://opencode.ai/zen/go/v1');
      assert.equal(opencodego.llm.model, 'deepseek-v4-flash');
      assert.equal(opencodego.llm.protocol, 'chat-completions');
      assert.equal(opencodego.llm.apiKey, 'opencode-go-test-key');
      process.env.LLM_PROVIDER = 'opencode-go';
      const opencodeGoAlias: AppConfig = loadConfig(writeConfig({ llm: { enabled: true, protocol: 'chat-completions' } }));
      assert.equal(opencodeGoAlias.llm.provider, 'opencodego');
      assert.equal(opencodeGoAlias.llm.baseUrl, 'https://opencode.ai/zen/go/v1');
      assert.equal(opencodeGoAlias.llm.model, 'deepseek-v4-flash');
      assert.equal(opencodeGoAlias.llm.protocol, 'chat-completions');
      process.env.LLM_PROVIDER = 'deepseek';
      process.env.LLM_ENABLED = 'true';
      process.env.LLM_BASE_URL = 'http://llm.internal/v1';
      process.env.LLM_MODEL = 'local-chat-model';
      process.env.LLM_PROTOCOL = 'anthropic-messages';
      process.env.LLM_EFFORT = 'high';
      const config: AppConfig = loadConfig(writeConfig({ llm: { maxMessages: 100 } }));
      assert.equal(config.llm.enabled, true);
      assert.equal(config.llm.provider, 'deepseek');
      assert.equal(config.llm.baseUrl, 'http://llm.internal/v1');
      assert.equal(config.llm.model, 'local-chat-model');
      assert.equal(config.llm.protocol, 'anthropic-messages');
      assert.equal(config.llm.effort, 'high');
      assert.equal(config.llm.maxMessages, 100);
      assert.equal(config.llm.requestsPerWindow, 10);
      assert.equal(config.llm.rateLimitWindowSeconds, 60);
      assert.equal(config.llm.maxConcurrentRequests, 2);
      assert.equal(config.llm.requestTimeoutMs, 60_000);
      assert.equal(config.llm.maxResponseBytes, 2_097_152);
      assert.equal(config.llm.maxQueuedJobsPerUser, 8);
    } finally {
      if (previousEnabled == null) delete process.env.LLM_ENABLED;
      else process.env.LLM_ENABLED = previousEnabled;
      if (previousProvider == null) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = previousProvider;
      if (previousBaseUrl == null) delete process.env.LLM_BASE_URL;
      else process.env.LLM_BASE_URL = previousBaseUrl;
      if (previousModel == null) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = previousModel;
      if (previousProtocol == null) delete process.env.LLM_PROTOCOL;
      else process.env.LLM_PROTOCOL = previousProtocol;
      if (previousEffort == null) delete process.env.LLM_EFFORT;
      else process.env.LLM_EFFORT = previousEffort;
      if (previousArkApiKey == null) delete process.env.ARK_API_KEY;
      else process.env.ARK_API_KEY = previousArkApiKey;
      if (previousVolcengineApiKey == null) delete process.env.VOLCENGINE_API_KEY;
      else process.env.VOLCENGINE_API_KEY = previousVolcengineApiKey;
      if (previousOpenCodeGoApiKey == null) delete process.env.OPENCODE_GO_API_KEY;
      else process.env.OPENCODE_GO_API_KEY = previousOpenCodeGoApiKey;
    }
  });

  test('loads market data routes and provider API keys without enabling them by default', () => {
    const previousEnabled = process.env.MARKET_DATA_ENABLED;
    const previousTwelveDataKey = process.env.TWELVE_DATA_API_KEY;
    const previousTwelveDataUrl = process.env.TWELVE_DATA_BASE_URL;
    try {
      delete process.env.MARKET_DATA_ENABLED;
      delete process.env.TWELVE_DATA_API_KEY;
      delete process.env.TWELVE_DATA_BASE_URL;
      const defaults = loadConfig(writeConfig({}));
      assert.equal(defaults.marketData.enabled, false);
      assert.equal(defaults.marketData.routes.future, 'massive');
      assert.equal(defaults.marketData.routes.crypto, 'binance');

      process.env.MARKET_DATA_ENABLED = 'true';
      process.env.TWELVE_DATA_API_KEY = 'td-env-key';
      process.env.TWELVE_DATA_BASE_URL = 'https://market.example.test';
      const configured = loadConfig(writeConfig({ marketData: { routes: { stock: 'twelvedata' } } }));
      assert.equal(configured.marketData.enabled, true);
      assert.equal(configured.marketData.providers.twelvedata.enabled, true);
      assert.equal(configured.marketData.providers.twelvedata.apiKey, 'td-env-key');
      assert.equal(configured.marketData.providers.twelvedata.baseUrl, 'https://market.example.test');
      assert.throws(
        () => loadConfig(writeConfig({ marketData: { routes: { future: 'twelvedata' } } })),
        /marketData\.routes\.future/u,
      );
    } finally {
      if (previousEnabled == null) delete process.env.MARKET_DATA_ENABLED;
      else process.env.MARKET_DATA_ENABLED = previousEnabled;
      if (previousTwelveDataKey == null) delete process.env.TWELVE_DATA_API_KEY;
      else process.env.TWELVE_DATA_API_KEY = previousTwelveDataKey;
      if (previousTwelveDataUrl == null) delete process.env.TWELVE_DATA_BASE_URL;
      else process.env.TWELVE_DATA_BASE_URL = previousTwelveDataUrl;
    }
  });

  test('keeps an explicit stored API key clear even when bootstrap env has a key', () => {
    const fallback = loadMarketDataConfig({}, { TWELVE_DATA_API_KEY: 'bootstrap-key' });
    const stored = normalizeStoredMarketDataConfig({
      providers: { twelvedata: { apiKey: null } },
    }, fallback);
    assert.equal(stored.providers.twelvedata.apiKey, null);
  });

  test('rejects invalid semantic-search limits and URLs', () => {
    assert.throws(
      () => loadConfig(writeConfig({ semanticSearch: { baseUrl: 'file:///tmp/model' } })),
      /semanticSearch\.baseUrl/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ semanticSearch: { batchSize: 100, reconcileLimit: 50 } })),
      /reconcileLimit/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ semanticSearch: { lexicalWeight: 0, semanticWeight: 0 } })),
      /lexicalWeight and semanticWeight/,
    );
  });

  test('rejects unsafe LLM resource limits', () => {
    assert.equal(
      loadConfig(writeConfig({ llm: { maxInputCharacters: 1_050_000 } })).llm.maxInputCharacters,
      1_050_000,
    );
    assert.throws(
      () => loadConfig(writeConfig({ llm: { maxInputCharacters: 1_050_001 } })),
      /llm\.maxInputCharacters/,
    );
    assert.equal(
      loadConfig(writeConfig({ llm: { maxOutputTokens: 384_000 } })).llm.maxOutputTokens,
      384_000,
    );
    assert.throws(
      () => loadConfig(writeConfig({ llm: { maxOutputTokens: 384_001 } })),
      /llm\.maxOutputTokens/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ llm: { requestTimeoutMs: 500 } })),
      /llm\.requestTimeoutMs/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ llm: { maxResponseBytes: 1024 } })),
      /llm\.maxResponseBytes/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ llm: { maxQueuedJobsPerUser: 0 } })),
      /llm\.maxQueuedJobsPerUser/,
    );
  });

  test('rejects unsupported LLM reasoning effort levels', () => {
    const previous = process.env.LLM_EFFORT;
    try {
      process.env.LLM_EFFORT = 'xhigh';
      assert.throws(() => loadConfig(writeConfig({})), /LLM_EFFORT must be one of low, medium, or high/u);
    } finally {
      if (previous == null) delete process.env.LLM_EFFORT;
      else process.env.LLM_EFFORT = previous;
    }
  });

  test('rejects unsupported explicit LLM protocols', () => {
    const previous = process.env.LLM_PROTOCOL;
    try {
      process.env.LLM_PROTOCOL = 'legacy-chat';
      assert.throws(() => loadConfig(writeConfig({})), /LLM_PROTOCOL must be one of/u);
    } finally {
      if (previous == null) delete process.env.LLM_PROTOCOL;
      else process.env.LLM_PROTOCOL = previous;
    }
  });

  test('requires an explicit LLM protocol instead of guessing from provider or model', () => {
    const previous = process.env.LLM_PROTOCOL;
    try {
      delete process.env.LLM_PROTOCOL;
      assert.throws(
        () => loadConfig(writeConfigWithoutLlmProtocol({ llm: { provider: 'custom', model: 'unknown-model' } })),
        /LLM_PROTOCOL or llm\.protocol must be explicitly configured/u,
      );
    } finally {
      if (previous == null) delete process.env.LLM_PROTOCOL;
      else process.env.LLM_PROTOCOL = previous;
    }
  });

  test('rejects query_messages page sizes above the upstream limit', () => {
    assert.equal(loadConfig(writeConfig({ queryCount: 50 })).queryCount, 50);
    assert.throws(() => loadConfig(writeConfig({ queryCount: 51 })), /queryCount must be an integer from 1 to 50/);
  });

  test('uses a low-frequency configurable contact sync interval', () => {
    assert.equal(loadConfig(writeConfig({})).contactSyncIntervalMs, 15 * 60 * 1000);
    assert.equal(loadConfig(writeConfig({ contactSyncIntervalMs: 5 * 60 * 1000 })).contactSyncIntervalMs, 5 * 60 * 1000);
    assert.throws(
      () => loadConfig(writeConfig({ contactSyncIntervalMs: 15_000 })),
      /contactSyncIntervalMs/,
    );
  });
});
