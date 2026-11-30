import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { hashPassword } from '../../auth/password.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ViewerContext } from '../context.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerApplicationUserRoutes } from './application-users.js';

describe('administrator application-user management', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;
  let adminId: string;
  let memberId: string;
  let adminCookie: string;
  let memberCookie: string;

  async function sessionCookie(userId: string): Promise<string> {
    const token: string = generateSessionToken();
    await db.auth.createSession({
      userId,
      tokenHash: hashSessionToken(token),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    return `${USER_SESSION_COOKIE}=${token}`;
  }

  before(async () => {
    db = await createTestDatabase();
    const admin: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'admin-manager',
      passwordHash: await hashPassword('administrator password'),
      registrationEnabled: false,
    });
    const member: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'ordinary-member',
      passwordHash: await hashPassword('ordinary member password'),
      registrationEnabled: true,
    });
    adminId = admin.id;
    memberId = member.id;
    adminCookie = await sessionCookie(adminId);
    memberCookie = await sessionCookie(memberId);

    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    registerUserSessionAuthHook(app, db);
    registerApplicationUserRoutes(app, { db } as ViewerContext);
    await app.ready();
  });

  after(async () => {
    await app.close();
    await db.close();
  });

  test('ordinary users cannot access registered-user administration', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/application-users',
      headers: { cookie: memberCookie },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, 'ADMINISTRATOR_REQUIRED');
    const audit: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/security-audit',
      headers: { cookie: memberCookie },
    });
    assert.equal(audit.statusCode, 403);
  });

  test('administrators create, edit, disable and revoke other users but not themselves', async () => {
    const headers: { cookie: string } = { cookie: adminCookie };
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/application-users',
      headers,
      payload: { username: 'Managed-New', password: 'managed user password', role: 'user' },
    });
    assert.equal(created.statusCode, 201);
    const createdId: string = String(created.json().user.id);
    assert.equal(created.json().user.username, 'managed-new');

    const duplicate: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/application-users',
      headers,
      payload: { username: 'MANAGED-NEW', password: 'another managed password' },
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().code, 'USERNAME_TAKEN');

    const managedCookie: string = await sessionCookie(createdId);
    const updated: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/admin/application-users/${createdId}`,
      headers,
      payload: { username: 'managed-renamed', role: 'admin', status: 'active' },
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().user.role, 'admin');

    const reset: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/application-users/${createdId}/reset-password`,
      headers,
      payload: { password: 'replacement managed password' },
    });
    assert.equal(reset.statusCode, 200);
    assert.equal(
      await db.auth.resolveSession(
        hashSessionToken(managedCookie.split('=', 2)[1]!),
        Math.floor(Date.now() / 1000),
      ),
      undefined,
    );

    const replacementCookie: string = await sessionCookie(createdId);
    const revoked: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/application-users/${createdId}/revoke-sessions`,
      headers,
    });
    assert.equal(revoked.statusCode, 200);
    assert.equal(
      await db.auth.resolveSession(
        hashSessionToken(replacementCookie.split('=', 2)[1]!),
        Math.floor(Date.now() / 1000),
      ),
      undefined,
    );

    const disabled: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/admin/application-users/${createdId}`,
      headers,
      payload: { status: 'disabled' },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().user.status, 'disabled');

    const listed: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/application-users',
      headers,
    });
    assert.equal(listed.statusCode, 200);
    assert.ok(listed.json().users.some((user: { id: string }) => user.id === createdId));

    const selfMutation: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/admin/application-users/${adminId}`,
      headers,
      payload: { status: 'disabled' },
    });
    assert.equal(selfMutation.statusCode, 409);
    assert.equal(selfMutation.json().code, 'SELF_MANAGEMENT_FORBIDDEN');

    const audit: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/security-audit?limit=100',
      headers,
    });
    assert.equal(audit.statusCode, 200);
    const actions: string[] = audit.json().events.map((event: { action: string }) => event.action);
    assert.ok(actions.includes('user.create'));
    assert.ok(actions.includes('user.update'));
    assert.ok(actions.includes('user.password.reset'));
    assert.ok(actions.includes('user.sessions.revoke'));
  });
});
