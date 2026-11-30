import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import Fastify from 'fastify';
import type { ChatDatabase } from '../../db/index.js';
import type { ViewerContext } from '../context.js';
import { USER_SESSION_COOKIE } from '../../auth/session.js';
import { registerStaticRoutes } from './static.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

function contextWithSession(authenticated: boolean): ViewerContext {
  const db = {
    auth: {
      resolveSession: async () =>
        authenticated ? { id: 'owner', username: 'owner', role: 'admin', status: 'active' } : undefined,
    },
  } as unknown as ChatDatabase;
  return { db, publicDir: '/tmp' } as ViewerContext;
}

describe('static browser authentication continuation', () => {
  test('redirects an unauthenticated deep link to login with a callback', async () => {
    const app = Fastify() satisfies FastifyInstance;
    await registerStaticRoutes(app, contextWithSession(false));
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/admin/jobs?status=running',
    });
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, '/login?callback=%2Fadmin%2Fjobs%3Fstatus%3Drunning');
    await app.close();
  });

  test('protects a concrete static index route before it reaches its handler', async () => {
    const app = Fastify() satisfies FastifyInstance;
    await registerStaticRoutes(app, contextWithSession(false));
    app.get('/index.html', async () => 'unprotected static file');
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/index.html?messageId=1001',
    });
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, '/login?callback=%2Findex.html%3FmessageId%3D1001');
    await app.close();
  });

  test('redirects an authenticated login visit to its safe callback', async () => {
    const app = Fastify() satisfies FastifyInstance;
    await registerStaticRoutes(app, contextWithSession(true));
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/login?callback=%2Fadmin%2Ftelegram',
      headers: { cookie: `${USER_SESSION_COOKIE}=session-token` },
    });
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, '/admin/telegram');
    await app.close();
  });

  test('never redirects an authenticated login visit to another origin', async () => {
    const app = Fastify() satisfies FastifyInstance;
    await registerStaticRoutes(app, contextWithSession(true));
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/login?callback=https%3A%2F%2Fattacker.example',
      headers: { cookie: `${USER_SESSION_COOKIE}=session-token` },
    });
    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, '/');
    await app.close();
  });
});
