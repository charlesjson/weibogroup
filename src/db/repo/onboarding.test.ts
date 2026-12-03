import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import type { OnboardingSession } from '../types.js';

describe('OnboardingRepo', () => {
  // Each test gets an isolated schema so onboarding rows never leak between them.
  let db: ChatDatabase;
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    await db.close();
  });

  test('createSession round-trips and defaults to pending', async () => {
    const s: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'qr',
      label: 'test-acct',
    });
    assert.equal(s.status, 'pending');
    assert.equal(s.mode, 'qr');
    assert.equal(s.label, 'test-acct');
    const fetched: Awaited<ReturnType<typeof db.onboarding.getSession>> = await db.onboarding.getSession(
      s.id,
    );
    assert.equal(fetched?.id, s.id);
  });

  test('a new owner session supersedes the previous active session', async () => {
    const first: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'qr',
    });
    const second: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession(
      { ownerUserId: BOOTSTRAP_OWNER_ID, mode: 'qr' },
    );

    assert.equal((await db.onboarding.getSession(first.id))?.status, 'canceled');
    const claimed: Awaited<ReturnType<typeof db.onboarding.claimNextPending>> =
      await db.onboarding.claimNextPending();
    assert.equal(claimed?.id, second.id);
    assert.equal(claimed?.status, 'launching');
    assert.ok(claimed?.claimedAt);
    assert.equal(await db.onboarding.claimNextPending(), undefined);
  });

  test('concurrent owner sessions leave only the newest active', async () => {
    const sessions: [OnboardingSession, OnboardingSession] = await Promise.all([
      db.onboarding.createSession({ ownerUserId: BOOTSTRAP_OWNER_ID, mode: 'qr' }),
      db.onboarding.createSession({ ownerUserId: BOOTSTRAP_OWNER_ID, mode: 'sms', phone: '13800000000' }),
    ]);

    const active: Awaited<ReturnType<typeof db.onboarding.listActiveSessions>> =
      await db.onboarding.listActiveSessions();
    assert.equal(active.length, 1);
    assert.ok(sessions.some((session) => session.id === active[0]?.id));
    const stored: (OnboardingSession | undefined)[] = await Promise.all(
      sessions.map((session) => db.onboarding.getSession(session.id)),
    );
    assert.equal(stored.filter((session) => session?.status === 'canceled').length, 1);
  });

  test('an expired, canceled or differently owned QR cannot install an account session', async () => {
    const account = { accountId: '70101', ownerUserId: BOOTSTRAP_OWNER_ID, profileDir: '/unused/70101' };
    const start = () => db.onboarding.createSession({ ownerUserId: BOOTSTRAP_OWNER_ID, mode: 'qr' });
    const expired = await start();
    await db.onboarding.update(expired.id, { status: 'awaiting_confirm', qrExpiresAt: 1 });
    assert.equal(await db.onboarding.completeQr(expired.id, account, []), false);
    const canceled = await start();
    await db.onboarding.update(canceled.id, {
      status: 'awaiting_confirm',
      qrExpiresAt: (await db.groups.currentEpoch()) + 60,
    });
    assert.equal(
      await db.onboarding.completeQr(canceled.id, { ...account, ownerUserId: 'another-owner' }, []),
      false,
    );
    await db.onboarding.cancel(canceled.id, BOOTSTRAP_OWNER_ID);
    await db.onboarding.update(canceled.id, { status: 'awaiting_confirm' });
    assert.equal(await db.onboarding.completeQr(canceled.id, account, []), false);
    assert.equal((await db.onboarding.getSession(canceled.id))?.status, 'canceled');
    assert.equal(await db.accounts.getAccount(account.accountId), undefined);
  });

  test('SMS code relay is stored then cleared on consume', async () => {
    const s: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'sms',
      phone: '13800000000',
    });
    await db.onboarding.update(s.id, { status: 'awaiting_code' });
    await db.onboarding.setCode(s.id, '123456');
    assert.equal((await db.onboarding.getSession(s.id))?.codeInput, '123456');
    await db.onboarding.update(s.id, { codeInput: null });
    assert.equal((await db.onboarding.getSession(s.id))?.codeInput, undefined);
  });

  test('SMS resend can be requested only while awaiting a code', async () => {
    const sms: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'sms',
      phone: '13800000000',
    });

    assert.equal(await db.onboarding.requestSmsResend(sms.id), undefined);
    await db.onboarding.update(sms.id, { status: 'awaiting_code' });

    const requested: Awaited<ReturnType<typeof db.onboarding.requestSmsResend>> =
      await db.onboarding.requestSmsResend(sms.id);
    assert.ok(requested?.smsResendRequestedAt);
    assert.equal(requested.status, 'awaiting_code');
    const qr: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'qr',
    });
    await db.onboarding.update(qr.id, { status: 'awaiting_scan' });
    assert.equal(await db.onboarding.requestSmsResend(qr.id), undefined);
  });

  test('manual verification action is stored only while awaiting verification', async () => {
    const s: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'sms',
      phone: '13800000000',
    });
    assert.equal(
      await db.onboarding.setVerificationAction(s.id, '{"type":"click","xRatio":0.5,"yRatio":0.5}'),
      undefined,
    );

    await db.onboarding.update(s.id, {
      status: 'awaiting_verification',
      verificationImage: 'data:image/png;base64,AA==',
      verificationPrompt: 'click',
      verificationRequestedAt: 123,
    });
    const updated: Awaited<ReturnType<typeof db.onboarding.setVerificationAction>> =
      await db.onboarding.setVerificationAction(s.id, '{"type":"click","xRatio":0.5,"yRatio":0.5}');
    assert.equal(updated?.status, 'awaiting_verification');
    assert.equal(updated?.verificationInput, '{"type":"click","xRatio":0.5,"yRatio":0.5}');
    assert.equal(updated?.verificationImage, 'data:image/png;base64,AA==');
  });

  test('success update records the resolved account', async () => {
    const s: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'qr',
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: '999',
      profileDir: '/p/999',
    });
    await db.onboarding.update(s.id, { status: 'success', accountId: '999', profileDir: '/p/999' });
    const done: Awaited<ReturnType<typeof db.onboarding.getSession>> = await db.onboarding.getSession(s.id);
    assert.equal(done?.status, 'success');
    assert.equal(done?.accountId, '999');
  });

  test('canceled sessions are not claimable', async () => {
    const s: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'qr',
    });
    await db.onboarding.cancel(s.id);
    assert.equal((await db.onboarding.getSession(s.id))?.status, 'canceled');
    assert.equal(await db.onboarding.claimNextPending(), undefined);
  });

  test('expireStale expires in-flight sessions older than the cutoff', async () => {
    const s: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      mode: 'qr',
    });
    // Cutoff far in the future so the just-created row counts as stale.
    const future: number = Math.floor(Date.now() / 1000) + 3600;
    const count: number = await db.onboarding.expireStale(future);
    assert.ok(count >= 1);
    assert.equal((await db.onboarding.getSession(s.id))?.status, 'expired');
  });
});
