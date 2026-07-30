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

  test('keeps later registration closed by default and accepts an environment override', () => {
    const previous = process.env.REGISTRATION_ENABLED;
    try {
      delete process.env.REGISTRATION_ENABLED;
      assert.equal(loadConfig(writeConfig({})).registrationEnabled, false);
      assert.equal(loadConfig(writeConfig({ registrationEnabled: true })).registrationEnabled, true);
      process.env.REGISTRATION_ENABLED = 'false';
      assert.equal(loadConfig(writeConfig({ registrationEnabled: true })).registrationEnabled, false);
      process.env.REGISTRATION_ENABLED = 'invalid';
      assert.throws(() => loadConfig(writeConfig({})), /REGISTRATION_ENABLED/);
    } finally {
      if (previous == null) delete process.env.REGISTRATION_ENABLED;
      else process.env.REGISTRATION_ENABLED = previous;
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

  test('loads typed semantic-search settings and environment overrides', () => {
    const previousEnabled = process.env.SEMANTIC_SEARCH_ENABLED;
    const previousBaseUrl = process.env.EMBEDDING_BASE_URL;
    const previousModel = process.env.EMBEDDING_MODEL;
    try {
      process.env.SEMANTIC_SEARCH_ENABLED = 'true';
      process.env.EMBEDDING_BASE_URL = 'http://embeddings.internal/v1';
      process.env.EMBEDDING_MODEL = 'embedding-model';
      const config = loadConfig(writeConfig({
        semanticSearch: { batchSize: 16, candidateLimit: 300 },
      }));
      assert.equal(config.semanticSearch.enabled, true);
      assert.equal(config.semanticSearch.baseUrl, 'http://embeddings.internal/v1');
      assert.equal(config.semanticSearch.model, 'embedding-model');
      assert.equal(config.semanticSearch.dimensions, 1536);
      assert.equal(config.semanticSearch.batchSize, 16);
      assert.equal(config.semanticSearch.candidateLimit, 300);
    } finally {
      if (previousEnabled == null) delete process.env.SEMANTIC_SEARCH_ENABLED;
      else process.env.SEMANTIC_SEARCH_ENABLED = previousEnabled;
      if (previousBaseUrl == null) delete process.env.EMBEDDING_BASE_URL;
      else process.env.EMBEDDING_BASE_URL = previousBaseUrl;
      if (previousModel == null) delete process.env.EMBEDDING_MODEL;
      else process.env.EMBEDDING_MODEL = previousModel;
    }
  });

  test('rejects invalid semantic-search limits and URLs', () => {
    assert.throws(
      () => loadConfig(writeConfig({ semanticSearch: { baseUrl: 'file:///tmp/model' } })),
      /semanticSearch\.baseUrl/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ semanticSearch: { batchSize: 100, reconcileLimit: 50 } })),
      /reconcileLimit/,
    );
    assert.throws(
      () => loadConfig(writeConfig({ semanticSearch: { lexicalWeight: 0, semanticWeight: 0 } })),
      /lexicalWeight and semanticWeight/,
    );
  });

  test('rejects query_messages page sizes above the upstream limit', () => {
    assert.equal(loadConfig(writeConfig({ queryCount: 50 })).queryCount, 50);
    assert.throws(() => loadConfig(writeConfig({ queryCount: 51 })), /queryCount must be an integer from 1 to 50/);
  });

  test('uses a low-frequency configurable contact sync interval', () => {
    assert.equal(loadConfig(writeConfig({})).contactSyncIntervalMs, 15 * 60 * 1000);
    assert.equal(loadConfig(writeConfig({ contactSyncIntervalMs: 5 * 60 * 1000 })).contactSyncIntervalMs, 5 * 60 * 1000);
    assert.throws(
      () => loadConfig(writeConfig({ contactSyncIntervalMs: 15_000 })),
      /contactSyncIntervalMs/,
    );
  });
});
