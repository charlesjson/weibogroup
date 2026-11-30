import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../../api-token.js';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import { BOOTSTRAP_OWNER_ID } from './auth.js';

describe('ApiTokensRepo request audit', () => {
  let db: ChatDatabase;

  before(async () => {
    db = await createTestDatabase();
  });

  after(async () => {
    await db.close();
  });

  test('records aggregate metrics, filters logs, paginates deterministically and cascades deletion', async () => {
    const secret: string = generateApiToken();
    const token: Awaited<ReturnType<typeof db.apiTokens.create>> = await db.apiTokens.create({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      name: 'Audit test token',
      tokenHash: hashApiToken(secret),
      prefix: apiTokenPrefix(secret),
      scopes: ['api:read'],
    });

    await db.apiTokens.recordRequest({
      tokenId: token.id,
      requestId: 'request-success',
      method: 'GET',
      route: '/api/v1/accounts',
      operationId: 'listAccounts',
      statusCode: 200,
      durationMs: 10,
    });
    await db.apiTokens.recordRequest({
      tokenId: token.id,
      requestId: 'request-not-found',
      method: 'GET',
      route: '/api/v1/messages/:messageId',
      operationId: 'getMessage',
      accountId: 'account-a',
      groupId: 'group-a',
      statusCode: 404,
      durationMs: 20,
      errorCode: 'MESSAGE_NOT_FOUND',
    });
    await db.apiTokens.recordRequest({
      tokenId: token.id,
      requestId: 'request-failed',
      method: 'POST',
      route: '/api/v1/messages/batch',
      operationId: 'batchGetMessages',
      statusCode: 500,
      durationMs: 30,
      errorCode: 'INTERNAL_ERROR',
    });

    const aggregate: Awaited<ReturnType<typeof db.apiTokens.get>> = await db.apiTokens.get(
      BOOTSTRAP_OWNER_ID,
      token.id,
    );
    assert.ok(aggregate);
    assert.equal(aggregate.requestCount, 3);
    assert.equal(aggregate.errorCount, 2);
    assert.equal(aggregate.errorRate, 2 / 3);
    assert.equal(aggregate.averageDurationMs, 20);
    assert.equal(aggregate.lastStatusCode, 500);
    assert.equal(typeof aggregate.lastUsedAt, 'number');

    const firstPage: Awaited<ReturnType<typeof db.apiTokens.listAuditLogs>> =
      await db.apiTokens.listAuditLogs(BOOTSTRAP_OWNER_ID, token.id, { limit: 2 });
    assert.equal(firstPage.total, 3);
    assert.deepEqual(
      firstPage.logs.map((entry) => entry.requestId),
      ['request-failed', 'request-not-found'],
    );

    const secondPage: Awaited<ReturnType<typeof db.apiTokens.listAuditLogs>> =
      await db.apiTokens.listAuditLogs(BOOTSTRAP_OWNER_ID, token.id, {
        limit: 2,
        offset: 2,
      });
    assert.equal(secondPage.total, 3);
    assert.deepEqual(
      secondPage.logs.map((entry) => entry.requestId),
      ['request-success'],
    );

    const successes: Awaited<ReturnType<typeof db.apiTokens.listAuditLogs>> =
      await db.apiTokens.listAuditLogs(BOOTSTRAP_OWNER_ID, token.id, { outcome: 'success' });
    assert.equal(successes.total, 1);
    assert.equal(successes.logs[0]?.statusCode, 200);

    const errors: Awaited<ReturnType<typeof db.apiTokens.listAuditLogs>> = await db.apiTokens.listAuditLogs(
      BOOTSTRAP_OWNER_ID,
      token.id,
      { outcome: 'error' },
    );
    assert.equal(errors.total, 2);
    assert.deepEqual(
      errors.logs.map((entry) => entry.errorCode),
      ['INTERNAL_ERROR', 'MESSAGE_NOT_FOUND'],
    );

    assert.equal(await db.apiTokens.destroy(BOOTSTRAP_OWNER_ID, token.id), true);
    assert.equal((await db.apiTokens.listAuditLogs(BOOTSTRAP_OWNER_ID, token.id)).total, 0);
  });
});
