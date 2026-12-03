import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createTestDatabase } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';

test('targeted QR replacement is atomic and survives concurrent attempts and stale rotations', async (t) => {
  const db = await createTestDatabase({ poolMax: 3 });
  t.after(() => db.close());
  const other = await db.auth
    .register({ username: 'admin-one', passwordHash: 'unused', registrationEnabled: true })
    .then(() =>
      db.auth.register({ username: 'owner-two', passwordHash: 'unused', registrationEnabled: true }),
    );
  const uid = '14801',
    otherUid = '14802',
    accountId = 'first-alias';
  const account = {
    accountId,
    uid,
    ownerUserId: owner,
    label: 'preserve',
    profileDir: '/first-profile',
    enabled: false,
    configId: 'stable',
  };
  const fresh = [{ name: 'fixture', value: randomUUID() }],
    old = [{ name: 'fixture', value: randomUUID() }];
  await db.accounts.upsertAccount(account);
  await db.accounts.updateAccountCookies(accountId, old);
  await db.accounts.upsertAccount({
    accountId: otherUid,
    uid: otherUid,
    ownerUserId: other.id,
    profileDir: '/second',
  });
  await db.groups.upsertGroup(accountId, '3', 'original', true);
  await db.messages.upsertMessage({ accountId, groupId: '3', messageId: '77', rawJson: {} });
  const row = () => db.accounts.getAccount(accountId, owner);
  async function awaiting(targetAccountId?: string) {
    const task = await db.onboarding.createSession({ ownerUserId: owner, targetAccountId, mode: 'qr' });
    assert.equal(task.targetAccountId, targetAccountId);
    await db.onboarding.update(task.id, {
      status: 'awaiting_confirm',
      qrExpiresAt: (await db.groups.currentEpoch()) + 90,
    });
    return task.id;
  }
  const initial = await row();
  await assert.rejects(
    db.onboarding.createSession({ ownerUserId: other.id, targetAccountId: accountId, mode: 'qr' }),
    /TARGET_NOT_FOUND/,
  );
  const addition = await awaiting();
  await assert.rejects(db.onboarding.completeQr(addition, account, fresh), /USE_RESCAN/);
  const wrong = await awaiting(accountId);
  await assert.rejects(db.onboarding.completeQr(wrong, { ...account, uid: otherUid }, fresh), /UID_MISMATCH/);
  assert.equal(await db.onboarding.completeQr(wrong, { ...account, ownerUserId: other.id }, fresh), false);
  const expired = await awaiting(accountId);
  await db.onboarding.update(expired, { qrExpiresAt: 1 });
  assert.equal(await db.onboarding.completeQr(expired, account, fresh), false);
  const canceled = await awaiting(accountId);
  await db.onboarding.cancel(canceled, owner);
  assert.equal(await db.onboarding.completeQr(canceled, account, fresh), false);
  const [a, b] = await Promise.all([
    db.onboarding.createSession({ ownerUserId: owner, targetAccountId: accountId, mode: 'qr' }),
    db.onboarding.createSession({ ownerUserId: owner, targetAccountId: accountId, mode: 'qr' }),
  ]);
  const latest = await db.onboarding.getSession(a.id);
  const [active, stale] = latest?.status === 'pending' ? [a, b] : [b, a];
  for (const attempt of [stale, active])
    await db.onboarding.update(attempt.id, {
      status: 'awaiting_confirm',
      qrExpiresAt: (await db.groups.currentEpoch()) + 60,
    });
  assert.deepEqual(await row(), initial);
  assert.equal(await db.onboarding.completeQr(stale.id, account, fresh), false);
  const rotated = JSON.stringify([{ name: 'fixture', value: randomUUID() }]);
  assert.equal(await db.accounts.rotateCookies(accountId, owner, JSON.stringify(old), rotated, 0), true);
  // An online collector may hold the account lease throughout confirmation.
  assert.equal(await db.accounts.acquireAccountLease('stable', 'worker', 60), true);
  assert.equal(
    await db.onboarding.completeQr(
      active.id,
      { ...account, label: 'new', profileDir: '/wrong', enabled: true },
      fresh,
    ),
    true,
  );
  assert.equal(await db.onboarding.completeQr(active.id, account, old), false);
  assert.equal(await db.onboarding.completeQr(stale.id, account, old), false);
  assert.equal(await db.accounts.rotateCookies(accountId, owner, rotated, '[]', 0), false);
  assert.equal(await db.accounts.rotateCookies(accountId, owner, JSON.stringify(fresh), '[]', 0), false);
  await db.accounts.updateSessionStatus(accountId, 'needs-login', undefined, 0);
  const saved = await row();
  assert.equal(saved?.cookiesJson, JSON.stringify(fresh));
  assert.equal(saved?.sessionGeneration, 1);
  assert.equal(await db.accounts.getSessionStatus(accountId), 'active');
  assert.equal(saved?.enabled, 0);
  assert.equal(saved?.label, 'preserve');
  assert.equal(saved?.profileDir, '/first-profile');
  assert.equal(saved?.configId, 'stable');
  assert.equal((await db.groups.trackedGroups(accountId)).length, 1);
  assert.equal(await db.messages.countMessages({ accountId, groupId: '3' }), 1);
  assert.equal((await db.accounts.getAccount(otherUid, other.id))?.cookiesJson, null);
});
