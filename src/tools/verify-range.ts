/**
 * Walk the Weibo API page by page for a given date range and compare every
 * message ID with the database.  Missing IDs are written to a file.
 *
 * Usage:
 *   tsx src/tools/verify-range.ts --from 2026-06-06 --to 2026-06-11 --group 茧房建筑师协会
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { join } from 'node:path';
import { Pool } from 'pg';
import { loadConfig } from '../config.js';
import { isRecord } from '../utils/helpers.js';

// ── CLI ────────────────────────────────────────────────────────────────────────

function getArg(name: string): string | undefined {
  const eqArg = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eqArg) return eqArg.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function fmt(epoch: number): string {
  return new Date(epoch * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

// ── Weibo API ──────────────────────────────────────────────────────────────────

const PAGE_SIZE = 50;

interface ApiMessage {
  id: string | number;
  time: number;
  content?: string;
  from_uid?: number | string;
  from_user?: { screen_name?: string };
}

interface AccountRow {
  account_id: string;
}

interface GroupRow {
  group_id: string;
  name: string;
}

interface RangeCountRow {
  cnt: number | string;
  first: number | string | null;
  last: number | string | null;
}

interface MessageIdRow {
  message_id: string | number;
}

interface CheckpointData {
  checkpoint?: string;
  missing: ApiMessage[];
}

function parseApiMessage(value: unknown): ApiMessage | undefined {
  if (!isRecord(value)) return undefined;
  const id = value.id;
  const time = value.time;
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof time !== 'number') return undefined;

  const fromUser = isRecord(value.from_user)
    ? { screen_name: typeof value.from_user.screen_name === 'string' ? value.from_user.screen_name : undefined }
    : undefined;
  return {
    id,
    time,
    content: typeof value.content === 'string' ? value.content : undefined,
    from_uid: typeof value.from_uid === 'string' || typeof value.from_uid === 'number' ? value.from_uid : undefined,
    from_user: fromUser,
  };
}

function parseCheckpointFile(raw: string): CheckpointData {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return { missing: [] };

  const rawMissing: unknown[] = Array.isArray(parsed.missing) ? parsed.missing : [];
  return {
    checkpoint: typeof parsed.checkpoint === 'string' ? parsed.checkpoint : undefined,
    missing: rawMissing
      .map(parseApiMessage)
      .filter((message): message is ApiMessage => message !== undefined),
  };
}

async function fetchPage(page: Page, groupId: string, maxMid: string, count: number): Promise<ApiMessage[]> {
  return page.evaluate(async ({ gid, mid, cnt }) => {
    const url = `https://api.weibo.com/webim/groupchat/query_messages.json`
      + `?convert_emoji=1&query_sender=1&count=${cnt}&id=${gid}&max_mid=${mid}`
      + `&source=209678993&t=${Date.now()}`;
    const resp = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
    const json = await resp.json() as { messages?: ApiMessage[] };
    return json.messages || [];
  }, { gid: groupId, mid: maxMid, cnt: count });
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const fromDate: string | undefined = getArg('from');
  const toDate: string | undefined = getArg('to');
  const cliGroup: string | undefined = getArg('group');

  if (!fromDate || !toDate) {
    console.error('Usage: tsx src/tools/verify-range.ts --from YYYY-MM-DD --to YYYY-MM-DD [--group <name>]');
    process.exit(1);
  }

  const fromTs: number = Math.floor(new Date(fromDate + 'T00:00:00Z').getTime() / 1000);
  const toTs: number = Math.floor(new Date(toDate + 'T23:59:59Z').getTime() / 1000);

  if (!Number.isFinite(fromTs) || !Number.isFinite(toTs) || fromTs > toTs) {
    console.error('Invalid date range. Use YYYY-MM-DD format.');
    process.exit(1);
  }

  // ── Connect ─────────────────────────────────────────────────────────────────
  const config: ReturnType<typeof loadConfig> = loadConfig();
  let databaseUrl: string = process.env.WEIBO_CHAT_DB_URL || process.env.DATABASE_URL || config.databaseUrl;
  try {
    const u: URL = new URL(databaseUrl);
    if (u.hostname === 'postgres') { u.hostname = '127.0.0.1'; databaseUrl = u.toString(); }
  } catch { /* ignore */ }

  const pool: Pool = new Pool({ connectionString: databaseUrl });
  pool.on('error', (err) => {
    console.warn('pg-pool idle-client error:', err instanceof Error ? err.message : String(err));
  });

  // ── Resolve account ─────────────────────────────────────────────────────────
  const accRows = await pool.query<AccountRow>('SELECT account_id FROM accounts ORDER BY updated_at DESC LIMIT 1');
  if (accRows.rows.length === 0) { console.error('No accounts in database.'); process.exit(1); }
  const accountId: string = String(accRows.rows[0].account_id);

  // ── Resolve group ───────────────────────────────────────────────────────────
  const grpRows = await pool.query<GroupRow>(
    'SELECT group_id, name FROM groups WHERE account_id = $1 AND tracked = 1 ORDER BY name',
    [accountId],
  );
  let groupId: string; let groupName: string;
  if (cliGroup) {
    const match: GroupRow | undefined = grpRows.rows.find((r) =>
      r.group_id === cliGroup || r.name === cliGroup || r.name.includes(cliGroup));
    if (!match) { console.error(`Group "${cliGroup}" not found.`); process.exit(1); }
    groupId = match.group_id; groupName = match.name;
  } else {
    groupId = grpRows.rows[0]?.group_id ?? ''; groupName = grpRows.rows[0]?.name ?? '';
  }
  if (!groupId) { console.error('No tracked groups.'); process.exit(1); }

  console.log(`Account : ${accountId}`);
  console.log(`Group   : ${groupName} (${groupId})`);
  console.log(`Range   : ${fromDate} → ${toDate}  (${fmt(fromTs)} → ${fmt(toTs)})\n`);

  // ── 1. DB baseline ──────────────────────────────────────────────────────────
  const dbResult = await pool.query<RangeCountRow>(
    `SELECT count(*)::int AS cnt, min(message_time) AS first, max(message_time) AS last
     FROM messages
     WHERE account_id = $1 AND group_id = $2 AND is_deleted = 0
       AND message_time >= $3 AND message_time <= $4`,
    [accountId, groupId, fromTs, toTs],
  );
  const dbCount: number = Number(dbResult.rows[0]?.cnt ?? 0);
  const dbFirst: number | null = dbResult.rows[0]?.first != null ? Number(dbResult.rows[0].first) : null;
  const dbLast: number | null = dbResult.rows[0]?.last != null ? Number(dbResult.rows[0].last) : null;
  console.log(`DB in range : ${dbCount} messages  (${dbFirst ? fmt(dbFirst) : '?'} → ${dbLast ? fmt(dbLast) : '?'})`);

  // Build Set of known IDs for O(1) lookup
  const idRows = await pool.query<MessageIdRow>(
    `SELECT message_id FROM messages
     WHERE account_id = $1 AND group_id = $2 AND is_deleted = 0
       AND message_time >= $3 AND message_time <= $4`,
    [accountId, groupId, fromTs, toTs],
  );
  const knownIds = new Set<string>();
  for (const r of idRows.rows) knownIds.add(String(r.message_id));
  console.log(`Known IDs in set: ${knownIds.size}\n`);

  // ── 2. Resumability ─────────────────────────────────────────────────────────
  // Load missing IDs from a previous partial run so we don't lose them.
  const missingFile: string = `missing_${groupId}_${fromDate}_${toDate}.json`;
  let saved: ApiMessage[] = [];
  try {
    const raw = readFileSync(missingFile, 'utf8');
    saved = parseCheckpointFile(raw).missing;
    if (saved.length > 0) console.log(`Resuming — already found ${saved.length} missing message(s).`);
  } catch { /* no previous run */ }

  // Record of message IDs we've already seen via API (prevents double-counting
  // across overlapping pages — the API sometimes returns the same message twice).
  const seenApiIds = new Set<string>();

  // If we have a previous checkpoint cursor, resume from there.
  let resumeCursor = '';
  try {
    resumeCursor = parseCheckpointFile(readFileSync(missingFile, 'utf8')).checkpoint ?? '';
  } catch { /* no checkpoint */ }

  // Restore seenApiIds from the checkpoint so we don't double-count on resume.
  // The checkpoint cursor is already past the messages saved in the previous run.
  // Only saved (missing) messages need their IDs tracked to prevent double-push.
  const savedIds = new Set<string>();
  for (const m of saved) savedIds.add(String(m.id));

  // ── 3. Launch browser ──────────────────────────────────────────────────────
  const noHeadless: boolean = process.argv.includes('--headed');
  let context: BrowserContext | undefined;
  let page: Page | undefined;

  try {
    context = await chromium.launchPersistentContext(
      join(process.cwd(), config.profileDir),
      { headless: !noHeadless, channel: 'chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] },
    );
    page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(0);
    await page.goto('https://api.weibo.com/chat#/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    const body: string = await page.locator('body').innerText().catch(() => '');
    if (!/聊天|消息/.test(body)) {
      console.log('Not logged in. Run: npm run collector:headed -- --once');
      process.exit(1);
    }

    // ── 4. Walk the API ────────────────────────────────────────────────────
    // Start from the latest DB message so we skip everything newer than what we
    // already have.  Then walk backwards until we pass the range start.
    const startCursorRow = await pool.query<MessageIdRow>(
       `SELECT message_id FROM messages
        WHERE account_id = $1 AND group_id = $2 AND is_deleted = 0
         AND message_time >= $3 AND message_time <= $4
       ORDER BY message_time DESC, message_id DESC LIMIT 1`,
      [accountId, groupId, fromTs, toTs],
    );
    const startMid: string = resumeCursor || String(startCursorRow.rows[0]?.message_id ?? '0');

    console.log(`Cursor  : ${startMid}`);
    console.log(`Walking API pages (${PAGE_SIZE} msgs/req) ...\n`);

    const startTime: number = Date.now();
    let cursor: string = startMid;
    let pageNo: number = 0;
    let apiInRange: number = 0;

    while (true) {
      const batch: ApiMessage[] = await fetchPage(page, groupId, cursor, PAGE_SIZE);
      if (!batch.length) {
        console.log(`Empty page at cursor ${cursor} — history limit reached.`);
        break;
      }
      pageNo++;
      const oldestTime: number = Math.min(...batch.map((message) => message.time));

      for (const msg of batch) {
        if (seenApiIds.has(String(msg.id))) continue;
        seenApiIds.add(String(msg.id));
        if (msg.time < fromTs || msg.time > toTs) continue;
        apiInRange++;
        if (!knownIds.has(String(msg.id)) && !savedIds.has(String(msg.id))) {
          savedIds.add(String(msg.id));
          saved.push(msg);
        }
      }

      if (pageNo % 50 === 1 || saved.length > 0) {
        const elapsed: number = Math.round((Date.now() - startTime) / 1000);
        const pct: string = oldestTime > fromTs
          ? ((1 - (oldestTime - fromTs) / (toTs - fromTs)) * 100).toFixed(0)
          : '100';
        console.log(
          `  page ${pageNo} · api=${apiInRange} · missing=${saved.length} · ` +
          `${fmt(oldestTime)} · ${pct}% · ${elapsed}s`,
        );
      }

      // Save checkpoint every 50 pages (crash-safe)
      if (pageNo % 50 === 0) {
        writeFileSync(
          missingFile,
          JSON.stringify({
            accountId, groupId, fromDate, toDate,
            checkpoint: String(batch[batch.length - 1].id),
            missing: saved,
          }, null, 2),
        );
      }

      if (oldestTime < fromTs) break;
      cursor = String(batch[batch.length - 1].id);
      if (pageNo % 10 === 0) await new Promise((r) => setTimeout(r, 200));
    }

    const elapsed: number = Math.round((Date.now() - startTime) / 1000);
    console.log(`\nDone — ${pageNo} pages, ${elapsed}s`);

  } finally {
    await context?.close().catch(() => undefined);
  }

  // ── 5. Write results ────────────────────────────────────────────────────────
  writeFileSync(
    missingFile,
    JSON.stringify({
      accountId, groupId, groupName, fromDate, toDate,
      dbCount, apiInRangeCount: seenApiIds.size,
      missingCount: saved.length,
      missing: saved,
    }, null, 2),
  );

  console.log('');
  if (saved.length === 0) {
    console.log('✅ All API messages in this range are present in the database.');
  } else {
    console.log(`❌ ${saved.length} message(s) missing from DB. Saved to ${missingFile}`);
    for (const m of saved.slice(0, 20)) {
      console.log(`  ${m.id}  ${fmt(m.time)}  ${(m.content || '').slice(0, 80)}`);
    }
    if (saved.length > 20) console.log(`  ... and ${saved.length - 20} more`);
  }

  await pool.end();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
