import { writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { loadConfig } from '../src/config.js';
import { resolveTargets } from '../src/services/telegram/targets.js';

interface RouteRow {
  id: number;
  bot_id: number;
  label: string;
  target_chats: string;
  keywords: string;
  message_template: string;
  enabled: number;
  filter_accounts: string;
  filter_groups: string;
  filter_sender_uids: string;
  filter_sender_names: string;
}

function splitList(raw: string): string[] {
  return raw.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}

function uniq(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const writeReport = process.argv.find((arg) => arg.startsWith('--report='))?.slice('--report='.length);
  const config = loadConfig();
  const pool = new Pool({ connectionString: config.databaseUrl, max: 1 });
  const report: string[] = [];
  let targetsCreated = 0;
  let rulesCreated = 0;
  let grantsCreated = 0;

  try {
    const globalKeywords = (await pool.query<{ keyword: string }>('select keyword from keyword_alerts where enabled = 1 order by keyword')).rows.map((row) => row.keyword);
    const routes = (await pool.query<RouteRow>('select * from telegram_routes order by id')).rows;
    const groupRows = (await pool.query<{ account_id: string; group_id: string; name: string }>('select account_id, group_id, name from groups')).rows;
    const groupByName = new Map(groupRows.map((row) => [row.name, row.group_id]));

    for (const route of routes) {
      const { targets, resolved } = resolveTargets(splitList(route.target_chats));
      for (const item of resolved) {
        if (!item.chatId) report.push('route #' + route.id + ' skipped target: ' + item.raw + ' — ' + (item.warning || '无法解析'));
      }
      for (const chatId of targets) {
        const groupNames = splitList(route.filter_groups);
        const mappedGroups: string[] = [];
        const missingGroups: string[] = [];
        for (const groupName of groupNames) {
          const mapped = groupByName.get(groupName);
          if (mapped) mappedGroups.push(mapped);
          else missingGroups.push(groupName);
        }
        const needsCheck = missingGroups.length > 0;
        if (needsCheck) report.push('route #' + route.id + ' target ' + chatId + ' unmapped groups: ' + missingGroups.join(', '));
        const keywords = uniq([...globalKeywords, ...splitList(route.keywords)]);
        const ruleName = (needsCheck ? '[需检查] ' : '') + (route.label || '迁移规则 #' + route.id);

        if (dryRun) {
          targetsCreated += 1;
          rulesCreated += 1;
          continue;
        }

        const target = await pool.query<{ id: number }>(
          `
          insert into push_targets (
            platform, channel_config_id, chat_id, chat_type, display_name, username,
            source, enabled, created_at, updated_at
          ) values ('telegram', $1, $2, '', '', '', 'manual', 1, extract(epoch from now())::int, extract(epoch from now())::int)
          on conflict (platform, channel_config_id, chat_id)
          do update set updated_at = extract(epoch from now())::int
          returning id
          `,
          [route.bot_id, chatId],
        );
        targetsCreated += 1;
        const targetId = target.rows[0].id;

        const existing = await pool.query(
          'select id from monitor_rules where platform = $1 and channel_config_id = $2 and target_id = $3 and name = $4 limit 1',
          ['telegram', route.bot_id, targetId, ruleName],
        );
        if (existing.rowCount && existing.rowCount > 0) continue;

        await pool.query(
          `
          insert into monitor_rules (
            platform, channel_config_id, target_id, name, keywords, match_type,
            source_accounts, source_groups, source_sender_uids, source_sender_names,
            template, push_strategy, enabled, created_by, created_at, updated_at
          ) values (
            'telegram', $1, $2, $3, $4::jsonb, 'contains',
            $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb,
            $9, '{}'::jsonb, $10, 'admin', extract(epoch from now())::int, extract(epoch from now())::int
          )
          `,
          [
            route.bot_id,
            targetId,
            ruleName,
            JSON.stringify(keywords),
            JSON.stringify(splitList(route.filter_accounts)),
            JSON.stringify(mappedGroups),
            JSON.stringify(splitList(route.filter_sender_uids)),
            JSON.stringify(splitList(route.filter_sender_names)),
            route.message_template || '',
            route.enabled,
          ],
        );
        rulesCreated += 1;
      }
    }

    const bots = (await pool.query<{ id: number; admin_chat_ids: string }>('select id, admin_chat_ids from telegram_bots order by id')).rows;
    for (const bot of bots) {
      for (const entry of splitList(bot.admin_chat_ids).flatMap((item) => item.split(/\s+/)).map((item) => item.trim()).filter(Boolean)) {
        if (/^-?\d+$/.test(entry)) {
          if (dryRun) {
            grantsCreated += 1;
            continue;
          }
          await pool.query(
            `
            insert into whitelist_grants (
              platform, channel_config_id, chat_id, user_id, level, source,
              enabled, verified_at, created_at, updated_at
            ) values ('telegram', $1, $2, '', 'admin', 'backend', 1, extract(epoch from now())::int, extract(epoch from now())::int, extract(epoch from now())::int)
            on conflict (platform, channel_config_id, chat_id, user_id)
            do update set level = 'admin', enabled = 1, updated_at = extract(epoch from now())::int
            `,
            [bot.id, entry],
          );
          grantsCreated += 1;
        } else if (entry.startsWith('@')) {
          report.push('bot #' + bot.id + ' skipped username allowlist entry: ' + entry + '（无法离线解析）');
        }
      }
    }

    const summary = [
      dryRun ? 'DRY RUN: no rows were written.' : 'Migration applied.',
      'routes scanned: ' + routes.length,
      'target upserts: ' + targetsCreated,
      'rules created: ' + rulesCreated,
      'whitelist grants: ' + grantsCreated,
      'notes: ' + report.length,
      ...report.map((line) => '- ' + line),
    ].join('\n');
    if (writeReport) writeFileSync(writeReport, summary + '\n');
    console.log(summary);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
