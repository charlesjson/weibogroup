import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import Fastify from 'fastify';
import { LazycatOidc, OIDC_FLOW_COOKIE, OIDC_LINK_COOKIE } from './lazycat-oidc.js';
import { registerAuthRoutes } from '../viewer/routes/auth.js';
import { registerUserSessionAuthHook } from '../viewer/user-auth.js';
import { createTestDatabase } from '../db/testing.js';
import type { ViewerContext } from '../viewer/context.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

const clientId = 'test-client' satisfies string;
const clientSecret = 'test-oidc-secret' satisfies string;
const origin = 'https://app.example.invalid' satisfies string;
let issuer: string;
let privateKey: CryptoKey;
let publicJwk: Awaited<ReturnType<typeof exportJWK>>;
const grants = new Map<string, { challenge: string; nonce: string; claims: JWTPayload }>();
const provider: Server<typeof IncomingMessage, typeof ServerResponse> = createServer(
  async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/.well-known/openid-configuration') {
      response.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
        }),
      );
    } else if (request.url === '/keys') {
      response.end(JSON.stringify({ keys: [publicJwk] }));
    } else if (request.url === '/token') {
      let body: string = '';
      for await (const chunk of request) body += chunk;
      const form: URLSearchParams = new URLSearchParams(body);
      const code: string = form.get('code') || '';
      const grant: ReturnType<typeof grants.get> = grants.get(code);
      grants.delete(code); // Authorization codes may only be redeemed once.
      if (
        !grant ||
        request.headers.authorization !==
          `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` ||
        form.get('redirect_uri') !== `${origin}/auth/lazycat/callback` ||
        createHash('sha256')
          .update(form.get('code_verifier') || '')
          .digest('base64url') !== grant.challenge
      ) {
        response.writeHead(400).end('{"error":"invalid_grant"}');
        return;
      }
      const now: number = Math.floor(Date.now() / 1000);
      const token: string = await new SignJWT({
        nonce: grant.nonce,
        groups: ['ADMIN'],
        iss: issuer,
        aud: clientId,
        sub: 'platform-user',
        iat: now,
        exp: now + 300,
        ...grant.claims,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .sign(privateKey);
      response.end(JSON.stringify({ id_token: token }));
    } else response.writeHead(404).end('{}');
  },
);

function issue(location: string, claims: JWTPayload = {}): { code: string; state: string } {
  const query: URLSearchParams = new URL(location).searchParams;
  assert.equal(query.get('code_challenge_method'), 'S256');
  const code: ReturnType<typeof randomUUID> = randomUUID();
  grants.set(code, { challenge: query.get('code_challenge')!, nonce: query.get('nonce')!, claims });
  return { code, state: query.get('state')! };
}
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
  const keys: Awaited<ReturnType<typeof generateKeyPair>> = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'test-key', alg: 'RS256' };
  await new Promise<void>((accept) => provider.listen(0, '127.0.0.1', accept));
  const address: ReturnType<typeof provider.address> = provider.address();
  assert.ok(address && typeof address === 'object');
  issuer = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  await new Promise<void>((accept, reject) => provider.close((error) => (error ? reject(error) : accept())));
});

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
