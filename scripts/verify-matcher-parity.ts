import { loadConfig } from '../src/config.js';
import { ChatDatabase } from '../src/db/index.js';
import { buildRuleMatch } from '../src/notify/rules.js';
import { buildRouteMatch, type TelegramAlertPayloadInput } from '../src/services/telegram-routing.js';

function tuple(value: { bot: number; target: string; content: string }): string {
  return value.bot + '\0' + value.target + '\0' + value.content;
}

async function main(): Promise<void> {
  const limitArg: string | undefined = process.argv
    .find((arg) => arg.startsWith('--limit='))
    ?.slice('--limit='.length);
  const limit: number = Math.max(1, Math.min(200, Number(limitArg || '20')));
  const config: ReturnType<typeof loadConfig> = loadConfig();
  const db: ChatDatabase = await ChatDatabase.open(config.databaseUrl);
  try {
    const legacyRoutes: unknown[] = await db.telegram.listEnabledTelegramRoutes();
    const globalKeywords: Set<unknown> = new Set(await db.keywords.getEnabledKeywords());
    const rules: Awaited<ReturnType<typeof db.rules.listEnabledRulesForMatcher>> =
      await db.rules.listEnabledRulesForMatcher();
    const events: Awaited<ReturnType<typeof db.alerts.listRecentAlertEvents>> =
      await db.alerts.listRecentAlertEvents(limit);
    let diffs: number = 0;
    for (const event of events) {
      const payload = JSON.parse(event.payloadJson) as TelegramAlertPayloadInput;
      const oldTuples: Array<{ bot: number; target: string; content: string }> = [];
      for (const route of legacyRoutes) {
        const match: { botId: number; targets: string[]; alert: { content: string } } | undefined =
          buildRouteMatch(route, event, payload, globalKeywords);
        if (!match) continue;
        for (const target of match.targets)
          oldTuples.push({ bot: match.botId, target, content: match.alert.content });
      }
      const newTuples: Array<{ bot: number; target: string; content: string }> = [];
      for (const rule of rules) {
        const match: ReturnType<typeof buildRuleMatch> = buildRuleMatch(rule, event, payload);
        if (!match || match.platform !== 'telegram') continue;
        newTuples.push({
          bot: match.channelConfigId,
          target: match.targetChat,
          content: match.alert.content,
        });
      }
      const oldSet: Set<string> = new Set(oldTuples.map(tuple));
      const newSet: Set<string> = new Set(newTuples.map(tuple));
      const missing: string[] = [...oldSet].filter((item) => !newSet.has(item));
      const added: string[] = [...newSet].filter((item) => !oldSet.has(item));
      if (missing.length || added.length) {
        diffs += 1;
        console.log('event #' + event.id + ' message ' + event.messageId + ' differs');
        for (const item of missing) console.log('  missing-new ' + item.replace(/\0/g, ' | '));
        for (const item of added) console.log('  added-new ' + item.replace(/\0/g, ' | '));
      }
    }
    console.log('parity events=' + events.length + ' diffs=' + diffs);
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
