import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import Fastify from 'fastify';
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
  for (const step of trace) {
    const session = step.body.session;
    if (step.method === 'GET') {
      await db.onboarding.update(session.id, {
        status: 'awaiting_confirm',
        qrExpiresAt: (await db.groups.currentEpoch()) + 60,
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
    // The DB assigns epoch seconds. Compare their type and order before normalizing the clock.
    assert.ok(Number.isSafeInteger(actual.session.createdAt) && actual.session.createdAt > 0);
    assert.ok(
      Number.isSafeInteger(actual.session.updatedAt) && actual.session.updatedAt >= actual.session.createdAt,
    );
    const stored = await db.onboarding.getSession(session.id, owner.id);
    assert.ok(stored);
    assert.equal(actual.session.createdAt, stored.createdAt);
    assert.equal(actual.session.updatedAt, stored.updatedAt);
    assert.equal(actual.session.qrExpiresAt, stored.qrExpiresAt ?? null);
    if (session.qrExpiresAt !== null) {
      const now = await db.groups.currentEpoch();
      assert.ok(actual.session.qrExpiresAt > now && actual.session.qrExpiresAt <= now + 60);
    }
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
