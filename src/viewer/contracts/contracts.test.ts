import {
  createHistoryBackfillContract as browserBackfill,
  createHistoryJobContract as browserPages,
} from './history.js';
import {
  createHistoryBackfillContract as apiBackfill,
  createHistoryJobContract as apiPages,
} from './collection.js';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { FastifySchema } from 'fastify';
import {
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  MIN_USERNAME_LENGTH,
} from '../../auth/password.js';
import { passwordSchema, usernameSchema } from './common.js';
import { aiV1Contracts, viewerRouteRegistrations } from './index.js';

function schemaObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

describe('viewer HTTP contracts', () => {
  test('browser and API collection requests share bounds while retaining their duration defaults', () => {
    assert.deepEqual(browserPages.schema.body.properties.count, apiPages.schema.body.properties.count);
    assert.deepEqual(browserPages.schema.body.properties.pages, apiPages.schema.body.properties.pages);
    assert.deepEqual(
      browserBackfill.schema.body.properties.intervalSeconds,
      apiBackfill.schema.body.properties.intervalSeconds,
    );
    const browserDuration: typeof browserBackfill.schema.body.properties.durationMinutes =
      browserBackfill.schema.body.properties.durationMinutes;
    const apiDuration: typeof apiBackfill.schema.body.properties.durationMinutes =
      apiBackfill.schema.body.properties.durationMinutes;
    assert.equal(browserDuration.default, 0);
    assert.equal(apiDuration.default, 30);
    assert.deepEqual({ ...browserDuration, default: 30 }, apiDuration);
  });
  test('registered method/path pairs and AI operationIds are unique', () => {
    const routeKeys: string[] = viewerRouteRegistrations.map(
      (contract) => `${contract.method} ${contract.path}`,
    );
    assert.equal(new Set(routeKeys).size, routeKeys.length);

    const operationIds: string[] = aiV1Contracts.map((contract) => contract.operationId);
    assert.equal(operationIds.length, 53);
    assert.equal(new Set(operationIds).size, operationIds.length);
  });

  test('AI contracts own strict request schemas, success schemas, and examples', () => {
    for (const contract of aiV1Contracts) {
      const contractSchema: FastifySchema = contract.schema;
      assert.equal(contractSchema.operationId, contract.operationId, contract.operationId);
      for (const requestPart of ['params', 'querystring', 'body'] as const) {
        const requestSchema: Record<string, unknown> | undefined = schemaObject(contractSchema[requestPart]);
        if (requestSchema?.type === 'object') {
          assert.equal(
            requestSchema.additionalProperties,
            false,
            `${contract.operationId}.${requestPart} must reject unknown fields`,
          );
        }
      }
      const responses: Record<string, unknown> | undefined = schemaObject(contractSchema.response);
      assert.ok(
        Object.keys(responses ?? {}).some((status) => /^2\d\d$/.test(status)),
        `${contract.operationId} must declare a success response`,
      );
      if (schemaObject(responses?.['200'])?.format === 'binary') {
        assert.equal(schemaObject(responses?.['200'])?.format, 'binary');
      } else {
        assert.ok('success' in contract.examples, `${contract.operationId} must declare a success example`);
      }
    }
  });

  test('authentication schemas reference the password domain limits', () => {
    assert.equal(passwordSchema.minLength, MIN_PASSWORD_LENGTH);
    assert.equal(passwordSchema.maxLength, MAX_PASSWORD_LENGTH);
    assert.equal(usernameSchema.minLength, MIN_USERNAME_LENGTH);
    assert.equal(usernameSchema.maxLength, MAX_USERNAME_LENGTH);
  });

  test('production route adapters do not redeclare paths or inline schemas', async () => {
    const routeDir: string = join(process.cwd(), 'src', 'viewer', 'routes');
    const files: string[] = (await readdir(routeDir)).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    for (const file of files) {
      const source: string = await readFile(join(routeDir, file), 'utf8');
      assert.doesNotMatch(source, /\bschema\s*:/, `${file} contains a route schema option`);
      assert.doesNotMatch(
        source,
        /app\.(?:get|post|put|patch|delete)\b/,
        `${file} bypasses contract-owned HTTP method registration`,
      );
      assert.doesNotMatch(
        source,
        /app\.(?:get|post|put|patch|delete)(?:<[^;]*?>)?\(\s*['"]\//s,
        `${file} contains a literal registered route path`,
      );
      assert.doesNotMatch(
        source,
        /^(?:export\s+)?const\s+\w*(?:Schema|schema)\s*=/m,
        `${file} declares a schema outside the contract layer`,
      );
      assert.doesNotMatch(
        source,
        /^(?:interface|type)\s+\w*(?:Body|Params|Query)\b/m,
        `${file} declares a request wire type outside the contract layer`,
      );
      assert.doesNotMatch(
        source,
        /(?:Body|Params|Querystring):\s*(?:unknown|Record<|\{)/,
        `${file} contains an inline request wire type`,
      );
      assert.doesNotMatch(
        source,
        /request\.(?:body|params|query)\s+as\b/,
        `${file} casts a request instead of importing its wire type`,
      );
    }
  });
});
