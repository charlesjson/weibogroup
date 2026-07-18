import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { removeAccountProfileDirectory, UnsafeProfilePathError } from './account-profile.js';

describe('account profile deletion', () => {
  test('removes only a child of the configured profile root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wg-profile-root-'));
    const target = join(root, 'account-1');
    await mkdir(target);
    await writeFile(join(target, 'state.json'), '{}');
    assert.equal(await removeAccountProfileDirectory(target, root), true);
    assert.equal(await removeAccountProfileDirectory(target, root), false);
  });

  test('rejects the root itself and paths outside it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wg-profile-root-'));
    await assert.rejects(() => removeAccountProfileDirectory(root, root), UnsafeProfilePathError);
    await assert.rejects(() => removeAccountProfileDirectory(tmpdir(), root), UnsafeProfilePathError);
  });
});
