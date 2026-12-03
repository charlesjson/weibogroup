import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync, spawn } from 'node:child_process';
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

export async function bootMatcher(t: TestContext, db: ChatDatabase, bin: string) {
  const d = mkdtempSync(join(tmpdir(), 'matcher-log-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const child = spawn(bin, [], {
    env: {
      ...process.env,
      WEIBO_CHAT_DB_URL: poolOf(db).options.connectionString,
      WEIBO_CHAT_CONFIG: '',
      WEIBOGROUP_LAZYCAT_MATCHER: '',
      LOG_DIR: d,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let started = false;
  const closed = new Promise((r) => child.once('close', r));
  child.stdout.on('data', (buf) => {
    if (String(buf).includes('matcher starting')) started = true;
  });
  child.stderr.resume();
  try {
    const deadline = Date.now() + 12000;
    while (!started && child.exitCode == null && Date.now() < deadline) await delay(30);
    assert.ok(started, 'production matcher completed migrations');
    // A claim commits before its match. Wait for the actual tick before
    // shutting down; otherwise a normal five-minute lease remains active.
    while (
      (await poolOf(db).query("select 1 from alert_events where status in ('pending','processing') limit 1"))
        .rowCount
    ) {
      assert.ok(child.exitCode == null && Date.now() < deadline, 'matcher did not finish processing');
      await delay(30);
    }
  } finally {
    child.kill('SIGTERM');
    assert.equal(await closed, 0);
  }
}
