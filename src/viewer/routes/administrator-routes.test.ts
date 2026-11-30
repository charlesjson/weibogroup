import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import type { ViewerContext } from '../context.js';
import { listApplicationUsersContract } from '../contracts/application-users.js';
import { getLlmSettingsContract } from '../contracts/llm-settings.js';
import {
  reindexSemanticSearchContract,
  runSemanticSearchIndexContract,
} from '../contracts/semantic-search.js';
import { registerApplicationUserRoutes } from './application-users.js';
import { registerLlmSettingsRoutes } from './llm-settings.js';
import { registerSemanticSearchRoutes } from './semantic-search.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

test('administrator routes consistently reject ordinary users before accessing protected services', async (t) => {
  const app = Fastify() satisfies FastifyInstance;
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.principal = { userId: 'member', username: 'member', role: 'user', credential: 'session' };
  });
  // These requests must finish before reading any settings, users or index services.
  const context = {} as ViewerContext;
  registerApplicationUserRoutes(app, context);
  registerLlmSettingsRoutes(app, context);
  registerSemanticSearchRoutes(app, context);
  for (const contract of [
    listApplicationUsersContract,
    getLlmSettingsContract,
    runSemanticSearchIndexContract,
    reindexSemanticSearchContract,
  ]) {
    const response: LightMyRequestResponse = await app.inject({
      method: contract.method,
      url: contract.path,
      ...(contract.method === 'POST' ? { payload: {} } : {}),
    });
    assert.equal(response.statusCode, 403, contract.path);
    assert.deepEqual(
      response.json(),
      {
        code: 'ADMINISTRATOR_REQUIRED',
        error: 'Administrator role is required',
      },
      contract.path,
    );
  }
});
