import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { describe, test } from 'node:test';
import type { Logger } from '../logger.js';
import {
  isChromeProfileLockedError,
  parseChromeSingletonOwner,
  recoverChromeProfileLock,
} from './browser.js';

const testLog = {
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function makeProfileDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'weibogroup-browser-test-'));
}

describe('chromium profile lock recovery', () => {
  test('parses Chrome SingletonLock symlink owners', () => {
    assert.deepEqual(parseChromeSingletonOwner('/tmp/scoped_dir/host-with-dashes-1234'), {
      host: 'host-with-dashes',
      pid: 1234,
      raw: 'host-with-dashes-1234',
    });
    assert.equal(parseChromeSingletonOwner('bad-target'), undefined);
  });

  test('detects Chrome profile lock launch failures', () => {
    assert.equal(
      isChromeProfileLockedError(
        new Error(
          'The profile appears to be in use by another Google Chrome process. Chrome has locked the profile.',
        ),
      ),
      true,
    );
    assert.equal(isChromeProfileLockedError(new Error('net::ERR_NAME_NOT_RESOLVED')), false);
  });

  test('removes same-host Singleton files when the owner process is gone', async () => {
    const profileDir: string = await makeProfileDir();
    try {
      await symlink(`${hostname()}-999999`, join(profileDir, 'SingletonLock'));
      await writeFile(join(profileDir, 'SingletonCookie'), 'cookie');
      await writeFile(join(profileDir, 'SingletonSocket'), 'socket');

      const result: 'skipped' | 'none' | 'removed-stale-lock' | 'terminated-owner' =
        await recoverChromeProfileLock(profileDir, testLog);

      assert.equal(result, 'removed-stale-lock');
      assert.equal(await exists(join(profileDir, 'SingletonLock')), false);
      assert.equal(await exists(join(profileDir, 'SingletonCookie')), false);
      assert.equal(await exists(join(profileDir, 'SingletonSocket')), false);
    } finally {
      await rm(profileDir, { recursive: true, force: true });
    }
  });

  test('removes a different-host Singleton lock left by a previous container incarnation', async () => {
    const profileDir: string = await makeProfileDir();
    try {
      // Docker assigns a fresh container hostname on recreate, so Chrome reports
      // the stale lock as belonging to "another computer". The recorded PID no
      // longer exists locally, so the lock must be cleaned rather than skipped.
      await symlink('3b672aed841a-999999', join(profileDir, 'SingletonLock'));
      await writeFile(join(profileDir, 'SingletonCookie'), 'cookie');
      await writeFile(join(profileDir, 'SingletonSocket'), 'socket');

      const result: 'skipped' | 'none' | 'removed-stale-lock' | 'terminated-owner' =
        await recoverChromeProfileLock(profileDir, testLog);

      assert.equal(result, 'removed-stale-lock');
      assert.equal(await exists(join(profileDir, 'SingletonLock')), false);
      assert.equal(await exists(join(profileDir, 'SingletonCookie')), false);
      assert.equal(await exists(join(profileDir, 'SingletonSocket')), false);
    } finally {
      await rm(profileDir, { recursive: true, force: true });
    }
  });

  test('keeps a different-host lock when a live local process still holds the profile', async () => {
    const profileDir: string = await makeProfileDir();
    let owner: ChildProcess | undefined;
    try {
      owner = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profileDir}`],
        { argv0: 'google-chrome-stable', stdio: 'ignore' },
      );
      assert.ok(owner.pid);
      await symlink(`someotherhost-${owner.pid}`, join(profileDir, 'SingletonLock'));

      const result: 'skipped' | 'none' | 'removed-stale-lock' | 'terminated-owner' =
        await recoverChromeProfileLock(profileDir, testLog);

      assert.equal(result, 'skipped');
      assert.equal(owner.exitCode, null);
      assert.equal(await exists(join(profileDir, 'SingletonLock')), true);
    } finally {
      owner?.kill('SIGKILL');
      await rm(profileDir, { recursive: true, force: true });
    }
  });

  test('does not terminate a live profile owner unless explicitly allowed', async () => {
    const profileDir: string = await makeProfileDir();
    let owner: ChildProcess | undefined;
    try {
      owner = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profileDir}`],
        { argv0: 'google-chrome-stable', stdio: 'ignore' },
      );
      assert.ok(owner.pid);
      await symlink(`${hostname()}-${owner.pid}`, join(profileDir, 'SingletonLock'));

      const result: 'skipped' | 'none' | 'removed-stale-lock' | 'terminated-owner' =
        await recoverChromeProfileLock(profileDir, testLog);

      assert.equal(result, 'skipped');
      assert.equal(owner.exitCode, null);
      assert.equal(await exists(join(profileDir, 'SingletonLock')), true);
    } finally {
      owner?.kill('SIGKILL');
      await rm(profileDir, { recursive: true, force: true });
    }
  });

  test('terminates an explicitly recoverable same-host profile owner process before removing Singleton files', async () => {
    const profileDir: string = await makeProfileDir();
    let owner: ChildProcess | undefined;
    try {
      owner = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profileDir}`],
        { argv0: 'google-chrome-stable', stdio: 'ignore' },
      );
      assert.ok(owner.pid);
      const ownerExited: Promise<[code: number | null, signal: NodeJS.Signals | null]> = once(
        owner,
        'exit',
      ) as Promise<[number | null, NodeJS.Signals | null]>;
      await symlink(`${hostname()}-${owner.pid}`, join(profileDir, 'SingletonLock'));
      await writeFile(join(profileDir, 'SingletonCookie'), 'cookie');
      await writeFile(join(profileDir, 'SingletonSocket'), 'socket');

      const result: 'skipped' | 'none' | 'removed-stale-lock' | 'terminated-owner' =
        await recoverChromeProfileLock(profileDir, testLog, { terminateLiveOwner: true });

      assert.equal(result, 'terminated-owner');
      await Promise.race([
        ownerExited,
        new Promise<void>((_, reject: (reason?: unknown) => void) =>
          setTimeout(() => reject(new Error('profile owner did not exit')), 5000),
        ),
      ]);
      assert.equal(await exists(join(profileDir, 'SingletonLock')), false);
      assert.equal(await exists(join(profileDir, 'SingletonCookie')), false);
      assert.equal(await exists(join(profileDir, 'SingletonSocket')), false);
    } finally {
      owner?.kill('SIGKILL');
      await rm(profileDir, { recursive: true, force: true });
    }
  });
});
