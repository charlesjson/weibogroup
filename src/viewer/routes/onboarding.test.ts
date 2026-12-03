import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import Fastify from 'fastify';
import { poolOf } from '../../testing/collector-matcher.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ViewerContext } from '../context.js';
import { registerOnboardingRoutes } from './onboarding.js';

test('replays browser rescan responses and fences late confirmation against the real account', async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const owner = await db.auth.register({
    username: 'owner',
    passwordHash: 'fixture',
    registrationEnabled: true,
  });
  const other = await db.auth.register({
    username: 'other',
    passwordHash: 'fixture',
    registrationEnabled: true,
  });
  const account = { accountId: 'acc-1', ownerUserId: owner.id, uid: '10001', profileDir: '/fixture' };
  const old = [{ name: 'fixture', value: 'old' }];
  const refreshed = [{ name: 'fixture', value: 'refreshed' }];
  await db.accounts.upsertAccount(account);
  await db.accounts.updateAccountCookies(account.accountId, old);
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (req) => {
    req.principal = {
      userId: req.headers['x-other'] ? other.id : owner.id,
      username: 'fixture',
      role: 'user',
      credential: 'session',
    };
  });
  registerOnboardingRoutes(app, { db } as ViewerContext);
  const trace = JSON.parse(readFileSync('contracts/viewer/rescan.json', 'utf8'));
  const startedAt = await db.groups.currentEpoch();
  for (const step of trace) {
    const session = step.body.session;
    const expectedExpiry = step.method === 'GET' ? (await db.groups.currentEpoch()) + 60 : null;
    if (expectedExpiry !== null) {
      await db.onboarding.update(session.id, {
        status: 'awaiting_confirm',
        qrExpiresAt: expectedExpiry,
      });
    }
    if (step.url.endsWith('/cancel')) {
      const foreign = await app.inject({ method: 'POST', url: step.url, headers: { 'x-other': 'yes' } });
      assert.equal(foreign.statusCode, 404);
      assert.deepEqual(foreign.json(), { error: 'session not found' });
      assert.equal((await db.onboarding.getSession(session.id, owner.id))?.status, 'awaiting_confirm');
      assert.equal(
        (await db.accounts.getAccount(account.accountId, owner.id))?.cookiesJson,
        JSON.stringify(old),
      );
      if (session.status === 'success')
        assert.equal(await db.onboarding.completeQr(session.id, account, refreshed), true);
    }
    const response = await app.inject({
      method: step.method,
      url: step.url,
      payload: step.payload ?? undefined,
    });
    assert.equal(response.statusCode, step.status);
    assert.equal(response.headers['cache-control'], 'no-store');
    const actual = response.json();
    // Read the persisted columns directly: the route obtains its DTO through getSession().
    const {
      rows: [stored],
    } = await poolOf(db).query(
      `select qr_expires_at, created_at, updated_at, extract(epoch from now())::int as observed_at
       from account_onboarding_sessions where id = $1 and owner_user_id = $2`,
      [session.id, owner.id],
    );
    assert.ok(stored);
    assert.ok(Number.isSafeInteger(stored.created_at) && stored.created_at > 0);
    assert.ok(Number.isSafeInteger(stored.updated_at));
    assert.equal(stored.qr_expires_at, expectedExpiry, 'persisted expiry matches fixture seconds');
    assert.equal(actual.session.qrExpiresAt, stored.qr_expires_at, 'HTTP expiry matches raw PG seconds');
    assert.equal(actual.session.createdAt, stored.created_at, 'HTTP creation time matches raw PG seconds');
    assert.equal(actual.session.updatedAt, stored.updated_at, 'HTTP update time matches raw PG seconds');
    assert.ok(
      startedAt <= stored.created_at &&
        stored.created_at <= stored.updated_at &&
        stored.updated_at <= stored.observed_at,
    );
    if (expectedExpiry !== null)
      assert.ok(expectedExpiry > stored.observed_at && expectedExpiry <= stored.observed_at + 60);
    for (const field of ['createdAt', 'updatedAt', 'qrExpiresAt']) {
      if (session[field] !== null) actual.session[field] = session[field];
    }
    assert.deepEqual(actual, step.body);
    if (session.status === 'canceled') {
      assert.equal(await db.onboarding.completeQr(session.id, account, refreshed), false);
      assert.equal(
        (await db.accounts.getAccount(account.accountId, owner.id))?.cookiesJson,
        JSON.stringify(old),
      );
    }
  }
  assert.equal(
    (await db.accounts.getAccount(account.accountId, owner.id))?.cookiesJson,
    JSON.stringify(refreshed),
  );
});
