import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from '../db/testing.js';
import { syncConfiguredGroupTracking } from './group-tracking.js';

describe('syncConfiguredGroupTracking', () => {
  test('tracked:false disables an existing tracked group', async () => {
    const db = await createTestDatabase();
    await db.accounts.upsertAccount({ accountId: 'acc1', profileDir: '/tmp/test' });
    await db.groups.upsertGroup('acc1', 'g1', 'Group 1');

    await syncConfiguredGroupTracking(db, 'acc1', {
      id: 'g1',
      name: 'Group 1',
      tracked: false,
    });

    const groups = await db.groups.listGroups('acc1');
    assert.equal(Number(groups[0].tracked), 0);
    await db.close();
  });

  test('plain contact sync upserts still preserve a manually tracked group', async () => {
    const db = await createTestDatabase();
    await db.accounts.upsertAccount({ accountId: 'acc1', profileDir: '/tmp/test' });
    await db.groups.upsertGroup('acc1', 'g1', 'Group 1', undefined, false);
    await db.groups.setGroupTracked('acc1', 'g1', true);

    // Contact discovery should not undo a manual enable.
    await db.groups.upsertGroup('acc1', 'g1', 'Group 1', undefined, false);

    const groups = await db.groups.listGroups('acc1');
    assert.equal(Number(groups[0].tracked), 1);
    await db.close();
  });
});
