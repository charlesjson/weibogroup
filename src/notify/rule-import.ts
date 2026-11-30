import type { ChatDatabase } from '../db/index.js';
import type { MatchType as RuleMatchType } from '../db/repo/rules.js';
import type { IngestSource } from './ingest-sources.js';
import { parseRuleDraft, normalizeRuleDraft, type RuleDraft } from './rule-intake.js';

export interface RuleImportValidation {
  index: number;
  ok: boolean;
  platform: string;
  channelConfigId: number;
  chatId: string;
  targetId?: number;
  name: string;
  keywords: string[];
  matchType: RuleMatchType;
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  ingestSources: IngestSource[];
  template: string;
  pushStrategy: Record<string, unknown>;
  enabled: boolean;
  error?: string;
}

export async function validateImportRows(
  db: Pick<ChatDatabase, 'targets' | 'accounts'>,
  rows: Record<string, unknown>[],
  ownerUserId: string,
): Promise<RuleImportValidation[]> {
  const results: RuleImportValidation[] = [];
  const targetsById = new Map<number, ReturnType<typeof db.targets.getTarget>>();
  const targetsByAddress = new Map<string, ReturnType<typeof db.targets.listTargets>>();
  const sourceAccounts = new Map<string, ReturnType<typeof db.accounts.getAccount>>();
  for (let index: number = 0; index < rows.length; index += 1) {
    const row: Record<string, unknown> = rows[index] || {};
    const platform: string = String(row.platform || 'telegram');
    const channelConfigId: number = Number(row.channelConfigId ?? row.channelId ?? 0);
    const requestedTargetId: number = Number(row.targetId ?? 0);
    const chatId: string = String(row.chatId || '').trim();
    // Field validation is the intake module's job; this function only owns row
    // addressing (platform / channel / target resolution). Invalid rows still
    // render a lenient draft so the preview table has values to show.
    const parsed: ReturnType<typeof parseRuleDraft> = parseRuleDraft(row as Record<string, unknown>, {
      requireKeywords: true,
    });
    const draft: RuleDraft = parsed.ok ? parsed.value : normalizeRuleDraft(row as Record<string, unknown>);
    const result: RuleImportValidation = {
      index,
      ok: false,
      platform,
      channelConfigId,
      chatId,
      targetId: requestedTargetId > 0 ? requestedTargetId : undefined,
      name: draft.name,
      keywords: draft.keywords,
      matchType: draft.matchType,
      sourceAccounts: draft.sourceAccounts,
      sourceGroups: draft.sourceGroups,
      sourceSenderUids: draft.sourceSenderUids,
      sourceSenderNames: draft.sourceSenderNames,
      ingestSources: draft.ingestSources,
      template: draft.template,
      pushStrategy: draft.pushStrategy,
      enabled: draft.enabled,
      error: undefined as string | undefined,
    };
    if (!['telegram', 'discord'].includes(platform)) result.error = '不支持的平台';
    else if (!Number.isInteger(channelConfigId) || channelConfigId <= 0)
      result.error = '缺少 channelConfigId';
    else if (!requestedTargetId && !chatId) result.error = '缺少 targetId 或 chatId';
    else if (!parsed.ok) result.error = parsed.error;
    if (!result.error && result.targetId) {
      let pending: ReturnType<typeof targetsById.get> = targetsById.get(result.targetId);
      if (!pending) {
        pending = db.targets.getTarget(result.targetId, ownerUserId);
        targetsById.set(result.targetId, pending);
      }
      const target:
        | {
            ownerUserId: string;
            enabled: number;
            username: string;
            id: number;
            channelConfigId: number;
            platform: string;
            createdAt: number;
            updatedAt: number;
            source: string;
            chatId: string;
            chatType: string;
            displayName: string;
          }
        | undefined = await pending;
      if (!target || target.platform !== platform || target.channelConfigId !== channelConfigId) {
        result.error = '推送目标不属于指定的平台和渠道';
      }
    }
    if (!result.error && !result.targetId) {
      const key: string = JSON.stringify([platform, channelConfigId, chatId]);
      let pending: ReturnType<typeof targetsByAddress.get> = targetsByAddress.get(key);
      if (!pending) {
        pending = db.targets.listTargets({ ownerUserId, platform, channelConfigId, q: chatId });
        targetsByAddress.set(key, pending);
      }
      const targets: {
        ownerUserId: string;
        enabled: number;
        username: string;
        id: number;
        channelConfigId: number;
        platform: string;
        createdAt: number;
        updatedAt: number;
        source: string;
        chatId: string;
        chatType: string;
        displayName: string;
      }[] = await pending;
      const target: (typeof targets)[number] | undefined = targets.find((entry) => entry.chatId === chatId);
      if (!target) result.error = '未找到匹配的推送目标';
      else result.targetId = target.id;
    }
    if (!result.error)
      for (const accountId of result.sourceAccounts) {
        let pending: Promise<Record<string, unknown> | undefined> | undefined = sourceAccounts.get(accountId);
        if (!pending) {
          pending = db.accounts.getAccount(accountId, ownerUserId);
          sourceAccounts.set(accountId, pending);
        }
        if (!(await pending)) {
          result.error = '来源账号不属于当前用户';
          break;
        }
      }
    result.ok = !result.error;
    results.push(result);
  }
  return results;
}
