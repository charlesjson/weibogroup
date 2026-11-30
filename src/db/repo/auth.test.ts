import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../../api-token.js';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import { hashPassword, verifyPassword } from '../../auth/password.js';
import { hashSessionToken } from '../../auth/session.js';
import {
  AdministratorRequiredError,
  RegistrationDisabledError,
  SelfUserManagementError,
  UsernameTakenError,
  type AppUserRecord,
  type ManagedAppUserRecord,
} from './auth.js';

describe('AuthRepo', () => {
  let db: ChatDatabase;

  before(async () => {
    db = await createTestDatabase();
  });
  after(async () => {
    await db.close();
  });

  test('activates the first registered user as the bootstrap administrator', async () => {
    const passwordHash: string = await hashPassword('bootstrap owner password');
    const owner: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'owner',
      passwordHash,
      registrationEnabled: false,
    });
    assert.equal(owner.id, 'legacy-owner');
    assert.equal(owner.role, 'admin');
    assert.equal((await db.auth.registrationStatus()).setupRequired, false);
  });

  test('serializes concurrent first registrations to exactly one administrator', async () => {
    const raceDb: ChatDatabase = await createTestDatabase();
    try {
      const passwordHash: string = await hashPassword('concurrent bootstrap password');
      const results: [PromiseSettledResult<AppUserRecord>, PromiseSettledResult<AppUserRecord>] =
        await Promise.allSettled([
          raceDb.auth.register({ username: 'first-racer', passwordHash, registrationEnabled: false }),
          raceDb.auth.register({ username: 'second-racer', passwordHash, registrationEnabled: false }),
        ]);
      const fulfilled: PromiseFulfilledResult<AppUserRecord>[] = results.filter(
        (result) => result.status === 'fulfilled',
      );
      const rejected: PromiseRejectedResult | undefined = results.find(
        (result) => result.status === 'rejected',
      );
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
    const passwordHash: string = await hashPassword('another secure password');
    await assert.rejects(
      db.auth.register({ username: 'closed', passwordHash, registrationEnabled: false }),
      RegistrationDisabledError,
    );
    const user: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'second-user',
      passwordHash,
      registrationEnabled: true,
    });
    assert.equal(user.role, 'user');
  });

  test('rejects a username that is already registered', async () => {
    const passwordHash: string = await hashPassword('duplicate username password');
    await assert.rejects(
      db.auth.register({
        username: 'second-user',
        passwordHash,
        registrationEnabled: true,
      }),
      UsernameTakenError,
    );
  });

  test('resolves and revokes opaque sessions', async () => {
    const user: Awaited<ReturnType<typeof db.auth.findForLogin>> = await db.auth.findForLogin('second-user');
    assert.ok(user);
    const tokenHash: string = hashSessionToken('opaque-test-token');
    await db.auth.createSession({ userId: user.id, tokenHash, expiresAt: 2_000_000_000 });
    assert.equal((await db.auth.resolveSession(tokenHash, 1_900_000_000))?.id, user.id);
    await db.auth.revokeSession(tokenHash);
    assert.equal(await db.auth.resolveSession(tokenHash, 1_900_000_000), undefined);
  });

  test('does not resolve an expired session', async () => {
    const user: Awaited<ReturnType<typeof db.auth.findForLogin>> = await db.auth.findForLogin('second-user');
    assert.ok(user);
    const tokenHash: string = hashSessionToken('expired-test-token');
    await db.auth.createSession({ userId: user.id, tokenHash, expiresAt: 1_900_000_000 });
    assert.equal(await db.auth.resolveSession(tokenHash, 1_900_000_000), undefined);
    assert.equal(await db.auth.resolveSession(tokenHash, 1_900_000_001), undefined);
  });

  test('prunes old expired and revoked sessions without deleting active sessions', async () => {
    const user: Awaited<ReturnType<typeof db.auth.findForLogin>> = await db.auth.findForLogin('second-user');
    assert.ok(user);
    const now: number = Math.floor(Date.now() / 1000);
    const expiredHash: string = hashSessionToken('prune-expired-session');
    const revokedHash: string = hashSessionToken('prune-revoked-session');
    const activeHash: string = hashSessionToken('prune-active-session');
    await db.auth.createSession({ userId: user.id, tokenHash: expiredHash, expiresAt: now - 100 });
    await db.auth.createSession({ userId: user.id, tokenHash: revokedHash, expiresAt: now + 3600 });
    await db.auth.createSession({ userId: user.id, tokenHash: activeHash, expiresAt: now + 3600 });
    await db.auth.revokeSession(revokedHash);

    assert.ok((await db.auth.pruneSessions(now + 60)) >= 2);
    assert.equal(await db.auth.resolveSession(expiredHash, now), undefined);
    assert.equal(await db.auth.resolveSession(revokedHash, now), undefined);
    assert.equal((await db.auth.resolveSession(activeHash, now))?.id, user.id);
  });

  test('administrator management creates, updates, disables and resets other users', async () => {
    const admin: Awaited<ReturnType<typeof db.auth.findForLogin>> = await db.auth.findForLogin('owner');
    assert.ok(admin);
    const created: Awaited<ReturnType<typeof db.auth.createManagedUser>> = await db.auth.createManagedUser({
      actorUserId: admin.id,
      username: 'managed-user',
      passwordHash: await hashPassword('managed initial password'),
      role: 'user',
    });
    await db.accounts.upsertAccount({
      accountId: 'managed-account',
      ownerUserId: created.id,
      profileDir: '/tmp/managed-account',
    });
    const apiToken: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: created.id,
      name: 'managed token',
      tokenHash: hashApiToken(apiToken),
      prefix: apiTokenPrefix(apiToken),
      scopes: ['api:read'],
    });
    const sessionHash: string = hashSessionToken('managed-active-session');
    await db.auth.createSession({ userId: created.id, tokenHash: sessionHash, expiresAt: 2_000_000_000 });

    const listed: Awaited<ReturnType<typeof db.auth.listManagedUsers>> =
      await db.auth.listManagedUsers(1_900_000_000);
    const managed: ManagedAppUserRecord | undefined = listed.find((user) => user.id === created.id);
    assert.equal(managed?.accountCount, 1);
    assert.equal(managed?.apiTokenCount, 1);
    assert.equal(managed?.activeSessionCount, 1);

    const renamed: Awaited<ReturnType<typeof db.auth.updateManagedUser>> = await db.auth.updateManagedUser(
      created.id,
      admin.id,
      {
        username: 'managed-renamed',
        role: 'admin',
        status: 'active',
      },
    );
    assert.equal(renamed.username, 'managed-renamed');
    assert.equal(renamed.role, 'admin');

    const resetHash: string = await hashPassword('managed replacement password');
    await db.auth.resetManagedUserPassword(created.id, admin.id, resetHash);
    assert.equal(await db.auth.resolveSession(sessionHash, 1_900_000_000), undefined);
    const login: Awaited<ReturnType<typeof db.auth.findForLogin>> =
      await db.auth.findForLogin('managed-renamed');
    assert.ok(login);
    assert.equal(await verifyPassword('managed replacement password', login.passwordHash), true);

    await db.auth.updateManagedUser(created.id, admin.id, { status: 'disabled' });
    assert.equal(await db.auth.findForLogin('managed-renamed'), undefined);
    assert.equal(await db.apiTokens.findByHash(hashApiToken(apiToken)), undefined);

    await db.auth.updateManagedUser(created.id, admin.id, { status: 'active' });
    assert.equal((await db.apiTokens.findByHash(hashApiToken(apiToken)))?.ownerUserId, created.id);
  });

  test('administrator management cannot mutate the acting administrator', async () => {
    const admin: Awaited<ReturnType<typeof db.auth.findForLogin>> = await db.auth.findForLogin('owner');
    assert.ok(admin);
    await assert.rejects(
      db.auth.updateManagedUser(admin.id, admin.id, { status: 'disabled' }),
      SelfUserManagementError,
    );
    await assert.rejects(
      db.auth.resetManagedUserPassword(admin.id, admin.id, await hashPassword('replacement admin password')),
      SelfUserManagementError,
    );
    await assert.rejects(db.auth.revokeManagedUserSessions(admin.id, admin.id), SelfUserManagementError);
  });

  test('waits for a concurrent password update and refuses the stale verified hash', async () => {
    const raceDb: ChatDatabase = await createTestDatabase({ poolMax: 2 });
    const pool: Pool = (raceDb as unknown as { pool: Pool }).pool;
    const client: PoolClient = await pool.connect();
    let transactionOpen: boolean = false;
    try {
      const user: Awaited<ReturnType<typeof raceDb.auth.register>> = await raceDb.auth.register({
        username: 'password-race-user',
        passwordHash: await hashPassword('password race original'),
        registrationEnabled: false,
      });
      const credentials: Awaited<ReturnType<typeof raceDb.auth.findForLogin>> =
        await raceDb.auth.findForLogin(user.username);
      assert.ok(credentials);
      const newPasswordHash: string = await hashPassword('password race replacement');
      await client.query('BEGIN');
      transactionOpen = true;
      await client.query(
        'UPDATE app_users SET password_hash = $2, updated_at = updated_at + 1 WHERE id = $1',
        [credentials.id, newPasswordHash],
      );

      const staleTokenHash: string = hashSessionToken('stale-credential-login');
      let loginSettled: boolean = false;
      const login: Promise<AppUserRecord | undefined> = raceDb.auth
        .createLoginSession({
          userId: credentials.id,
          expectedPasswordHash: credentials.passwordHash,
          tokenHash: staleTokenHash,
          expiresAt: 2_000_000_000,
        })
        .finally(() => {
          loginSettled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(loginSettled, false, 'login should wait on the password update row lock');
      await client.query('COMMIT');
      transactionOpen = false;

      assert.equal(await login, undefined);
      assert.equal(await raceDb.auth.resolveSession(staleTokenHash, 1_900_000_000), undefined);
      const current: Awaited<ReturnType<typeof raceDb.auth.findForLogin>> = await raceDb.auth.findForLogin(
        user.username,
      );
      assert.ok(current);
      assert.equal(current.passwordHash, newPasswordHash);
    } finally {
      if (transactionOpen) await client.query('ROLLBACK').catch(() => undefined);
      client.release();
      await raceDb.close();
    }
  });

  test('serializes administrators demoting each other and preserves one active administrator', async () => {
    const raceDb: ChatDatabase = await createTestDatabase({ poolMax: 2 });
    try {
      const first: Awaited<ReturnType<typeof raceDb.auth.register>> = await raceDb.auth.register({
        username: 'race-admin-one',
        passwordHash: await hashPassword('race admin one password'),
        registrationEnabled: false,
      });
      const second: Awaited<ReturnType<typeof raceDb.auth.createManagedUser>> =
        await raceDb.auth.createManagedUser({
          actorUserId: first.id,
          username: 'race-admin-two',
          passwordHash: await hashPassword('race admin two password'),
          role: 'admin',
        });
      const results: [PromiseSettledResult<AppUserRecord>, PromiseSettledResult<AppUserRecord>] =
        await Promise.allSettled([
          raceDb.auth.updateManagedUser(second.id, first.id, { role: 'user' }),
          raceDb.auth.updateManagedUser(first.id, second.id, { role: 'user' }),
        ]);
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
      const rejection: PromiseRejectedResult | undefined = results.find(
        (result) => result.status === 'rejected',
      );
      assert.ok(rejection?.status === 'rejected');
      assert.ok(rejection.reason instanceof AdministratorRequiredError);
      const users: Awaited<ReturnType<typeof raceDb.auth.listManagedUsers>> =
        await raceDb.auth.listManagedUsers(Math.floor(Date.now() / 1000));
      assert.equal(users.filter((user) => user.role === 'admin' && user.status === 'active').length, 1);
    } finally {
      await raceDb.close();
    }
  });
});
