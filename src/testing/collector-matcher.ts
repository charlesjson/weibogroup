import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Pool } from 'pg';
import type { ChatDatabase } from '../db/index.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../db/ownership.js';
import { createTestNotificationChannel } from '../db/testing.js';
import type { IngestSource } from '../notify/ingest-sources.js';
export const poolOf = (db: ChatDatabase) =>
  (db as unknown as { pool: Pool & { options: { connectionString: string } } }).pool;
export function matcherPass(t: TestContext, db: ChatDatabase) {
  const dir = mkdtempSync(join(tmpdir(), 'collector-matcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'matcher.test');
  execFileSync('go', ['test', '-c', '-o', bin, './matcher']);
  return () =>
    execFileSync(bin, ['-test.run=^TestCollectorMatcherPass$'], {
      env: { ...process.env, COLLECTOR_FIXTURE_SCHEMA_URL: poolOf(db).options.connectionString },
    });
}

export async function monitorRule(
  db: ChatDatabase,
  keyword: string | string[] = 'origin_keyword',
  sourceSenderUids = ['42'],
  ingestSources?: IngestSource[],
) {
  const channelConfigId = await createTestNotificationChannel(db, 'telegram', 'matcher-fixture');
  const { id: targetId } = await db.targets.upsertTarget({
    ownerUserId: owner,
    platform: 'telegram',
    channelConfigId,
    chatId: 'fixture-chat',
  });
  return db.rules.createRule({
    ownerUserId: owner,
    platform: 'telegram',
    channelConfigId,
    targetId,
    keywords: Array.isArray(keyword) ? keyword : [keyword],
    sourceSenderUids,
    ingestSources,
  });
}
