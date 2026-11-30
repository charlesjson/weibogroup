import { resolveLlmConfig } from '../../ai-analysis/llm-settings.js';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import { botText } from '../../notify/bot-i18n.js';
import type { CommandScope } from '../../notify/commands-core.js';
import { addCalendarDays, localScheduleClock } from '../../ai-summary-schedules/time.js';
import type { AiAnalysisContext } from '../../ai-analysis/ai-analysis-context.js';
import { ConversationAnalysisRuntime } from '../../ai-analysis/ai-analysis-runtime.js';
import { submitAiAnalysisJob } from '../../ai-analysis/ai-analysis-submission.js';
import { parseDayRange } from '../../time.js';
import { composePromptOverlay } from '../../ai-analysis/ai-analysis-submission.js';
import type { AiPromptProfile } from '../../db/repo/ai-prompt-profiles.js';

type AiCommandScope = Required<Pick<CommandScope, 'ownerUserId' | 'channelConfigId' | 'chatId'>> &
  Pick<CommandScope, 'locale'>;

export interface DailyCommandArgs {
  date?: string;
  profile?: string;
}
export function parseDailyCommand(value: string): DailyCommandArgs | { error: true } {
  const raw: string = value.trim();
  if (!raw) return {};
  const dateMatch: RegExpMatchArray | null = raw.match(/^(\d{4}-\d{2}-\d{2})(?:\s+([\s\S]+))?$/u);
  if (dateMatch) {
    if (!parseDayRange(dateMatch[1], dateMatch[1], 'UTC').ok) return { error: true };
    return { date: dateMatch[1], profile: dateMatch[2]?.trim() || undefined };
  }
  if (/^\d{4}-/u.test(raw)) return { error: true };
  return { profile: raw };
}

export class TelegramAiCommandService {
  private readonly submitJob: typeof submitAiAnalysisJob;
  private readonly resolveConfig: typeof resolveLlmConfig;
  constructor(
    private readonly db: ChatDatabase,
    private readonly config: AppConfig,
    private readonly context: AiAnalysisContext,
    private readonly runtime: ConversationAnalysisRuntime,
    dependencies: { submit?: typeof submitAiAnalysisJob; resolveConfig?: typeof resolveLlmConfig } = {},
  ) {
    this.submitJob = dependencies.submit ?? submitAiAnalysisJob;
    this.resolveConfig = dependencies.resolveConfig ?? resolveLlmConfig;
  }

  async groups(scope: AiCommandScope): Promise<string> {
    const groups: Awaited<ReturnType<typeof this.db.groups.listOwnedGroupChoices>> =
      await this.db.groups.listOwnedGroupChoices(scope.ownerUserId);
    if (groups.length === 0) return botText(scope.locale, 'telegram.ai.groupsEmpty');
    const selected: Awaited<ReturnType<typeof this.db.aiPublications.getTelegramScope>> =
      await this.db.aiPublications.getTelegramScope(scope.ownerUserId, scope.channelConfigId, scope.chatId);
    const lines: string[] = [botText(scope.locale, 'telegram.ai.groupsTitle')];
    groups.forEach((group, index) => {
      const current: '' | ' ✓' =
        selected?.accountId === group.accountId && selected.groupId === group.groupId ? ' ✓' : '';
      lines.push(`${index + 1}. ${group.name} (${group.accountId}/${group.groupId})${current}`);
    });
    return lines.join('\n');
  }

  async useGroup(scope: AiCommandScope, requestedValue: string): Promise<string> {
    const requested: string = requestedValue.trim();
    if (!requested) return botText(scope.locale, 'telegram.ai.useGroupUsage');
    const groups: Awaited<ReturnType<typeof this.db.groups.listOwnedGroupChoices>> =
      await this.db.groups.listOwnedGroupChoices(scope.ownerUserId);
    const index: number = /^\d+$/u.test(requested) ? Number(requested) - 1 : -1;
    const normalized: string = requested.toLocaleLowerCase();
    const selected: { accountId: string; groupId: string; name: string } | undefined =
      index >= 0
        ? groups[index]
        : groups.find(
            (group) =>
              `${group.accountId}/${group.groupId}` === requested ||
              group.groupId === requested ||
              group.name.toLocaleLowerCase() === normalized,
          );
    if (!selected) return botText(scope.locale, 'telegram.ai.groupNotFound');
    const saved: Awaited<ReturnType<typeof this.db.aiPublications.setTelegramScope>> =
      await this.db.aiPublications.setTelegramScope({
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

  async profiles(scope: AiCommandScope): Promise<string> {
    const profiles: Awaited<ReturnType<typeof this.db.aiPromptProfiles.listForOwner>> =
      await this.db.aiPromptProfiles.listForOwner(scope.ownerUserId);
    if (!profiles.length) return botText(scope.locale, 'telegram.ai.promptsEmpty');
    const selected: Awaited<ReturnType<typeof this.db.aiPublications.getTelegramScope>> =
      await this.db.aiPublications.getTelegramScope(scope.ownerUserId, scope.channelConfigId, scope.chatId);
    const lines: string[] = [botText(scope.locale, 'telegram.ai.promptsTitle')];
    profiles.forEach((profile, index) =>
      lines.push(`${index + 1}. ${profile.name}${selected?.promptProfileId === profile.id ? ' ✓' : ''}`),
    );
    return lines.join('\n');
  }

  async usePrompt(scope: AiCommandScope, requestedValue: string): Promise<string> {
    const requested: string = requestedValue.trim();
    if (!requested) return botText(scope.locale, 'telegram.ai.usePromptUsage');
    const selected: Awaited<ReturnType<typeof this.db.aiPublications.getTelegramScope>> =
      await this.db.aiPublications.getTelegramScope(scope.ownerUserId, scope.channelConfigId, scope.chatId);
    if (requested.toLocaleLowerCase() === 'off') {
      if (!selected) return botText(scope.locale, 'telegram.ai.promptCleared');
      await this.db.aiPublications.setTelegramScope({ ...selected, promptProfileId: null });
      return botText(scope.locale, 'telegram.ai.promptCleared');
    }
    const profiles: Awaited<ReturnType<typeof this.db.aiPromptProfiles.listForOwner>> =
      await this.db.aiPromptProfiles.listForOwner(scope.ownerUserId);
    const index: number = /^\d+$/u.test(requested) ? Number(requested) - 1 : -1;
    const profile: AiPromptProfile | undefined =
      index >= 0 ? profiles[index] : await this.db.aiPromptProfiles.findByName(scope.ownerUserId, requested);
    if (!profile || !selected) return botText(scope.locale, 'telegram.ai.promptNotFound');
    await this.db.aiPublications.setTelegramScope({ ...selected, promptProfileId: profile.id });
    return botText(scope.locale, 'telegram.ai.promptSelected', { name: profile.name });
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
    const selected: Awaited<ReturnType<typeof this.db.aiPublications.getTelegramScope>> =
      await this.db.aiPublications.getTelegramScope(scope.ownerUserId, scope.channelConfigId, scope.chatId);
    if (!selected) return botText(scope.locale, 'telegram.ai.noGroup');
    const raw: string = rawValue.trim();
    if (kind === 'ask' && !raw) return botText(scope.locale, 'telegram.ai.askUsage');
    const dailyArgs: DailyCommandArgs | { error: true } = kind === 'summary' ? parseDailyCommand(raw) : {};
    if (kind === 'summary' && 'error' in dailyArgs) {
      return botText(scope.locale, 'telegram.ai.dailyUsage');
    }
    const parsedDaily = dailyArgs as DailyCommandArgs;
    const clock: ReturnType<typeof localScheduleClock> = localScheduleClock(
      await this.db.groups.currentEpoch(),
      this.config.timezone,
    );
    const date: string =
      kind === 'summary' ? parsedDaily.date || addCalendarDays(clock.date, -1) : clock.date;
    const profile: AiPromptProfile | undefined =
      kind === 'summary'
        ? parsedDaily.profile
          ? /^\d+$/u.test(parsedDaily.profile)
            ? (await this.db.aiPromptProfiles.listForOwner(scope.ownerUserId))[
                Number(parsedDaily.profile) - 1
              ]
            : await this.db.aiPromptProfiles.findByName(scope.ownerUserId, parsedDaily.profile)
          : ((selected.promptProfileId
              ? await this.db.aiPromptProfiles.getForOwner(selected.promptProfileId, scope.ownerUserId)
              : undefined) ??
            (await this.db.aiPromptProfiles.listForOwner(scope.ownerUserId)).find((item) => item.isDefault))
        : undefined;
    if (kind === 'summary' && parsedDaily.profile && !profile)
      return botText(scope.locale, 'telegram.ai.promptNotFound');
    const llmConfig: Awaited<ReturnType<typeof this.resolveConfig>> = await this.resolveConfig(this.context);
    const submission: Awaited<ReturnType<typeof this.submitJob>> = await this.submitJob({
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
      summaryPrompt: composePromptOverlay([{ source: 'profile', text: profile?.promptOverlay }]),
      promptProfileId: profile?.id,
      promptProfileVersion: profile?.version,
      promptProfileName: profile?.name,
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
