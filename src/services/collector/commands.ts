import type { ChatDatabase } from '../../db/index.js';
import type { CrawlCommandRecord } from '../../db/types.js';
import type { Logger } from '../../logger.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import { fetchHistoryPage } from '../../weibo/history-walk.js';
import type { FidWorkQueue } from './fid-queue.js';
import { enqueueMissingFidRepairs } from './fid-queue.js';
import { persistMessagesAtomically } from './messages.js';
import type { RuntimeAccount, ResolvedGroup } from './types.js';
import type { AccountSessionGovernor } from './governor.js';
import { clampQueryMessagesCount } from '../../weibo/urls.js';
import type { WeiboMessage } from '../../weibo/api.js';

export type CommandQuantumResult = 'processed' | 'idle';

function payloadCount(command: CrawlCommandRecord, fallback: number): number {
  const payload: unknown = command.payloadJson;
  const raw: unknown =
    payload && typeof payload === 'object' && 'count' in payload
      ? (payload as { count?: unknown }).count
      : undefined;
  const count: number = Math.floor(Number(raw ?? fallback));
  return clampQueryMessagesCount(count, fallback);
}

export interface CommandQuantumContext {
  db: Pick<ChatDatabase, 'commands' | 'groups' | 'messages' | 'alerts' | 'withTransaction'>;
  gateway: WeiboGateway;
  account: RuntimeAccount;
  fidQueue: FidWorkQueue;
  owner: string;
  log: Logger;
  defaultCount: number;
  governor?: AccountSessionGovernor;
}

async function groupFor(
  command: CrawlCommandRecord,
  db: CommandQuantumContext['db'],
): Promise<ResolvedGroup> {
  const row: Awaited<ReturnType<typeof db.groups.getGroup>> = await db.groups.getGroup(
    command.accountId,
    command.groupId,
  );
  return {
    accountId: command.accountId,
    id: command.groupId,
    name: row?.name ?? command.groupId,
  };
}

export async function runCommandQuantum(ctx: CommandQuantumContext): Promise<CommandQuantumResult> {
  const command: CrawlCommandRecord | undefined = await ctx.db.commands.claimDueCommand(
    ctx.account.id,
    ctx.owner,
  );
  if (!command) return 'idle';

  const log: import('pino').Logger<never, boolean> = ctx.log.child({
    commandId: command.id,
    commandKind: command.kind,
    groupId: command.groupId,
  });
  const startedAt: number = Date.now();
  let finishStatus: 'succeeded' | 'failed' = 'failed';
  log.info('command.claimed');
  try {
    const group: ResolvedGroup = await groupFor(command, ctx.db);
    if (command.kind === 'repair-fids') {
      const queued: number = await enqueueMissingFidRepairs(
        ctx.db,
        command.accountId,
        ctx.fidQueue,
        command.groupId,
      );
      await ctx.db.commands.completeCommand(command.id, ctx.owner, { queued });
      finishStatus = 'succeeded';
      return 'processed';
    }

    if (command.kind === 'sync-latest') {
      const count: number = payloadCount(command, ctx.defaultCount);
      const result: Awaited<ReturnType<typeof ctx.gateway.queryMessages>> = await ctx.gateway.queryMessages(
        group.id,
        '0',
        count,
      );
      const messages: WeiboMessage[] = result.messages || [];
      const persisted: Awaited<ReturnType<typeof persistMessagesAtomically>> =
        await persistMessagesAtomically(ctx.db, group, messages, ctx.fidQueue, 'viewer-sync');
      ctx.governor?.recordPagePersisted(persisted.saved);
      const completed: CrawlCommandRecord | undefined = await ctx.db.commands.completeCommand(
        command.id,
        ctx.owner,
        {
          newestMessageId: persisted.newestMid,
          lastMessageTime: persisted.lastMessageTime,
        },
      );
      finishStatus = completed?.status === 'succeeded' ? 'succeeded' : 'failed';
      return 'processed';
    }

    if (command.kind === 'fetch-older') {
      const count: number = payloadCount(command, ctx.defaultCount);
      const state: Awaited<ReturnType<typeof ctx.db.groups.getState>> = await ctx.db.groups.getState(
        group.accountId,
        group.id,
      );
      const maxMid: string =
        state.oldestMid || (await ctx.db.messages.oldestMessageId(group.accountId, group.id)) || '0';
      const page: Awaited<ReturnType<typeof fetchHistoryPage>> = await fetchHistoryPage(
        ctx.gateway,
        group.id,
        maxMid,
        count,
      );
      const messages: typeof page.messages = page.messages;
      if (!messages.length) {
        await ctx.db.commands.completeCommand(command.id, ctx.owner, {
          fetched: 0,
          oldestMid: maxMid,
          exhausted: true,
        });
        finishStatus = 'succeeded';
        return 'processed';
      }
      const persisted: Awaited<ReturnType<typeof persistMessagesAtomically>> =
        await persistMessagesAtomically(
          ctx.db,
          group,
          messages,
          ctx.fidQueue,
          'viewer-older',
          async (tx, result) => {
            if (result.oldestMid && result.oldestMid !== maxMid) {
              await tx.groups.advanceOldestMid(group.accountId, group.id, result.oldestMid, {
                touchLastHistoryAt: true,
              });
            }
          },
        );
      if (!persisted.oldestMid || persisted.oldestMid === maxMid)
        throw new Error('History cursor did not advance; completeness is unknown');
      ctx.governor?.recordPagePersisted(persisted.saved);
      await ctx.db.commands.completeCommand(command.id, ctx.owner, {
        fetched: messages.length,
        oldestMid: persisted.oldestMid,
        exhausted: !persisted.oldestMid || persisted.oldestMid === maxMid,
      });
      finishStatus = 'succeeded';
      return 'processed';
    }

    throw new Error(`unsupported crawl command kind: ${command.kind}`);
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : String(error);
    await ctx.db.commands.failCommand(command.id, ctx.owner, message);
    log.warn({ err: message }, 'crawl command failed');
    return 'processed';
  } finally {
    const latencyMs: number = Date.now() - startedAt;
    ctx.governor?.recordCommandFinished(Date.now() - command.createdAt * 1000);
    log.info({ status: finishStatus, latencyMs }, 'command.finished');
  }
}
