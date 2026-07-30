import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../../api-token.js';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import { hashPassword, verifyPassword } from '../../auth/password.js';
import { hashSessionToken } from '../../auth/session.js';
import {
  RegistrationDisabledError, SelfUserManagementError, UsernameTakenError,
} from './auth.js';

describe('AuthRepo', () => {
  let db: ChatDatabase;

  before(async () => { db = await createTestDatabase(); });
  after(async () => { await db.close(); });

  test('activates the first registered user as the bootstrap administrator', async () => {
    const passwordHash = await hashPassword('bootstrap owner password');
    const owner = await db.auth.register({
      username: 'owner', passwordHash, registrationEnabled: false,
    });
    assert.equal(owner.id, 'legacy-owner');
    assert.equal(owner.role, 'admin');
    assert.equal((await db.auth.registrationStatus()).setupRequired, false);
  });

  test('serializes concurrent first registrations to exactly one administrator', async () => {
    const raceDb = await createTestDatabase();
    try {
      const passwordHash = await hashPassword('concurrent bootstrap password');
      const results = await Promise.allSettled([
        raceDb.auth.register({ username: 'first-racer', passwordHash, registrationEnabled: false }),
        raceDb.auth.register({ username: 'second-racer', passwordHash, registrationEnabled: false }),
      ]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.find((result) => result.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(fulfilled[0]?.value.id, 'legacy-owner');
      assert.equal(fulfilled[0]?.value.role, 'admin');
      assert.ok(rejected?.status === 'rejected');
      assert.ok(rejected.reason instanceof RegistrationDisabledError);
    } finally {
      await raceDb.close();
    }
  });

  test('blocks later registration unless explicitly enabled', async () => {
    const passwordHash = await hashPassword('another secure password');
    await assert.rejects(
      db.auth.register({ username: 'closed', passwordHash, registrationEnabled: false }),
      RegistrationDisabledError,
    );
    const user = await db.auth.register({
      username: 'second-user', passwordHash, registrationEnabled: true,
    });
    assert.equal(user.role, 'user');
  });

  test('rejects a username that is already registered', async () => {
    const passwordHash = await hashPassword('duplicate username password');
    await assert.rejects(
      db.auth.register({
        username: 'second-user', passwordHash, registrationEnabled: true,
      }),
      UsernameTakenError,
    );
  });

  test('resolves and revokes opaque sessions', async () => {
    const user = await db.auth.findForLogin('second-user');
    assert.ok(user);
    const tokenHash = hashSessionToken('opaque-test-token');
    await db.auth.createSession({ userId: user.id, tokenHash, expiresAt: 2_000_000_000 });
    assert.equal((await db.auth.resolveSession(tokenHash, 1_900_000_000))?.id, user.id);
    await db.auth.revokeSession(tokenHash);
    assert.equal(await db.auth.resolveSession(tokenHash, 1_900_000_000), undefined);
  });

  test('does not resolve an expired session', async () => {
    const user = await db.auth.findForLogin('second-user');
    assert.ok(user);
    const tokenHash = hashSessionToken('expired-test-token');
    await db.auth.createSession({ userId: user.id, tokenHash, expiresAt: 1_900_000_000 });
    assert.equal(await db.auth.resolveSession(tokenHash, 1_900_000_000), undefined);
    assert.equal(await db.auth.resolveSession(tokenHash, 1_900_000_001), undefined);
  });

  test('administrator management creates, updates, disables and resets other users', async () => {
    const admin = await db.auth.findForLogin('owner');
    assert.ok(admin);
    const created = await db.auth.createManagedUser({
      username: 'managed-user',
      passwordHash: await hashPassword('managed initial password'),
      role: 'user',
    });
    await db.accounts.upsertAccount({
      accountId: 'managed-account', ownerUserId: created.id, profileDir: '/tmp/managed-account',
    });
    const apiToken = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: created.id,
      name: 'managed token',
      tokenHash: hashApiToken(apiToken),
      prefix: apiTokenPrefix(apiToken),
      scopes: ['api:read'],
    });
    const sessionHash = hashSessionToken('managed-active-session');
    await db.auth.createSession({ userId: created.id, tokenHash: sessionHash, expiresAt: 2_000_000_000 });

    const listed = await db.auth.listManagedUsers(1_900_000_000);
    const managed = listed.find((user) => user.id === created.id);
    assert.equal(managed?.accountCount, 1);
    assert.equal(managed?.apiTokenCount, 1);
    assert.equal(managed?.activeSessionCount, 1);

    const renamed = await db.auth.updateManagedUser(created.id, admin.id, {
      username: 'managed-renamed', role: 'admin', status: 'active',
    });
    assert.equal(renamed.username, 'managed-renamed');
    assert.equal(renamed.role, 'admin');

    const resetHash = await hashPassword('managed replacement password');
    await db.auth.resetManagedUserPassword(created.id, admin.id, resetHash);
    assert.equal(await db.auth.resolveSession(sessionHash, 1_900_000_000), undefined);
    const login = await db.auth.findForLogin('managed-renamed');
    assert.ok(login);
    assert.equal(await verifyPassword('managed replacement password', login.passwordHash), true);

    await db.auth.updateManagedUser(created.id, admin.id, { status: 'disabled' });
    assert.equal(await db.auth.findForLogin('managed-renamed'), undefined);
    assert.equal(await db.apiTokens.findByHash(hashApiToken(apiToken)), undefined);

    await db.auth.updateManagedUser(created.id, admin.id, { status: 'active' });
    assert.equal((await db.apiTokens.findByHash(hashApiToken(apiToken)))?.ownerUserId, created.id);
  });

  test('administrator management cannot mutate the acting administrator', async () => {
    const admin = await db.auth.findForLogin('owner');
    assert.ok(admin);
    await assert.rejects(
      db.auth.updateManagedUser(admin.id, admin.id, { status: 'disabled' }),
      SelfUserManagementError,
    );
    await assert.rejects(
      db.auth.resetManagedUserPassword(admin.id, admin.id, await hashPassword('replacement admin password')),
      SelfUserManagementError,
    );
    await assert.rejects(
      db.auth.revokeManagedUserSessions(admin.id, admin.id),
      SelfUserManagementError,
    );
  });
});
