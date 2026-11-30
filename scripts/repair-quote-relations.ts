/** Conservative offline quote repair. Raw message text is never modified. */
import pg from 'pg';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { normalizeApiQuote, quoteSourcePrecedes } from '../src/weibo/quote-tree.js';
import { parseQuoteContent, isMediaQuotePlaceholder } from '../src/weibo/quote-parser.js';
import type { ApiQuote } from '../src/types.js';
import type { QueryResult } from 'pg';

export interface Row {
  account_id: string;
  group_id: string;
  message_id: string;
  message_time: number | null;
  sender_name: string | null;
  sender_uid: string | null;
  content: string | null;
  quote: unknown;
}
interface Change {
  accountId: string;
  groupId: string;
  messageId: string;
  before: unknown;
  after: ApiQuote;
  reasons: string[];
}

export function repairGroup(rows: Row[]): { changes: Change[]; unresolved: number } {
  const byText = new Map<string, Row[]>();
  const trees = new Map<string, ApiQuote>();
  for (const row of rows) {
    const tree: ApiQuote | null =
      normalizeApiQuote(row.quote) ?? (row.content ? parseQuoteContent(row.content) : null);
    if (tree) trees.set(row.message_id, tree);
    for (const text of new Set([row.content, tree?.text].filter((s): s is string => Boolean(s)))) {
      const sources: Row[] = byText.get(text) ?? [];
      sources.push(row);
      byText.set(text, sources);
    }
  }
  const changes: Change[] = [];
  let unresolved: number = 0;
  for (const row of rows) {
    const original: ApiQuote | undefined = trees.get(row.message_id);
    if (!original) continue;
    const tree: ApiQuote = structuredClone(original);
    const reasons: string[] = [];
    if (!normalizeApiQuote(row.quote)) reasons.push('parse-missing-or-invalid-tree');
    function visit(node: ApiQuote, boundary: Row): void {
      const text: string | undefined = node.quotedContent;
      let source: Row | undefined;
      if (text && !isMediaQuotePlaceholder(text)) {
        // Exact matches only. Ellipsis prefixes and duplicate text are not
        // enough evidence to rewrite an author or an existing relation.
        const candidates: Row[] = (byText.get(text) ?? []).filter(
          (candidate) =>
            candidate.account_id === row.account_id &&
            candidate.group_id === row.group_id &&
            quoteSourcePrecedes(
              {
                messageId: candidate.message_id,
                messageTime: candidate.message_time,
                senderName: candidate.sender_name,
                content: candidate.content,
                visibleText: null,
                quote: null,
              },
              { messageId: boundary.message_id, messageTime: boundary.message_time },
            ),
        );
        if (candidates.length === 1) source = candidates[0];
        if (!source) unresolved++;
        if (source) {
          const sourceQuote: ApiQuote | undefined = trees.get(source.message_id);
          const inheritedWrongAuthor: boolean | '' | null =
            node.sender &&
            node.sender !== source.sender_name &&
            node.sender === sourceQuote?.sender &&
            text === source.content;
          // Different nonempty nicknames may be historical renames. Only fix
          // the observed nested-reply bug, or fill genuinely missing authors.
          const trustedAuthor: boolean | '' | null =
            !node.sender || node.sender === source.sender_name || inheritedWrongAuthor;
          if (trustedAuthor && node.messageId !== source.message_id) {
            node.messageId = source.message_id;
            reasons.push('unique-exact-source');
          }
          if (trustedAuthor && source.sender_name && node.sender !== source.sender_name) {
            node.sender = source.sender_name;
            reasons.push(inheritedWrongAuthor ? 'nested-sender-used-as-author' : 'missing-author');
          }
          if (
            trustedAuthor &&
            source.sender_uid &&
            (!node.sender || inheritedWrongAuthor) &&
            node.senderUid !== source.sender_uid
          ) {
            node.senderUid = source.sender_uid;
            reasons.push('source-author-uid');
          }
        }
      }
      if (node.nested) visit(node.nested, source ?? boundary);
    }
    visit(tree, row);
    if (reasons.length)
      changes.push({
        accountId: row.account_id,
        groupId: row.group_id,
        messageId: row.message_id,
        before: row.quote,
        after: tree,
        reasons: [...new Set(reasons)],
      });
  }
  return { changes, unresolved };
}

async function main(): Promise<void> {
  const argv: string[] = process.argv.slice(2);
  if (argv.includes('--help')) {
    console.log(
      'Usage: tsx scripts/repair-quote-relations.ts [--apply] [--account-id ID] [--group-id ID] [--report PATH]\n' +
        '       tsx scripts/repair-quote-relations.ts --rollback REPORT\n' +
        'Default: audit only. WEIBO_CHAT_DB_URL overrides localhost:5432/weibogroup. Reports contain private quote text.',
    );
    return;
  }
  let apply: boolean = false,
    account: string | undefined,
    group: string | undefined,
    report: string | undefined,
    rollback: string | undefined;
  for (let i: number = 0; i < argv.length; i++) {
    const arg: string = argv[i];
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (!['--account-id', '--group-id', '--report', '--rollback'].includes(arg!))
      throw new Error(`Unknown argument: ${arg}`);
    const value: string = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--account-id') account = value;
    if (arg === '--group-id') group = value;
    if (arg === '--report') report = value;
    if (arg === '--rollback') rollback = value;
  }
  if (rollback && (apply || account || group || report))
    throw new Error('--rollback cannot be combined with other flags');
  const client: pg.Client = new pg.Client({
    connectionString:
      process.env.WEIBO_CHAT_DB_URL ?? 'postgres://postgres:postgres@localhost:5432/weibogroup',
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  let fd: number | undefined;
  try {
    if (rollback) {
      const entries: (
        | { type: 'header'; mode: string }
        | (Change & { type: 'change'; accountId: string; groupId: string })
      )[] = readFileSync(rollback, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      if (entries[0]?.type !== 'header' || entries[0]?.mode !== 'apply')
        throw new Error('Rollback requires an apply report');
      await client.query('BEGIN');
      let restored: number = 0;
      for (const entry of entries.filter((e) => e.type === 'change')) {
        const result: QueryResult = await client.query(
          `UPDATE messages SET quote = $4::jsonb
          WHERE account_id=$1 AND group_id=$2 AND message_id=$3 AND quote = $5::jsonb`,
          [
            entry.accountId,
            entry.groupId,
            entry.messageId,
            entry.before === null ? null : JSON.stringify(entry.before),
            JSON.stringify(entry.after),
          ],
        );
        restored += result.rowCount ?? 0;
      }
      await client.query('COMMIT');
      console.log(
        JSON.stringify({ restored, note: 'Only rows still matching the repaired quote were restored.' }),
      );
      return;
    }
    const output: string = resolve(report ?? `backups/quote-relations-${Date.now()}.jsonl`);
    mkdirSync(dirname(output), { recursive: true });
    fd = openSync(output, 'wx', 0o600);
    const log = (value: unknown): void => {
      writeSync(fd!, JSON.stringify(value) + '\n');
      fsyncSync(fd!);
    };
    log({
      type: 'header',
      mode: apply ? 'apply' : 'audit',
      createdAt: new Date().toISOString(),
      account,
      group,
    });
    const groups: QueryResult = await client.query(
      `SELECT DISTINCT account_id, group_id FROM messages
      WHERE ($1::text IS NULL OR account_id=$1) AND ($2::text IS NULL OR group_id=$2)
        AND is_deleted=0 AND (quote IS NOT NULL OR content LIKE '「%') ORDER BY account_id, group_id`,
      [account ?? null, group ?? null],
    );
    let scanned: number = 0,
      proposed: number = 0,
      updated: number = 0,
      unresolved: number = 0;
    for (const scope of groups.rows) {
      // Stable source evidence and row locks for apply. One group per
      // transaction bounds lock lifetime; concurrent changes are never lost.
      await client.query(
        apply ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      );
      const result = await client.query<Row>(
        `SELECT account_id,group_id,message_id,message_time,sender_name,sender_uid,content,quote
        FROM messages WHERE account_id=$1 AND group_id=$2 AND is_deleted=0 ORDER BY message_id ${apply ? 'FOR UPDATE' : ''}`,
        [scope.account_id, scope.group_id],
      );
      const repaired: ReturnType<typeof repairGroup> = repairGroup(result.rows);
      scanned += result.rows.length;
      unresolved += repaired.unresolved;
      for (const change of repaired.changes) {
        log({ type: 'change', ...change }); // durable backup precedes every write
        proposed++;
        if (apply) {
          const result: QueryResult = await client.query(
            `UPDATE messages SET quote=$4::jsonb WHERE account_id=$1 AND group_id=$2
            AND message_id=$3 AND quote IS NOT DISTINCT FROM $5::jsonb`,
            [
              change.accountId,
              change.groupId,
              change.messageId,
              JSON.stringify(change.after),
              change.before === null ? null : JSON.stringify(change.before),
            ],
          );
          if (result.rowCount !== 1) throw new Error(`Concurrent modification: ${change.messageId}`);
          updated++;
        }
      }
      await client.query('COMMIT');
      console.log(
        JSON.stringify({
          group: scope.group_id,
          scanned: result.rows.length,
          proposed: repaired.changes.length,
          unresolved: repaired.unresolved,
        }),
      );
    }
    log({ type: 'summary', scanned, proposed, updated, unresolved });
    console.log(JSON.stringify({ report: output, scanned, proposed, updated, unresolved }));
  } catch (error: unknown) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
    await client.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
