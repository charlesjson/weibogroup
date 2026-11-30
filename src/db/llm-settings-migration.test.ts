import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createTestDatabase } from './testing.js';

type QueryPool = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

function rawPool(db: unknown): QueryPool {
  return (db as { pool: QueryPool }).pool;
}

test('LLM profile upgrade repairs rows missing a catalog provider without overwriting operator values', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    const pool: QueryPool = rawPool(db);
    await pool.query(
      `INSERT INTO llm_settings (id, enabled, provider, profiles_json, updated_at)
       VALUES (1, 1, 'custom', $1::jsonb, 123)`,
      [
        JSON.stringify({
          custom: {
            baseUrl: 'https://operator.example/v1',
            model: 'operator-model',
            protocol: 'chat-completions',
            apiKey: 'operator-secret',
            futureFlag: 'preserve-me',
          },
        }),
      ],
    );

    await assert.rejects(db.llmSettings.get(), /llm profile openai is missing from persisted settings/u);

    const migrationPath: string = path.resolve('drizzle-pg/0056_llm_profile_defaults.sql');
    await pool.query(await fs.readFile(migrationPath, 'utf8'));

    const repaired: Awaited<ReturnType<typeof db.llmSettings.get>> = await db.llmSettings.get();
    assert.ok(repaired);
    assert.deepEqual(repaired.profiles.opencodego, {
      baseUrl: 'https://opencode.ai/zen/go/v1',
      model: 'deepseek-v4-flash',
      protocol: 'chat-completions',
    });
    assert.deepEqual(repaired.profiles.custom, {
      baseUrl: 'https://operator.example/v1',
      model: 'operator-model',
      protocol: 'chat-completions',
      apiKey: 'operator-secret',
    });
    const raw: Awaited<ReturnType<typeof pool.query>> = await pool.query(
      'SELECT profiles_json FROM llm_settings WHERE id = 1',
    );
    const rawProfiles = raw.rows[0]?.profiles_json as { custom?: { futureFlag?: string } } | undefined;
    assert.equal(rawProfiles?.custom?.futureFlag, 'preserve-me');
  } finally {
    await db.close();
  }
});

test('DeepSeek V4-Pro default profile migration upgrades legacy Chat Completions to Responses', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    const pool: QueryPool = rawPool(db);
    await pool.query(
      `INSERT INTO llm_saved_profiles
       (id, name, provider, protocol, base_url, model, api_key, created_at, updated_at)
       VALUES ('saved-pro', 'Legacy Pro', 'deepseek', 'chat-completions', 'https://api.deepseek.com', 'deepseek-v4-pro', 'saved-secret', 1, 1)`,
    );
    await pool.query(
      `INSERT INTO llm_settings (id, enabled, provider, profiles_json, active_profile_id, updated_at)
       VALUES (1, 1, 'deepseek', $1::jsonb, 'saved-pro', 123)`,
      [
        JSON.stringify({
          deepseek: {
            baseUrl: 'https://api.deepseek.com',
            model: 'DeepSeek-V4-Pro',
            protocol: 'chat-completions',
            apiKey: 'deepseek-secret',
          },
          custom: {
            baseUrl: 'https://operator.example/v1',
            model: 'operator-model',
            protocol: 'chat-completions',
          },
        }),
      ],
    );

    const migrationPath: string = path.resolve('drizzle-pg/0058_deepseek_pro_responses.sql');
    await pool.query(await fs.readFile(migrationPath, 'utf8'));

    const raw: Awaited<ReturnType<typeof pool.query>> = await pool.query(
      'SELECT profiles_json FROM llm_settings WHERE id = 1',
    );
    const profiles = raw.rows[0]?.profiles_json as
      | {
          deepseek?: { model?: string; protocol?: string; apiKey?: string };
          custom?: { model?: string; protocol?: string };
        }
      | undefined;
    assert.deepEqual(profiles?.deepseek, {
      baseUrl: 'https://api.deepseek.com',
      model: 'DeepSeek-V4-Pro',
      protocol: 'responses',
      apiKey: 'deepseek-secret',
    });
    assert.deepEqual(profiles?.custom, {
      baseUrl: 'https://operator.example/v1',
      model: 'operator-model',
      protocol: 'chat-completions',
    });
    const saved: Awaited<ReturnType<typeof pool.query>> = await pool.query(
      "SELECT protocol FROM llm_saved_profiles WHERE id = 'saved-pro'",
    );
    assert.equal(saved.rows[0]?.protocol, 'chat-completions');
  } finally {
    await db.close();
  }
});
