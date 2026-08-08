import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import { botText } from '../../notify/bot-i18n.js';
import type { CommandScope } from '../../notify/commands-core.js';
import { addCalendarDays, localScheduleClock } from '../../ai-summary-schedules/time.js';
import type { AiAnalysisContext } from '../../viewer/services/ai-analysis-context.js';
import { ConversationAnalysisRuntime, resolveLlmConfig } from '../../viewer/services/ai-analysis-runtime.js';
import { submitAiAnalysisJob } from '../../viewer/services/ai-analysis-submission.js';

type AiCommandScope = Required<Pick<CommandScope, 'ownerUserId' | 'channelConfigId' | 'chatId'>>
  & Pick<CommandScope, 'locale'>;

export class TelegramAiCommandService {
  constructor(
    private readonly db: ChatDatabase,
    private readonly config: AppConfig,
    private readonly context: AiAnalysisContext,
    private readonly runtime: ConversationAnalysisRuntime,
  ) {}

  async groups(scope: AiCommandScope): Promise<string> {
    const groups = await this.db.groups.listOwnedGroupChoices(scope.ownerUserId);
    if (groups.length === 0) return botText(scope.locale, 'telegram.ai.groupsEmpty');
    const selected = await this.db.aiPublications.getTelegramScope(
      scope.ownerUserId,
      scope.channelConfigId,
      scope.chatId,
    );
    const lines = [botText(scope.locale, 'telegram.ai.groupsTitle')];
    groups.forEach((group, index) => {
      const current = selected?.accountId === group.accountId && selected.groupId === group.groupId ? ' ✓' : '';
      lines.push(`${index + 1}. ${group.name} (${group.accountId}/${group.groupId})${current}`);
    });
    return lines.join('\n');
  }

  async useGroup(scope: AiCommandScope, requestedValue: string): Promise<string> {
    const requested = requestedValue.trim();
    if (!requested) return botText(scope.locale, 'telegram.ai.useGroupUsage');
    const groups = await this.db.groups.listOwnedGroupChoices(scope.ownerUserId);
    const index = /^\d+$/u.test(requested) ? Number(requested) - 1 : -1;
    const normalized = requested.toLocaleLowerCase();
    const selected = index >= 0
      ? groups[index]
      : groups.find((group) => (
        `${group.accountId}/${group.groupId}` === requested
        || group.groupId === requested
        || group.name.toLocaleLowerCase() === normalized
      ));
    if (!selected) return botText(scope.locale, 'telegram.ai.groupNotFound');
    const saved = await this.db.aiPublications.setTelegramScope({
      ownerUserId: scope.ownerUserId,
      channelConfigId: scope.channelConfigId,
      telegramChatId: scope.chatId,
      accountId: selected.accountId,
      groupId: selected.groupId,
    });
    return saved
      ? botText(scope.locale, 'telegram.ai.groupSelected', { name: selected.name })
      : botText(scope.locale, 'telegram.ai.groupNotFound');
  }

  ask(scope: AiCommandScope, question: string, replyToMessageId?: string): Promise<string> {
    return this.submit(scope, 'ask', question, replyToMessageId);
  }

  daily(scope: AiCommandScope, date: string, replyToMessageId?: string): Promise<string> {
    return this.submit(scope, 'summary', date, replyToMessageId);
  }

  private async submit(
    scope: AiCommandScope,
    kind: 'ask' | 'summary',
    rawValue: string,
    replyToMessageId?: string,
  ): Promise<string> {
    const selected = await this.db.aiPublications.getTelegramScope(
      scope.ownerUserId,
      scope.channelConfigId,
      scope.chatId,
    );
    if (!selected) return botText(scope.locale, 'telegram.ai.noGroup');
    const raw = rawValue.trim();
    if (kind === 'ask' && !raw) return botText(scope.locale, 'telegram.ai.askUsage');
    if (kind === 'summary' && raw && !/^\d{4}-\d{2}-\d{2}$/u.test(raw)) {
      return botText(scope.locale, 'telegram.ai.dailyUsage');
    }
    const clock = localScheduleClock(await this.db.groups.currentEpoch(), this.config.timezone);
    const date = kind === 'summary' ? raw || addCalendarDays(clock.date, -1) : clock.date;
    const llmConfig = await resolveLlmConfig(this.context);
    const submission = await submitAiAnalysisJob({
      body: {
        accountId: selected.accountId,
        groupId: selected.groupId,
        from: date,
        to: date,
        ...(kind === 'ask' ? { question: raw } : {}),
      },
      ownerUserId: scope.ownerUserId,
      kind,
      question: kind === 'ask' ? raw : undefined,
      timeZone: kind === 'summary' ? this.config.timezone : undefined,
      allowSend: false,
      context: this.context,
      llmConfig,
      startJob: (job: AiAnalysisJob) => this.runtime.startJob(job),
    });
    if (!submission.ok) {
      return botText(scope.locale, 'telegram.ai.submitFailed', { error: submission.error.body.error });
    }
    await this.db.aiPublications.subscribe({
      jobId: submission.job.id,
      ownerUserId: scope.ownerUserId,
      channelConfigId: scope.channelConfigId,
      targetChat: scope.chatId,
      replyToMessageId,
    });
    return botText(scope.locale, 'telegram.ai.queued', { id: submission.job.id });
  }
}
