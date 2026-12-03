import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import { LazycatOidc, OIDC_FLOW_COOKIE, OIDC_LINK_COOKIE } from './lazycat-oidc.js';
import { registerAuthRoutes } from '../viewer/routes/auth.js';
import { registerUserSessionAuthHook } from '../viewer/user-auth.js';
import { createTestDatabase } from '../db/testing.js';
import type { ViewerContext } from '../viewer/context.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

import { startOidcProvider, clientId, clientSecret } from '../../contracts/support/oidc-provider.js';
const origin = 'https://app.example.invalid';
let issuer: string;
let issue: Awaited<ReturnType<typeof startOidcProvider>>['issue'];
let provider: Awaited<ReturnType<typeof startOidcProvider>>;
function oidc(_name: string, provisionNewUsers = false): LazycatOidc {
  return new LazycatOidc({
    issuer,
    clientId,
    clientSecret,
    publicBaseUrl: origin,
    provisionNewUsers,
    allowHttpForTests: true,
  });
}
function cookieHeader(value: unknown): string {
  const cookies: string[] = Array.isArray(value) ? value : [value];
  return cookies
    .filter((cookie): cookie is string => typeof cookie === 'string')
    .filter((cookie) => !cookie.includes('Max-Age=0'))
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ');
}

before(async () => {
  provider = await startOidcProvider(origin);
  ({ issuer, issue } = provider);
});
after(() => provider.close());

describe('LazyCat OAuth identity verification', () => {
  test('uses PKCE and nonce, rejects external continuation, and prevents code replay', async () => {
    const client: LazycatOidc = oidc('good');
    const flow: Awaited<ReturnType<typeof client.start>> = await client.start('//external.example/steal');
    const grant: ReturnType<typeof issue> = issue(flow.location);
    const result: Awaited<ReturnType<typeof client.complete>> = await client.complete(
      grant.code,
      grant.state,
      cookieHeader(flow.cookie),
    );
    assert.deepEqual(result.identity, { issuer, subject: 'platform-user', administrator: true });
    assert.equal(result.callback, '/');
    assert.match(result.linkCookie, /HttpOnly; Secure; SameSite=Lax/);
    await assert.rejects(client.complete(grant.code, grant.state, cookieHeader(flow.cookie)));
  });

  test('rejects missing/incorrect state, unsigned cookies, and cookies used for a different purpose', async () => {
    const client: LazycatOidc = oidc('state');
    const flow: Awaited<ReturnType<typeof client.start>> = await client.start('/admin');
    const grant: ReturnType<typeof issue> = issue(flow.location);
    await assert.rejects(client.complete(grant.code, 'wrong-state', cookieHeader(flow.cookie)));
    await assert.rejects(client.complete(grant.code, grant.state, `${OIDC_FLOW_COOKIE}=unsigned`));
    await assert.rejects(client.complete(grant.code, grant.state));
    const result: Awaited<ReturnType<typeof client.complete>> = await client.complete(
      grant.code,
      grant.state,
      cookieHeader(flow.cookie),
    );
    const substituted: string = cookieHeader(result.linkCookie).replace(OIDC_LINK_COOKIE, OIDC_FLOW_COOKIE);
    await assert.rejects(client.complete('different-code', undefined, substituted));
  });

  test('rejects an incorrect issuer, audience, nonce, expiration, or authorized party', async () => {
    const client: LazycatOidc = oidc('claims');
    for (const claims of [
      { iss: 'https://wrong.example' },
      { aud: 'wrong-client' },
      { nonce: 'wrong-nonce' },
      { exp: 1 },
      { azp: 'wrong-client' },
      { aud: [clientId, 'another-client'] },
    ]) {
      const flow: Awaited<ReturnType<typeof client.start>> = await client.start('/');
      const grant: ReturnType<typeof issue> = issue(flow.location, claims);
      await assert.rejects(client.complete(grant.code, grant.state, cookieHeader(flow.cookie)));
    }
  });

  test('production configuration rejects insecure issuer URLs', () => {
    assert.throws(() => new LazycatOidc({ issuer, clientId, clientSecret, publicBaseUrl: origin }), /HTTPS/);
  });
});

test('HTTP sign-in links only after password proof, preserves app role, and rejects disabled accounts', async () => {
  const client: LazycatOidc = oidc('http');
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const app = Fastify({ trustProxy: 1 }) satisfies FastifyInstance;
  const context = {
    db,
    config: { registrationEnabled: true, publicBaseUrl: origin },
    lazycatOidc: client,
  } as ViewerContext;
  registerUserSessionAuthHook(app, db);
  registerAuthRoutes(app, context);
  try {
    const admin: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'admin', password: 'existing administrator password' },
    });
    const registered: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'member', password: 'existing member password' },
    });
    const userId: string = registered.json().user.id;
    assert.equal(registered.json().user.role, 'user');
    async function callback() {
      const start: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/auth/lazycat/login?callback=%2Fadmin',
      });
      assert.equal(start.statusCode, 302);
      const grant: ReturnType<typeof issue> = issue(String(start.headers.location));
      return app.inject({
        method: 'GET',
        url: `/auth/lazycat/callback?${new URLSearchParams(grant)}`,
        headers: { cookie: cookieHeader(start.headers['set-cookie']), 'x-forwarded-proto': 'https' },
      });
    }
    const unlinked: Awaited<ReturnType<typeof callback>> = await callback();
    assert.equal(unlinked.statusCode, 302);
    assert.match(String(unlinked.headers.location), /^\/login\?/);
    const pendingCookie: string = cookieHeader(unlinked.headers['set-cookie']);
    const failed: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { cookie: pendingCookie, origin },
      payload: { username: 'member', password: 'incorrect password' },
    });
    assert.equal(failed.statusCode, 401);
    assert.equal(await db.auth.externalIdentityUserId(issuer, 'platform-user'), undefined);
    const linked: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { cookie: pendingCookie, origin },
      payload: { username: 'member', password: 'existing member password' },
    });
    assert.equal(linked.statusCode, 200);
    assert.equal(await db.auth.externalIdentityUserId(issuer, 'platform-user'), userId);
    const credentials: Awaited<ReturnType<typeof db.auth.findForLogin>> = await db.auth.findForLogin('admin');
    assert.ok(credentials);
    await assert.rejects(
      db.auth.linkExternalIdentity({
        issuer,
        subject: 'platform-user',
        userId: credentials.id,
        expectedPasswordHash: credentials.passwordHash,
      }),
    );
    assert.equal(await db.auth.externalIdentityUserId(issuer, 'platform-user'), userId);
    const sso: Awaited<ReturnType<typeof callback>> = await callback();
    assert.equal(sso.statusCode, 302);
    assert.equal(sso.headers.location, '/admin');
    const me: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieHeader(sso.headers['set-cookie']) },
    });
    assert.deepEqual(me.json().user, { id: userId, username: 'member', role: 'user' });
    await db.auth.updateManagedUser(userId, admin.json().user.id, { status: 'disabled' });
    const disabled: Awaited<ReturnType<typeof callback>> = await callback();
    assert.equal(disabled.statusCode, 403);
  } finally {
    await app.close();
    await db.close();
  }
});

test('fresh install creates its first admin through OIDC and provisions later users without a local password', async () => {
  const client: LazycatOidc = oidc('fresh', true);
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const app = Fastify({ trustProxy: 1 }) satisfies FastifyInstance;
  const context = {
    db,
    config: { registrationEnabled: true, publicBaseUrl: origin },
    lazycatOidc: client,
  } as ViewerContext;
  registerUserSessionAuthHook(app, db);
  registerAuthRoutes(app, context);
  try {
    const localBootstrap: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'local-admin', password: 'a sufficiently long password' },
    });
    assert.equal(localBootstrap.statusCode, 403);
    async function signIn(subject: string, groups: string[]) {
      const start: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/auth/lazycat/login' });
      const grant: ReturnType<typeof issue> = issue(String(start.headers.location), {
        sub: subject,
        groups,
        preferred_username: subject,
      });
      const callback: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/auth/lazycat/callback?${new URLSearchParams(grant)}`,
        headers: { cookie: cookieHeader(start.headers['set-cookie']), 'x-forwarded-proto': 'https' },
      });
      if (callback.statusCode !== 302) return { status: callback.statusCode, user: undefined };
      const me: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: cookieHeader(callback.headers['set-cookie']) },
      });
      return { status: me.statusCode, user: me.json().user };
    }
    assert.equal((await signIn('ordinary-first', ['NORMAL'])).status, 403);
    assert.equal((await db.auth.registrationStatus()).setupRequired, true);
    const admin: Awaited<ReturnType<typeof signIn>> = await signIn('first-administrator', ['ADMIN']);
    assert.equal(admin.status, 200);
    assert.equal(admin.user.role, 'admin');
    assert.equal(admin.user.username, 'first-administrator');
    assert.equal((await db.auth.registrationStatus()).setupRequired, false);
    const users: { status: number; user: { role: string; id: string } }[] = await Promise.all([
      signIn('new-member', ['NORMAL']),
      signIn('new-member', ['NORMAL']),
    ]);
    assert.equal(users[0].status, 200);
    assert.equal(users[1].status, 200);
    assert.equal(users[0].user.role, 'user');
    assert.equal(users[0].user.id, users[1].user.id);
    const again: Awaited<ReturnType<typeof signIn>> = await signIn('first-administrator', ['NORMAL']);
    assert.equal(again.user.id, admin.user.id);
    assert.equal(again.user.role, 'admin');
  } finally {
    await app.close();
    await db.close();
  }
});
