import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  discardStagedAccountProfiles,
  discardStagedProfileDirectory,
  restoreStagedAccountProfile,
  restoreStagedProfileDirectory,
  stageAccountProfileDirectory,
  UnsafeProfilePathError,
} from './account-profile.js';

describe('account profile deletion', () => {
  test('rejects the root itself and paths outside it', async () => {
    const root: string = await mkdtemp(join(tmpdir(), 'wg-profile-root-'));
    await assert.rejects(() => stageAccountProfileDirectory(root, root), UnsafeProfilePathError);
    await assert.rejects(() => stageAccountProfileDirectory(tmpdir(), root), UnsafeProfilePathError);
  });

  test('stages a profile atomically and can restore or discard the tombstone', async () => {
    const root: string = await mkdtemp(join(tmpdir(), 'wg-profile-stage-'));
    const target: string = join(root, 'account-2');
    await mkdir(target);
    await writeFile(join(target, 'state.json'), '{}');
    const staged: Awaited<ReturnType<typeof stageAccountProfileDirectory>> =
      await stageAccountProfileDirectory(target, root);
    assert.ok(staged);
    await assert.rejects(access(target));
    assert.equal(await restoreStagedAccountProfile(target, root), true);
    await access(target);

    const restaged: Awaited<ReturnType<typeof stageAccountProfileDirectory>> =
      await stageAccountProfileDirectory(target, root);
    assert.ok(restaged);
    assert.equal(await discardStagedAccountProfiles(target, root), 1);
    await assert.rejects(access(restaged.stagedDir));

    const finalStage: Awaited<ReturnType<typeof stageAccountProfileDirectory>> =
      await stageAccountProfileDirectory(target, root);
    assert.equal(finalStage, undefined);
  });

  test('an in-process rollback can restore its exact staged directory', async () => {
    const root: string = await mkdtemp(join(tmpdir(), 'wg-profile-rollback-'));
    const target: string = join(root, 'account-3');
    await mkdir(target);
    const staged: Awaited<ReturnType<typeof stageAccountProfileDirectory>> =
      await stageAccountProfileDirectory(target, root);
    assert.ok(staged);
    await restoreStagedProfileDirectory(staged);
    await access(target);

    const stagedAgain: Awaited<ReturnType<typeof stageAccountProfileDirectory>> =
      await stageAccountProfileDirectory(target, root);
    assert.ok(stagedAgain);
    await discardStagedProfileDirectory(stagedAgain);
    await assert.rejects(access(stagedAgain.stagedDir));
  });
});
