import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { matchesAdminOverride, parseAdminOverride } from './admin-override.js';

describe('telegram admin override helpers', () => {
  test('parseAdminOverride splits ids and usernames', () => {
    const parsed: ReturnType<typeof parseAdminOverride> = parseAdminOverride('100 @Alice bob\n200');
    assert.deepEqual(Array.from(parsed.ids).sort(), ['100', '200']);
    assert.deepEqual(Array.from(parsed.usernames).sort(), ['alice', 'bob']);
  });

  test('matchesAdminOverride checks chat id, user id and username', () => {
    const parsed: ReturnType<typeof parseAdminOverride> = parseAdminOverride('100 @Alice');
    assert.equal(matchesAdminOverride({ chatId: '100' }, parsed), true);
    assert.equal(matchesAdminOverride({ userId: '100' }, parsed), true);
    assert.equal(matchesAdminOverride({ username: 'alice' }, parsed), true);
    assert.equal(matchesAdminOverride({ username: 'carol' }, parsed), false);
  });
});
