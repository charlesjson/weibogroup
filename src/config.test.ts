import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { loadConfig } from './config.js';

function writeConfig(body: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'weibogroup-config-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(body));
  return path;
}

describe('loadConfig', () => {
  test('uses ADMIN_TOKEN before file adminToken', () => {
    const previous = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'from-env';
    try {
      const config = loadConfig(writeConfig({ adminToken: 'from-file' }));
      assert.equal(config.adminToken, 'from-env');
    } finally {
      if (previous == null) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = previous;
    }
  });

  test('rejects legacy static account configuration', () => {
    assert.throws(
      () => loadConfig(writeConfig({ accounts: [{ id: 'default', profileDir: '.p', targetGroups: [] }] })),
      /Static accounts\/targetGroups config is no longer supported/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ targetGroups: [{ id: 'g1', name: 'Group 1' }] })),
      /Static accounts\/targetGroups config is no longer supported/,
    );
  });

  test('parses API_TOKEN_REQUIRED explicitly instead of using truthiness', () => {
    const previous = process.env.API_TOKEN_REQUIRED;
    try {
      process.env.API_TOKEN_REQUIRED = 'false';
      assert.equal(loadConfig(writeConfig({ apiTokenRequired: true })).apiTokenRequired, false);
      process.env.API_TOKEN_REQUIRED = '1';
      assert.equal(loadConfig(writeConfig({ apiTokenRequired: false })).apiTokenRequired, true);
      process.env.API_TOKEN_REQUIRED = 'not-a-boolean';
      assert.throws(() => loadConfig(writeConfig({})), /API_TOKEN_REQUIRED/);
    } finally {
      if (previous == null) delete process.env.API_TOKEN_REQUIRED;
      else process.env.API_TOKEN_REQUIRED = previous;
    }
  });
});
