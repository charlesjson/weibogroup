import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import Fastify from 'fastify';
import type { AppConfig } from '../../config.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ViewerContext } from '../context.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerAuthRoutes } from './auth.js';
import { hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import { MemoryAuthRateLimiter, type AuthRateLimiter } from '../../auth/rate-limiter-core.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

function testConfig(registrationEnabled = false): AppConfig {
  return {
    chatUrl: 'https://api.weibo.com/chat#/chat',
    profileDir: '.p',
    profilesRootDir: '/tmp',
    databaseUrl: '',
    captureDir: 'captures',
    pollIntervalMs: 15_000,
    contactSyncIntervalMs: 900_000,
    timezone: 'Asia/Shanghai',
    realtimeEnabled: false,
    realtimeConnectTimeoutMs: 30_000,
    historyScrollPages: 0,
    queryCount: 20,
    webPort: 8787,
    publicBaseUrl: 'http://localhost:8787/',
    headless: true,
    chromiumArgs: [],
    redisChannel: 'x',
    redisConnectTimeoutMs: 2000,
    registrationEnabled,
    semanticSearch: {
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      batchSize: 64,
      pollIntervalMs: 5000,
      reconcileLimit: 1000,
      candidateLimit: 200,
      requestTimeoutMs: 30_000,
      maxInputCharacters: 6000,
      lexicalWeight: 0.45,
      semanticWeight: 0.55,
    },
    llm: {
      enabled: false,
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      maxMessages: 2000,
      maxInputCharacters: 120_000,
      maxOutputTokens: 3000,
      requestsPerWindow: 10,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
      requestTimeoutMs: 60_000,
      maxResponseBytes: 2 * 1024 * 1024,
      maxQueuedJobsPerUser: 8,
    },
    governorMode: 'enforce',
    weiboRateLimit: { burst: 3, intervalMs: 2000 },
    catchupIntervalMsRange: [3000, 8000],
  };
}

async function createAuthApp(registrationEnabled = false, authRateLimiter?: AuthRateLimiter) {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const app = Fastify({ trustProxy: 1 }) satisfies FastifyInstance;
  const context = { db, config: testConfig(registrationEnabled), authRateLimiter } as ViewerContext;
  registerUserSessionAuthHook(app, db);
  registerAuthRoutes(app, context);
  await app.ready();
  return { app, db };
}

function cookieFrom(response: { headers: Record<string, string | number | string[] | undefined> }): string {
  const value: string | number | string[] | undefined = response.headers['set-cookie'];
  assert.equal(typeof value, 'string');
  return String(value).split(';', 1)[0] ?? '';
}

describe('registered user HTTP authentication', () => {
  test('first registration creates the administrator session without a setup token', async () => {
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp();
    try {
      const status: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/auth/status' });
      assert.deepEqual(status.json(), { setupRequired: true, registrationEnabled: true });

      const unauthenticatedMe: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/auth/me?source=test',
      });
      assert.equal(unauthenticatedMe.statusCode, 401);

      const registered: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'Admin', password: 'a sufficiently long password' },
      });
      assert.equal(registered.statusCode, 201);
      assert.equal(registered.json().user.username, 'admin');
      assert.equal(registered.json().user.role, 'admin');
      const setCookie: string = String(registered.headers['set-cookie']);
      assert.match(setCookie, /^wg_session=/);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      assert.doesNotMatch(setCookie, /; Secure/);

      const cookie: string = cookieFrom(registered);
      const me: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie },
      });
      assert.equal(me.statusCode, 200);
      assert.equal(me.json().user.role, 'admin');

      const logout: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie },
      });
      assert.equal(logout.statusCode, 200);
      assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);
      const revoked: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie },
      });
      assert.equal(revoked.statusCode, 401);
    } finally {
      await app.close();
      await db.close();
    }
  });

  test('later registration follows the switch and login rejects a wrong password', async () => {
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp(false);
    try {
      await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'admin', password: 'a sufficiently long password' },
      });
      const disabled: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'member', password: 'another sufficiently long password' },
      });
      assert.equal(disabled.statusCode, 403);
      assert.equal(disabled.json().code, 'REGISTRATION_DISABLED');

      const wrongPassword: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'admin', password: 'this password is incorrect' },
      });
      assert.equal(wrongPassword.statusCode, 401);

      const login: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-proto': 'https' },
        payload: { username: 'ADMIN', password: 'a sufficiently long password' },
      });
      assert.equal(login.statusCode, 200);
      assert.match(String(login.headers['set-cookie']), /; Secure/);
    } finally {
      await app.close();
      await db.close();
    }
  });

  test('open registration creates ordinary users', async () => {
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp(true);
    try {
      await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'admin', password: 'a sufficiently long password' },
      });
      const registered: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'member', password: 'another sufficiently long password' },
      });
      assert.equal(registered.statusCode, 201);
      assert.equal(registered.json().user.role, 'user');

      const duplicate: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'MEMBER', password: 'yet another sufficiently long password' },
      });
      assert.equal(duplicate.statusCode, 409);
      assert.equal(duplicate.json().code, 'USERNAME_TAKEN');
    } finally {
      await app.close();
      await db.close();
    }
  });

  test('expired sessions cannot authenticate /api/auth/me', async () => {
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp();
    try {
      const registered: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'admin', password: 'a sufficiently long password' },
      });
      const userId: string = String(registered.json().user.id);
      const token = 'expired-route-session' satisfies string;
      await db.auth.createSession({
        userId,
        tokenHash: hashSessionToken(token),
        expiresAt: Math.floor(Date.now() / 1000) - 1,
      });

      const me: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: `${USER_SESSION_COOKIE}=${token}` },
      });
      assert.equal(me.statusCode, 401);
      assert.equal(me.json().code, 'AUTHENTICATION_REQUIRED');
    } finally {
      await app.close();
      await db.close();
    }
  });

  test('self-service password change preserves the current session and revokes every other session', async () => {
    const limiter: MemoryAuthRateLimiter = new MemoryAuthRateLimiter();
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp(false, limiter);
    try {
      const registered: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'admin', password: 'original sufficiently long password' },
      });
      const firstCookie: string = cookieFrom(registered);
      const secondLogin: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'admin', password: 'original sufficiently long password' },
      });
      const currentCookie: string = cookieFrom(secondLogin);

      const wrongCurrent: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie: currentCookie },
        payload: {
          currentPassword: 'wrong current password',
          newPassword: 'replacement sufficiently long password',
        },
      });
      assert.equal(wrongCurrent.statusCode, 401);

      const changed: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie: currentCookie },
        payload: {
          currentPassword: 'original sufficiently long password',
          newPassword: 'replacement sufficiently long password',
        },
      });
      assert.equal(changed.statusCode, 200);
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: currentCookie } }))
          .statusCode,
        200,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: firstCookie } }))
          .statusCode,
        401,
      );

      const oldLogin: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'admin', password: 'original sufficiently long password' },
      });
      assert.equal(oldLogin.statusCode, 401);
      const newLogin: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'admin', password: 'replacement sufficiently long password' },
      });
      assert.equal(newLogin.statusCode, 200);

      const events: Awaited<ReturnType<typeof db.auth.listSecurityEvents>> =
        await db.auth.listSecurityEvents();
      assert.ok(
        events.some((event) => event.action === 'user.password.change' && event.outcome === 'failure'),
      );
      assert.ok(
        events.some((event) => event.action === 'user.password.change' && event.outcome === 'success'),
      );
    } finally {
      await app.close();
      await limiter.close();
      await db.close();
    }
  });

  test('login throttling returns 429 with Retry-After', async () => {
    const limiter: MemoryAuthRateLimiter = new MemoryAuthRateLimiter();
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp(false, limiter);
    try {
      await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'admin', password: 'a sufficiently long password' },
      });
      let response: LightMyRequestResponse | undefined;
      for (let attempt: number = 0; attempt < 11; attempt += 1) {
        response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: 'admin', password: 'incorrect but sufficiently long' },
        });
      }
      assert.equal(response!.statusCode, 429);
      assert.equal(response!.json().code, 'RATE_LIMITED');
      assert.ok(Number(response!.headers['retry-after']) >= 1);
    } finally {
      await app.close();
      await limiter.close();
      await db.close();
    }
  });

  test('one-proxy trust ignores a client-prepended address when throttling login', async () => {
    const limiter: MemoryAuthRateLimiter = new MemoryAuthRateLimiter();
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp(false, limiter);
    try {
      await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'admin', password: 'a sufficiently long password' },
      });
      let response: LightMyRequestResponse | undefined;
      for (let attempt: number = 0; attempt < 11; attempt += 1) {
        response = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { 'x-forwarded-for': `198.51.100.${attempt + 1}, 203.0.113.8` },
          payload: { username: 'admin', password: 'incorrect but sufficiently long' },
        });
      }
      assert.equal(response!.statusCode, 429);
    } finally {
      await app.close();
      await limiter.close();
      await db.close();
    }
  });

  test('password-change verification is throttled per browser session', async () => {
    const limiter: MemoryAuthRateLimiter = new MemoryAuthRateLimiter();
    const { app, db }: Awaited<ReturnType<typeof createAuthApp>> = await createAuthApp(false, limiter);
    try {
      const registered: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username: 'admin', password: 'original sufficiently long password' },
      });
      const cookie: string = cookieFrom(registered);
      let response: LightMyRequestResponse | undefined;
      for (let attempt: number = 0; attempt < 6; attempt += 1) {
        response = await app.inject({
          method: 'POST',
          url: '/api/auth/change-password',
          headers: { cookie },
          payload: {
            currentPassword: 'wrong current password',
            newPassword: 'replacement sufficiently long password',
          },
        });
      }
      assert.equal(response!.statusCode, 429);
      assert.equal(response!.json().code, 'RATE_LIMITED');
    } finally {
      await app.close();
      await limiter.close();
      await db.close();
    }
  });
});
