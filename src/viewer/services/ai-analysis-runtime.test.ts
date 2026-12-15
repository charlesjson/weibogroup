import { resolveLlmConfig } from '../../ai-analysis/llm-settings.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AppConfig } from '../../config.js';
import type { LlmSavedProfile, LlmSettingsRecord } from '../../db/repo/llm-settings.js';
import type { AiAnalysisContext } from '../../ai-analysis/ai-analysis-context.js';
import { ConversationAnalysisRuntime, promptOperationForJob } from '../../ai-analysis/ai-analysis-runtime.js';
import { ASK_TEMPLATE_ID } from '../../llm/prompts/ask.js';
import { SUMMARY_TEMPLATE_ID } from '../../llm/prompts/summary.js';
import { LEGACY_ASK_ROUTING_TEMPLATE_ID, promptOperationForSnapshot } from '../../llm/prompts/metadata.js';
import type { LlmConfig } from '../../llm/config.js';

function testContext(
  model: string,
  ceilings: { maxInputCharacters: number; maxOutputTokens: number },
): AiAnalysisContext {
  const profile: LlmSavedProfile = {
    id: 'saved-profile',
    name: 'Saved profile',
    provider: 'custom',
    templateId: 'custom',
    enabled: true,
    protocol: 'chat-completions',
    baseUrl: 'https://llm.example/v1',
    model,
    models: [{ id: model, enabled: true, protocol: 'chat-completions', supportsReasoning: false }],
    apiKey: 'saved-key',
    createdAt: 1,
    updatedAt: 1,
  };
  const stored: LlmSettingsRecord = {
    enabled: true,
    provider: 'custom',
    profiles: {
      openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', protocol: 'responses' },
      deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', protocol: 'responses' },
      volcengine: {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        model: 'ark-code-latest',
        protocol: 'chat-completions',
      },
      opencodego: {
        baseUrl: 'https://opencode.ai/zen/go/v1',
        model: 'deepseek-v4-flash',
        protocol: 'chat-completions',
      },
      custom: {
        baseUrl: profile.baseUrl,
        model: profile.model,
        protocol: profile.protocol,
        apiKey: profile.apiKey,
      },
    },
    activeProfileId: profile.id,
    updatedAt: 1,
  };
  return {
    config: { llm: { ...ceilings } } as AppConfig,
    db: {
      llmSettings: {
        ensure: async () => stored,
        getSavedProfile: async () => profile,
      },
    },
  } as unknown as AiAnalysisContext;
}

describe('resolveLlmConfig model budgets', () => {
  test('caps the default OpenAI model and its dated snapshots at the model output limit', async () => {
    for (const model of ['gpt-4o-mini', 'gpt-4o-mini-2024-07-18']) {
      const resolved: Awaited<ReturnType<typeof resolveLlmConfig>> = await resolveLlmConfig(
        testContext(model, {
          maxInputCharacters: 1_050_000,
          maxOutputTokens: 384_000,
        }),
      );
      assert.equal(resolved.maxOutputTokens, 16_384);
      assert.ok(resolved.maxInputCharacters < 128_000);
    }
  });

  test('applies the active GPT profile model preset', async () => {
    const resolved: Awaited<ReturnType<typeof resolveLlmConfig>> = await resolveLlmConfig(
      testContext('gpt-5.6-terra', {
        maxInputCharacters: 1_050_000,
        maxOutputTokens: 384_000,
      }),
    );
    assert.equal(resolved.maxInputCharacters, 922_000);
    assert.equal(resolved.maxOutputTokens, 128_000);
  });

  test('applies the active DeepSeek profile model preset', async () => {
    const resolved: Awaited<ReturnType<typeof resolveLlmConfig>> = await resolveLlmConfig(
      testContext('opencode-go/DeepSeek-V4-Pro', {
        maxInputCharacters: 600_000,
        maxOutputTokens: 100_000,
      }),
    );
    assert.equal(resolved.maxInputCharacters, 1_000_000);
    assert.equal(resolved.maxOutputTokens, 384_000);
  });

  test('preserves the legacy unknown-model safety defaults', async () => {
    const resolved: Awaited<ReturnType<typeof resolveLlmConfig>> = await resolveLlmConfig(
      testContext('test-model', {
        maxInputCharacters: 1_000_000,
        maxOutputTokens: 100_000,
      }),
    );
    assert.equal(resolved.maxInputCharacters, 1_000_000);
    assert.equal(resolved.maxOutputTokens, 100_000);
  });
});

describe('persisted prompt template snapshots', () => {
  test('selects the operation from the persisted template, not question text', () => {
    assert.equal(
      promptOperationForJob(
        {
          promptTemplateId: SUMMARY_TEMPLATE_ID,
          promptTemplateVersion: 1,
          question: '总结昨天',
          toDate: '2026-08-13',
        },
        'Asia/Shanghai',
      ),
      'summary',
    );
    assert.equal(
      promptOperationForJob(
        {
          promptTemplateId: ASK_TEMPLATE_ID,
          promptTemplateVersion: 1,
          question: '总结昨天',
          toDate: '2026-08-13',
        },
        'Asia/Shanghai',
      ),
      'ask',
    );
    assert.equal(promptOperationForSnapshot(SUMMARY_TEMPLATE_ID, 1), 'summary');
  });

  test('routes legacy ask snapshots with the pre-catalog question policy', () => {
    const job = (question: string): Parameters<typeof promptOperationForJob>[0] => ({
      promptTemplateId: LEGACY_ASK_ROUTING_TEMPLATE_ID,
      promptTemplateVersion: 1,
      question,
      toDate: '2026-08-13',
    });
    assert.equal(promptOperationForJob(job('总结昨天群内发言'), 'Asia/Shanghai'), 'summary');
    assert.equal(promptOperationForJob(job('总结昨天用户甲发言'), 'Asia/Shanghai'), 'ask');
    assert.equal(promptOperationForJob(job('谁发布了计划？'), 'Asia/Shanghai'), 'ask');
    assert.equal(promptOperationForSnapshot(LEGACY_ASK_ROUTING_TEMPLATE_ID, 1), 'legacy-ask-routing');
  });

  test('rejects unknown template IDs and versions', () => {
    assert.throws(
      () => promptOperationForSnapshot('conversation.unknown.v1', 1),
      /Unsupported AI prompt template/u,
    );
    assert.throws(
      () => promptOperationForSnapshot(ASK_TEMPLATE_ID, 2),
      /Unsupported AI prompt template version/u,
    );
  });
});

test('a saturated recovery pass resolves configuration once and stops claiming at capacity', async (t) => {
  const context: AiAnalysisContext = testContext('gpt-4o-mini', {
    maxInputCharacters: 120000,
    maxOutputTokens: 3000,
  });
  context.config.llm.maxConcurrentRequests = 2;
  let claims: number = 0;
  const ensure: test.Mock<(fallback: LlmConfig) => Promise<LlmSettingsRecord>> = t.mock.method(
    context.db.llmSettings,
    'ensure',
  );
  Object.defineProperty(context.db, 'aiAnalysisJobs', {
    value: {
      requeueStaleJobs: async () => {},
      listQueued: async () => Array.from({ length: 50 }, (_, i) => ({ id: String(i), status: 'queued' })),
      claimWithinGlobalLimit: async () => {
        claims++;
        return undefined;
      },
    },
  });
  const runtime: ConversationAnalysisRuntime = new ConversationAnalysisRuntime(context);
  runtime.start();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await runtime.close();
  assert.equal(ensure.mock.callCount(), 1);
  assert.equal(claims, 1);
});
