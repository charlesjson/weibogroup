import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveChatTarget, resolveTargets } from './targets.js';

describe('resolveChatTarget', () => {
  test('t.me links resolve to @username', () => {
    assert.equal(resolveChatTarget('https://t.me/mychannel').chatId, '@mychannel');
    assert.equal(resolveChatTarget('t.me/mychannel').chatId, '@mychannel');
    assert.equal(resolveChatTarget('http://telegram.me/mychannel').chatId, '@mychannel');
  });

  test('message links use the first path segment', () => {
    assert.equal(resolveChatTarget('https://t.me/mychannel/42').chatId, '@mychannel');
  });

  test('annotated "label (from t.me/x)" extracts the link', () => {
    const r: ReturnType<typeof resolveChatTarget> = resolveChatTarget('客服群 (from t.me/mychannel)');
    assert.equal(r.chatId, '@mychannel');
    assert.equal(r.kind, 'username');
    assert.equal(r.raw, '客服群 (from t.me/mychannel)');
  });

  test('bare @username and embedded @username', () => {
    assert.equal(resolveChatTarget('@mychannel').chatId, '@mychannel');
    assert.equal(resolveChatTarget('通知频道 <@mychannel>').chatId, '@mychannel');
  });

  test('numeric ids pass through (channel and user)', () => {
    assert.deepEqual(
      [resolveChatTarget('-1001234567890').chatId, resolveChatTarget('12345678').chatId],
      ['-1001234567890', '12345678'],
    );
    assert.equal(resolveChatTarget('客服 -1001234567890').chatId, '-1001234567890');
  });

  test('invite links are rejected with a warning', () => {
    const plus: ReturnType<typeof resolveChatTarget> = resolveChatTarget('https://t.me/+AbCdEfGh');
    assert.equal(plus.chatId, null);
    assert.equal(plus.kind, 'invite');
    assert.ok(plus.warning);
    assert.equal(resolveChatTarget('t.me/joinchat/AAAAbbbb').kind, 'invite');
  });

  test('unresolvable label warns', () => {
    const r: ReturnType<typeof resolveChatTarget> = resolveChatTarget('某个用户');
    assert.equal(r.chatId, null);
    assert.equal(r.kind, 'unknown');
    assert.ok(r.warning);
  });

  test('empty line', () => {
    assert.equal(resolveChatTarget('   ').kind, 'empty');
  });
});

describe('resolveTargets', () => {
  test('dedupes and drops unusable lines', () => {
    const { targets, resolved }: ReturnType<typeof resolveTargets> = resolveTargets([
      'https://t.me/chan',
      '@chan',
      '-100999',
      't.me/+invite',
      '乱写',
    ]);
    assert.deepEqual(targets, ['@chan', '-100999']); // @chan deduped, invite+garbage dropped
    assert.equal(resolved.length, 5);
  });
});
