import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import { hashPassword } from '../../auth/password.js';
import { hashSessionToken } from '../../auth/session.js';
import {
  RegistrationDisabledError, SetupAuthorizationRequiredError, UsernameTakenError,
} from './auth.js';

describe('AuthRepo', () => {
  let db: ChatDatabase;

  before(async () => { db = await createTestDatabase(); });
  after(async () => { await db.close(); });

  test('activates the bootstrap user as the first administrator only with setup authorization', async () => {
    const passwordHash = await hashPassword('bootstrap owner password');
    await assert.rejects(
      db.auth.register({ username: 'owner', passwordHash, setupAuthorized: false, registrationEnabled: false }),
      SetupAuthorizationRequiredError,
    );
    const owner = await db.auth.register({
      username: 'owner', passwordHash, setupAuthorized: true, registrationEnabled: false,
    });
    assert.equal(owner.id, 'legacy-owner');
    assert.equal(owner.role, 'admin');
    assert.equal((await db.auth.registrationStatus()).setupRequired, false);
  });

  test('blocks later registration unless explicitly enabled', async () => {
    const passwordHash = await hashPassword('another secure password');
    await assert.rejects(
      db.auth.register({ username: 'closed', passwordHash, setupAuthorized: false, registrationEnabled: false }),
      RegistrationDisabledError,
    );
    const user = await db.auth.register({
      username: 'second-user', passwordHash, setupAuthorized: false, registrationEnabled: true,
    });
    assert.equal(user.role, 'user');
  });

  test('rejects a username that is already registered', async () => {
    const passwordHash = await hashPassword('duplicate username password');
    await assert.rejects(
      db.auth.register({
        username: 'second-user', passwordHash, setupAuthorized: false, registrationEnabled: true,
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
});
