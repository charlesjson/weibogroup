import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { SemanticSearchConfig } from '../config.js';
import { createTestDatabase } from '../db/testing.js';
import type { EmbeddingProvider } from './embedding-client.js';
import { SemanticSearchService } from './service.js';
import type { SemanticCandidate, SemanticCandidateQuery } from '../db/repo/message-embeddings.js';

const config: SemanticSearchConfig = {
  enabled: true,
  baseUrl: 'http://embeddings.invalid/v1',
  model: 'test-embedding-model',
  dimensions: 1536,
  batchSize: 16,
  pollIntervalMs: 5000,
  reconcileLimit: 100,
  candidateLimit: 20,
  requestTimeoutMs: 5000,
  maxInputCharacters: 6000,
  lexicalWeight: 0.45,
  semanticWeight: 0.55,
};

function unitVector(dimension: number): number[] {
  return Array.from({ length: 1536 }, (_, index) => (index === dimension ? 1 : 0));
}

class DeterministicProvider implements EmbeddingProvider {
  async embed(inputs: string[]): Promise<number[][]> {
    return inputs.map((input) => {
      const normalized: string = input.toLowerCase();
      if (/vehicle|car|failure/.test(normalized)) return unitVector(0);
      if (/lunch|menu/.test(normalized)) return unitVector(1);
      return unitVector(2);
    });
  }
}

describe('SemanticSearchService', () => {
  test('indexes messages, retrieves conceptual matches and excludes stale vectors', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'semantic-account',
        profileDir: '/tmp/semantic-account',
      });
      await db.groups.upsertGroup('semantic-account', 'semantic-group', 'Semantic Group');
      await db.messages.upsertMessage({
        accountId: 'semantic-account',
        groupId: 'semantic-group',
        messageId: '1',
        messageTime: 100,
        content: 'The vehicle stopped working on the highway',
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'semantic-account',
        groupId: 'semantic-group',
        messageId: '2',
        messageTime: 200,
        content: 'The lunch menu is ready',
        rawJson: {},
      });

      const service: SemanticSearchService = new SemanticSearchService(
        db,
        config,
        new DeterministicProvider(),
      );
      assert.equal(await service.runIndexBatch(), 2);
      const status: Awaited<ReturnType<typeof service.status>> = await service.status();
      assert.equal(status.ready, 2);
      assert.equal(status.coverage, 1);

      const result: Awaited<ReturnType<typeof service.searchMessages>> = await service.searchMessages(
        {
          accountId: 'semantic-account',
          groupId: 'semantic-group',
          search: 'car failure',
          sort: 'relevance',
          searchMode: 'semantic',
          order: 'desc',
          limit: 1,
        },
        'semantic',
      );
      assert.equal(result.execution?.semanticApplied, true);
      assert.equal(result.execution?.appliedMode, 'semantic');
      assert.equal(result.page.messages[0]?.messageId, '1');
      assert.equal(result.page.messages[0]?._semanticScore, 1);
      assert.equal(result.page.nextCursor?.searchMode, 'semantic');

      const hybrid: Awaited<ReturnType<typeof service.searchMessages>> = await service.searchMessages(
        {
          accountId: 'semantic-account',
          groupId: 'semantic-group',
          search: 'lunch menu',
          sort: 'relevance',
          searchMode: 'hybrid',
          order: 'desc',
          limit: 2,
        },
        'hybrid',
      );
      assert.equal(hybrid.execution?.appliedMode, 'hybrid');
      assert.equal(hybrid.page.messages[0]?.messageId, '2');
      assert.equal(hybrid.page.messages[0]?._searchMode, 'hybrid');
      assert.equal(typeof hybrid.page.messages[0]?._lexicalScore, 'number');
      assert.equal(hybrid.page.messages[0]?._semanticScore, 1);

      await db.messages.upsertMessage({
        accountId: 'semantic-account',
        groupId: 'semantic-group',
        messageId: '1',
        messageTime: 100,
        content: 'The vehicle stopped working on the highway',
        rawJson: { refreshed: true },
      });
      const metadataOnlyUpdate: Awaited<ReturnType<typeof db.messageEmbeddings.searchCandidates>> =
        await db.messageEmbeddings.searchCandidates({
          accountId: 'semantic-account',
          groupId: 'semantic-group',
          senderTerms: [],
          model: config.model,
          embedding: unitVector(0),
          limit: 20,
        });
      assert.ok(metadataOnlyUpdate.some((candidate) => candidate.messageId === '1'));

      await db.messages.upsertMessage({
        accountId: 'semantic-account',
        groupId: 'semantic-group',
        messageId: '1',
        messageTime: 100,
        content: 'Database maintenance completed',
        rawJson: {},
      });
      const staleExcluded: Awaited<ReturnType<typeof db.messageEmbeddings.searchCandidates>> =
        await db.messageEmbeddings.searchCandidates({
          accountId: 'semantic-account',
          groupId: 'semantic-group',
          senderTerms: [],
          model: config.model,
          embedding: unitVector(0),
          limit: 20,
        });
      assert.ok(!staleExcluded.some((candidate) => candidate.messageId === '1'));

      const searchCandidates: (query: SemanticCandidateQuery) => Promise<SemanticCandidate[]> =
        db.messageEmbeddings.searchCandidates.bind(db.messageEmbeddings);
      db.messageEmbeddings.searchCandidates = async () => {
        throw new Error('vector index unavailable');
      };
      try {
        const fallback: Awaited<ReturnType<typeof service.searchMessages>> = await service.searchMessages(
          {
            accountId: 'semantic-account',
            groupId: 'semantic-group',
            search: 'Database maintenance',
            sort: 'relevance',
            searchMode: 'semantic',
            order: 'desc',
            limit: 10,
          },
          'semantic',
        );
        assert.equal(fallback.execution?.appliedMode, 'lexical');
        assert.equal(fallback.execution?.fallbackReason, 'index_error');
        assert.equal(fallback.page.messages[0]?.messageId, '1');
      } finally {
        db.messageEmbeddings.searchCandidates = searchCandidates;
      }
    } finally {
      await db.close();
    }
  });

  test('records provider failures and retries without exposing stale embeddings', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'failed-account',
        profileDir: '/tmp/failed-account',
      });
      await db.groups.upsertGroup('failed-account', 'failed-group', 'Failed Group');
      await db.messages.upsertMessage({
        accountId: 'failed-account',
        groupId: 'failed-group',
        messageId: '1',
        content: 'needs embedding',
        rawJson: {},
      });
      const provider: EmbeddingProvider = {
        embed: async () => {
          throw new Error('provider secret failure detail');
        },
      };
      const service: SemanticSearchService = new SemanticSearchService(db, config, provider);
      assert.equal(await service.runIndexBatch(), 0);
      const status: Awaited<ReturnType<typeof service.status>> = await service.status();
      assert.equal(status.failed, 1);
      assert.match(status.lastError ?? '', /provider secret failure detail/);
      assert.equal(await service.runIndexBatch(), 0);
      assert.match((await service.status()).lastError ?? '', /provider secret failure detail/);
      assert.equal(
        (
          await db.messageEmbeddings.searchCandidates({
            accountId: 'failed-account',
            groupId: 'failed-group',
            senderTerms: [],
            model: config.model,
            embedding: unitVector(0),
            limit: 20,
          })
        ).length,
        0,
      );
    } finally {
      await db.close();
    }
  });

  test('reports when semantic ranking is limited to a bounded candidate window', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'bounded-account',
        profileDir: '/tmp/bounded-account',
      });
      await db.groups.upsertGroup('bounded-account', 'bounded-group', 'Bounded Group');
      for (let index: number = 0; index < 21; index += 1) {
        await db.messages.upsertMessage({
          accountId: 'bounded-account',
          groupId: 'bounded-group',
          messageId: `bounded-${index}`,
          messageTime: 100 + index,
          content: `concept message ${index}`,
          rawJson: {},
        });
      }
      const service: SemanticSearchService = new SemanticSearchService(
        db,
        { ...config, batchSize: 32 },
        new DeterministicProvider(),
      );
      assert.equal(await service.runIndexBatch(), 21);

      const result: Awaited<ReturnType<typeof service.searchMessages>> = await service.searchMessages(
        {
          accountId: 'bounded-account',
          groupId: 'bounded-group',
          search: 'concept',
          sort: 'relevance',
          searchMode: 'semantic',
          order: 'desc',
          limit: 1,
        },
        'semantic',
      );
      assert.equal(result.execution?.candidateLimit, 20);
      assert.equal(result.execution?.semanticCandidateCount, 20);
      assert.equal(result.execution?.candidateSetTruncated, true);
      assert.equal(typeof result.page.nextCursor, 'object');
    } finally {
      await db.close();
    }
  });

  test('keeps Boolean AND terms as an exact candidate predicate in semantic mode', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'boolean-account',
        profileDir: '/tmp/boolean-account',
      });
      await db.groups.upsertGroup('boolean-account', 'boolean-group', 'Boolean Group');
      await db.messages.upsertMessage({
        accountId: 'boolean-account',
        groupId: 'boolean-group',
        messageId: '1',
        messageTime: 100,
        content: 'foo only',
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'boolean-account',
        groupId: 'boolean-group',
        messageId: '2',
        messageTime: 200,
        content: 'foo and bar',
        rawJson: {},
      });
      await db.messages.upsertMessage({
        accountId: 'boolean-account',
        groupId: 'boolean-group',
        messageId: '3',
        messageTime: 300,
        content: 'bar only',
        rawJson: {},
      });

      const service: SemanticSearchService = new SemanticSearchService(
        db,
        { ...config, candidateLimit: 20 },
        new DeterministicProvider(),
      );
      assert.equal(await service.runIndexBatch(), 3);
      const result: Awaited<ReturnType<typeof service.searchMessages>> = await service.searchMessages(
        {
          accountId: 'boolean-account',
          groupId: 'boolean-group',
          search: 'foo AND bar',
          sort: 'relevance',
          searchMode: 'semantic',
          order: 'desc',
          limit: 10,
        },
        'semantic',
      );

      assert.equal(result.execution?.semanticApplied, true);
      assert.deepEqual(
        result.page.messages.map((message) => message.messageId),
        ['2'],
      );
    } finally {
      await db.close();
    }
  });
});
