import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanWorkspace, listCleanupTargets } from './clean-workspace.mjs';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weibogroup-clean-'));
  for (const directory of [
    'dist/assets',
    'public',
    'test-results/run',
    'playwright-report',
    'logs/collector',
    'data',
    'backups',
    'captures',
    'scratchpad',
    'profiles',
    '.weibo-profile',
    'config',
    'node_modules',
  ])
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist/assets/app.js'), 'generated');
  fs.writeFileSync(path.join(root, 'public/index.html'), 'generated');
  fs.writeFileSync(path.join(root, 'test-results/run/result.json'), 'generated');
  fs.writeFileSync(path.join(root, 'playwright-report/index.html'), 'generated');
  fs.writeFileSync(path.join(root, 'logs/collector/active.log'), 'active log');
  for (const directory of [
    'data',
    'backups',
    'captures',
    'scratchpad',
    'profiles',
    '.weibo-profile',
    'config',
    'node_modules',
  ]) {
    fs.writeFileSync(path.join(root, directory, 'keep.txt'), 'keep');
  }
  fs.writeFileSync(path.join(root, 'logs/default.log'), 'root log');
  fs.writeFileSync(path.join(root, 'do-not-clean.log'), 'keep');
  fs.symlinkSync(path.join(root, 'data'), path.join(root, 'public', 'data-link'), 'dir');
  fs.symlinkSync(path.join(root, 'data', 'keep.txt'), path.join(root, 'dist', 'target-link.txt'), 'file');
  return root;
}

test('dry-run reports exact allowlisted files without writing', () => {
  const root = makeFixture();
  try {
    const before = fs.readFileSync(path.join(root, 'dist/assets/app.js'), 'utf8');
    const result = cleanWorkspace({ root });
    assert.deepEqual(result.targets, [
      'dist/assets/app.js',
      'playwright-report/index.html',
      'public/index.html',
      'test-results/run/result.json',
    ]);
    assert.equal(fs.readFileSync(path.join(root, 'dist/assets/app.js'), 'utf8'), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('apply removes only regular allowlisted files and preserves directories/data/symlink targets', () => {
  const root = makeFixture();
  try {
    const result = cleanWorkspace({ root, apply: true });
    assert.equal(result.targets.length, 4);
    for (const relativePath of result.targets)
      assert.equal(fs.existsSync(path.join(root, relativePath)), false, relativePath);
    for (const relativePath of [
      'dist',
      'dist/assets',
      'public',
      'test-results',
      'test-results/run',
      'playwright-report',
      'logs',
      'logs',
      'logs/default.log',
      'logs/collector',
      'logs/collector/active.log',
      'data/keep.txt',
      'backups/keep.txt',
      'captures/keep.txt',
      'scratchpad/keep.txt',
      'profiles/keep.txt',
      '.weibo-profile/keep.txt',
      'config/keep.txt',
      'node_modules/keep.txt',
      'do-not-clean.log',
    ])
      assert.equal(fs.existsSync(path.join(root, relativePath)), true, relativePath);
    assert.equal(fs.readFileSync(path.join(root, 'data/keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.lstatSync(path.join(root, 'public/data-link')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(root, 'dist/target-link.txt')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('symlinked allowlist roots and nested links are skipped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weibogroup-clean-links-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'weibogroup-clean-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'outside.txt'), 'safe');
    fs.symlinkSync(outside, path.join(root, 'dist'), 'dir');
    assert.deepEqual(listCleanupTargets(root), []);
    assert.equal(fs.existsSync(path.join(outside, 'outside.txt')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('apply re-checks replaced ancestors and never unlinks outside the root', () => {
  const root = makeFixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'weibogroup-clean-ancestor-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'app.js'), 'outside');
    cleanWorkspace({
      root,
      apply: true,
      beforeApply: () => {
        fs.rmSync(path.join(root, 'dist/assets'), { recursive: true, force: true });
        fs.symlinkSync(outside, path.join(root, 'dist/assets'), 'dir');
      },
    });
    assert.equal(fs.readFileSync(path.join(outside, 'app.js'), 'utf8'), 'outside');
    assert.equal(fs.existsSync(path.join(root, 'dist/assets/app.js')), true);
    assert.equal(fs.lstatSync(path.join(root, 'dist/assets')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
