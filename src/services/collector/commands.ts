import type { ChatDatabase } from '../../db/index.js';
import type { CrawlCommandRecord } from '../../db/types.js';
import type { Logger } from '../../logger.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import { fetchHistoryPage } from '../../weibo/history-walk.js';
import type { FidWorkQueue } from './fid-queue.js';
import { persistMessagesAtomically } from './messages.js';
import type { RuntimeAccount, ResolvedGroup } from './types.js';

export type CommandQuantumResult = 'processed' | 'idle';

function payloadCount(command: CrawlCommandRecord, fallback: number): number {
  const payload = command.payloadJson;
  const raw = payload && typeof payload === 'object' && 'count' in payload ? (payload as { count?: unknown }).count : undefined;
  const count = Math.floor(Number(raw ?? fallback));
  return Math.max(1, Math.min(Number.isFinite(count) ? count : fallback, 100));
}

export interface CommandQuantumContext {
  db: Pick<ChatDatabase, 'commands' | 'groups' | 'messages' | 'alerts' | 'withTransaction'>;
  gateway: WeiboGateway;
  account: RuntimeAccount;
  fidQueue: FidWorkQueue;
  owner: string;
  log: Logger;
  defaultCount: number;
}

async function groupFor(command: CrawlCommandRecord, db: CommandQuantumContext['db']): Promise<ResolvedGroup> {
  const row = await db.groups.getGroup(command.accountId, command.groupId);
  return {
    accountId: command.accountId,
    id: command.groupId,
    name: row?.name ?? command.groupId,
  };
}

export async function runCommandQuantum(ctx: CommandQuantumContext): Promise<CommandQuantumResult> {
  const command = await ctx.db.commands.claimDueCommand(ctx.account.id, ctx.owner);
  if (!command) return 'idle';

  const log = ctx.log.child({ commandId: command.id, commandKind: command.kind, groupId: command.groupId });
  try {
    const group = await groupFor(command, ctx.db);
    if (command.kind === 'sync-latest') {
      const count = payloadCount(command, ctx.defaultCount);
      const result = await ctx.gateway.queryMessages(group.id, '0', count);
      const messages = result.messages || [];
      const persisted = await persistMessagesAtomically(ctx.db, group, messages, ctx.fidQueue, 'viewer-sync');
      const completed = await ctx.db.commands.completeCommand(command.id, ctx.owner, {
        newestMessageId: persisted.newestMid,
        lastMessageTime: persisted.lastMessageTime,
      });
      log.info({ fetched: messages.length, saved: persisted.saved, status: completed?.status }, 'crawl command finished');
      return 'processed';
    }

    if (command.kind === 'fetch-older') {
      const count = payloadCount(command, ctx.defaultCount);
      const state = await ctx.db.groups.getState(group.accountId, group.id);
      const maxMid = state.oldestMid || await ctx.db.messages.oldestMessageId(group.accountId, group.id) || '0';
      const page = await fetchHistoryPage(ctx.gateway, group.id, maxMid, count);
      const messages = page.messages;
      if (!messages.length) {
        await ctx.db.commands.completeCommand(command.id, ctx.owner, {
          fetched: 0,
          oldestMid: maxMid,
          exhausted: true,
        });
        return 'processed';
      }
      const persisted = await persistMessagesAtomically(
        ctx.db,
        group,
        messages,
        ctx.fidQueue,
        'viewer-older',
        async (tx, result) => {
          if (result.oldestMid && result.oldestMid !== maxMid) {
            await tx.groups.advanceOldestMid(group.accountId, group.id, result.oldestMid, {
              lastHistoryAt: Math.floor(Date.now() / 1000),
            });
          }
        },
      );
      await ctx.db.commands.completeCommand(command.id, ctx.owner, {
        fetched: messages.length,
        oldestMid: persisted.oldestMid,
        exhausted: !persisted.oldestMid || persisted.oldestMid === maxMid,
      });
      log.info({ fetched: messages.length, saved: persisted.saved }, 'crawl command finished');
      return 'processed';
    }

    throw new Error(`unsupported crawl command kind: ${command.kind}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.db.commands.failCommand(command.id, ctx.owner, message);
    log.warn({ err: message }, 'crawl command failed');
    return 'processed';
  }
}
