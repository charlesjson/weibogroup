import { buildPublicMessageUrl, messageReferenceSegments } from '../../utils/message-links.js';
import { localScheduleClock } from '../../ai-summary-schedules/time.js';
import type { AccountGroupParams } from '../contracts/v1/routes.js';
import { summarizeUnreadContract, getUnreadSummaryContract } from '../contracts/ai.js';
import { analysisClient } from '../../ai-analysis/rpc.js';
import {
  listAvailableAiModels,
  resolveLlmConfig,
  resolveRequestedLlmConfig,
  type ResolvedLlmConfig,
} from '../../ai-analysis/llm-settings.js';
import type { FastifyInstance } from 'fastify';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import type { AiSummarySchedule } from '../../db/repo/ai-summary-schedules.js';
import {
  DEFAULT_DAILY_SUMMARY_TIME,
  initialNextRunDate,
  isDailyTime,
  isValidTimeZone,
} from '../../ai-summary-schedules/time.js';
import {
  composePromptOverlay,
  submitAiAnalysisJob,
  type AiAnalysisSubmissionResult,
} from '../../ai-analysis/ai-analysis-submission.js';
import { AiSummaryScheduleScheduler } from '../../ai-analysis/ai-summary-scheduler.js';
import {
  HISTORICAL_SUMMARY_MESSAGE_LIMIT,
  loadAiConversation,
  type LoadedAiConversation as LoadedConversation,
} from '../../ai-analysis/ai-analysis-conversation.js';
import { ConversationAnalysisRuntime } from '../../ai-analysis/ai-analysis-runtime.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import { summarizeError } from '../../utils/error-summary.js';
import {
  aiAskContract,
  aiAnalysisJobContract,
  aiContextContract,
  aiSummaryContract,
  type AiAnalysisJobKind,
  type AiAnalysisJobParams,
  type AiAnalysisJobResponse,
  type AiConversationBody,
  type AiContextResponse,
  type AiHistoryQuery,
  type AiSummaryScheduleResponse,
  type AiSummaryScheduleQuery,
  type AiSummaryScheduleParams,
  type AiSummaryScheduleRunResponse,
  type AiSummaryScheduleRunsQuery,
  type CreateAiSummaryScheduleBody,
  type UpdateAiSummaryScheduleBody,
  type CreateAiPromptProfileBody,
  type UpdateAiPromptProfileBody,
  type AiPromptProfileParams,
  type AiPromptProfileResponse,
  listAiHistoryContract,
  getAiHistoryContract,
  deleteAiHistoryContract,
  createAiSummaryScheduleContract,
  deleteAiSummaryScheduleContract,
  listAiSummaryScheduleRunsContract,
  listAiSummarySchedulesContract,
  triggerAiSummaryScheduleContract,
  updateAiSummaryScheduleContract,
  listAiPromptProfilesContract,
  createAiPromptProfileContract,
  updateAiPromptProfileContract,
  deleteAiPromptProfileContract,
} from '../contracts/ai.js';
import type { AiPromptProfile } from '../../db/repo/ai-prompt-profiles.js';

function publicAiAnalysisJob(job: AiAnalysisJob, reused?: boolean): AiAnalysisJobResponse {
  const response: AiAnalysisJobResponse = {
    id: job.id,
    kind: job.kind,
    status: job.status,
    question: job.question,
    messageCount: job.messageCount,
    sampledMessageCount: job.sampledMessageCount,
    processedChunks: job.processedChunks,
    totalChunks: job.totalChunks,
    usedMessageCount: job.usedMessageCount,
    truncated: job.truncated,
    profileId: job.profileId,
    model: job.model,
    reasoningEffort: job.reasoningEffort,
    reasoningContent: job.reasoningContent,
    params: job.paramsJson,
    content: job.content,
    errorCode: job.errorCode,
    error: job.error,
    promptTemplateId: job.promptTemplateId,
    promptTemplateVersion: job.promptTemplateVersion,
    promptProfileId: job.promptProfileId,
    promptProfileVersion: job.promptProfileVersion,
    promptProfileName: job.promptProfileName,
    thinkingDurationMs: job.thinkingDurationMs,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
  if (job.unreadSnapshot) response.throughMessageId = job.unreadSnapshot.ids.at(-1);
  if (reused !== undefined) response.reused = reused;
  return response;
}

function publicAiSummarySchedule(schedule: AiSummarySchedule): AiSummaryScheduleResponse {
  return {
    id: schedule.id,
    accountId: schedule.accountId,
    groupId: schedule.groupId,
    enabled: schedule.enabled,
    time: schedule.scheduledTime,
    timezone: schedule.timeZone,
    prompt: schedule.prompt,
    promptProfileId: schedule.promptProfileId,
    nextRunDate: schedule.nextRunDate,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
  };
}
function publicPromptProfile(
  profile: Awaited<ReturnType<ViewerContext['db']['aiPromptProfiles']['getForOwner']>>,
): AiPromptProfileResponse {
  if (!profile) throw new Error('prompt profile missing');
  return profile;
}

async function publicAiSummaryScheduleRun(
  context: ViewerContext,
  ownerUserId: string,
  run: {
    id: string;
    runDate: string;
    summaryDate: string;
    status: 'pending' | 'running' | 'submitted' | 'skipped' | 'cancelled';
    attempts: number;
    error: string | null;
    jobId: string | null;
  },
  loadedJobs?: Map<string, AiAnalysisJob>,
): Promise<AiSummaryScheduleRunResponse> {
  const job: AiAnalysisJob | undefined = run.jobId
    ? loadedJobs
      ? loadedJobs.get(run.jobId)
      : await context.db.aiAnalysisJobs.getForOwner(run.jobId, ownerUserId)
    : undefined;
  return {
    id: run.id,
    runDate: run.runDate,
    summaryDate: run.summaryDate,
    status: run.status,
    attempts: run.attempts,
    error: run.error,
    job: job ? publicAiAnalysisJob(job) : null,
  };
}

export function registerAiRoutes(app: FastifyInstance, context: ViewerContext): void {
  const runtime: ConversationAnalysisRuntime = new ConversationAnalysisRuntime(context, {
    sendToolContext: context,
  });
  const remote: ReturnType<typeof analysisClient> | undefined = process.env.AI_ANALYSIS_SOCKET
    ? analysisClient(process.env.AI_ANALYSIS_SOCKET)
    : undefined;
  if (!remote) runtime.start();
  const submit: typeof submitAiAnalysisJob = remote?.submit ?? submitAiAnalysisJob;
  const scheduleScheduler: AiSummaryScheduleScheduler = new AiSummaryScheduleScheduler({
    db: context.db,
    submit: async (schedule: AiSummarySchedule, summaryDate: string, scheduleRunId: string) => {
      const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
      const profile: AiPromptProfile | undefined = schedule.promptProfileId
        ? await context.db.aiPromptProfiles.getForOwner(schedule.promptProfileId, schedule.ownerUserId)
        : undefined;
      const submission: AiAnalysisSubmissionResult = await submit({
        body: {
          accountId: schedule.accountId,
          groupId: schedule.groupId,
          from: summaryDate,
          to: summaryDate,
        },
        ownerUserId: schedule.ownerUserId,
        kind: 'summary',
        scheduleRunId,
        summaryPrompt: profile
          ? composePromptOverlay([
              { source: 'profile', text: profile.promptOverlay },
              { source: 'schedule', text: schedule.prompt },
            ])
          : schedule.prompt,
        promptProfileId: profile?.id ?? null,
        promptProfileVersion: profile?.version ?? null,
        promptProfileName: profile?.name ?? null,
        timeZone: schedule.timeZone,
        context,
        llmConfig,
        startJob: (job: AiAnalysisJob): void => runtime.startJob(job),
      });
      if (submission.ok) {
        await context.db.aiPublications.subscribeOwnerTelegramInboxes(
          submission.job.id,
          schedule.ownerUserId,
        );
        return { kind: 'submitted' as const, jobId: submission.job.id };
      }
      if (submission.error.body.code === 'NO_MESSAGES') {
        return { kind: 'skipped' as const, error: submission.error.body.error };
      }
      return {
        kind: 'deferred' as const,
        error: submission.error.body.error,
        delaySeconds:
          submission.error.body.code === 'AI_RATE_LIMITED' ||
          submission.error.body.code === 'AI_QUEUE_LIMITED'
            ? 60
            : 300,
      };
    },
    resumeSubmittedJob: async (jobId: string, ownerUserId: string, now: number): Promise<void> => {
      const job: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(jobId, ownerUserId);
      if (job && !remote) await runtime.resumeJob(job, now);
    },
  });
  scheduleScheduler.start();
  app.addHook('onClose', async (): Promise<void> => {
    scheduleScheduler.stop();
    remote?.close();
    await runtime.close();
  });
  registerContractRoute(app, listAiPromptProfilesContract, {}, async (request) => ({
    profiles: (await context.db.aiPromptProfiles.listForOwner(requirePrincipal(request).userId)).map(
      publicPromptProfile,
    ),
  }));
  registerContractRoute<{ Body: CreateAiPromptProfileBody }>(
    app,
    createAiPromptProfileContract,
    {},
    async (request, reply) => {
      try {
        const profile: Awaited<ReturnType<typeof context.db.aiPromptProfiles.create>> =
          await context.db.aiPromptProfiles.create({
            ownerUserId: requirePrincipal(request).userId,
            name: request.body.name,
            promptOverlay: request.body.promptOverlay,
            isDefault: request.body.isDefault,
          });
        return reply.code(201).send(publicPromptProfile(profile));
      } catch (error: unknown) {
        if (summarizeError(error).code === '23505' || String(error).includes('duplicate'))
          return reply
            .code(409)
            .send(
              createApiError('AI_PROMPT_PROFILE_CONFLICT', 'A prompt profile with this name already exists'),
            );
        return reply
          .code(400)
          .send(
            createApiError(
              'INVALID_AI_PROMPT_PROFILE',
              error instanceof Error ? error.message : String(error),
            ),
          );
      }
    },
  );
  registerContractRoute<{ Params: AiPromptProfileParams; Body: UpdateAiPromptProfileBody }>(
    app,
    updateAiPromptProfileContract,
    {},
    async (request, reply) => {
      try {
        const profile: Awaited<ReturnType<typeof context.db.aiPromptProfiles.update>> =
          await context.db.aiPromptProfiles.update(
            request.params.id,
            requirePrincipal(request).userId,
            request.body,
          );
        if (!profile)
          return reply
            .code(404)
            .send(createApiError('AI_PROMPT_PROFILE_NOT_FOUND', 'The prompt profile was not found'));
        return publicPromptProfile(profile);
      } catch (error: unknown) {
        if (summarizeError(error).code === '23505')
          return reply
            .code(409)
            .send(
              createApiError('AI_PROMPT_PROFILE_CONFLICT', 'A prompt profile with this name already exists'),
            );
        return reply
          .code(400)
          .send(
            createApiError(
              'INVALID_AI_PROMPT_PROFILE',
              error instanceof Error ? error.message : String(error),
            ),
          );
      }
    },
  );
  registerContractRoute<{ Params: AiPromptProfileParams }>(
    app,
    deleteAiPromptProfileContract,
    {},
    async (request, reply) => {
      if (
        !(await context.db.aiPromptProfiles.deleteForOwner(
          request.params.id,
          requirePrincipal(request).userId,
        ))
      )
        return reply
          .code(404)
          .send(createApiError('AI_PROMPT_PROFILE_NOT_FOUND', 'The prompt profile was not found'));
      return reply.code(204).send();
    },
  );
  registerContractRoute<{ Body: AiConversationBody }>(app, aiContextContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const loaded:
      | LoadedConversation
      | { error: { statusCode: number; body: { code: string; error: string } } } = await loadAiConversation(
      request.body,
      context,
      ownerUserId,
    );
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const { activeProfileId, availableModels } = await listAvailableAiModels(context, llmConfig);
    const response: AiContextResponse = {
      enabled: llmConfig.enabled,
      provider: llmConfig.provider,
      baseUrl: llmConfig.baseUrl,
      configured: llmConfig.configured,
      model: llmConfig.model,
      activeProfileId,
      availableModels,
      groupName: loaded.input.groupName,
      from: loaded.input.fromDate,
      to: loaded.input.toDate,
      messageCount: loaded.input.totalMessageCount,
      sampledMessageCount: loaded.sampledMessageCount,
      truncated: loaded.truncated,
      openGapCount: loaded.input.openGapCount,
    };
    return response;
  });

  registerContractRoute<{ Params: AccountGroupParams }>(
    app,
    summarizeUnreadContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const { accountId, groupId }: AccountGroupParams = request.params;
      const snapshot: Awaited<ReturnType<typeof context.db.groups.unreadSnapshot>> =
        await context.db.groups.unreadSnapshot(
          ownerUserId,
          accountId,
          groupId,
          HISTORICAL_SUMMARY_MESSAGE_LIMIT,
        );
      if (!snapshot) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'Group not found'));
      if (!snapshot.total)
        return reply
          .code(409)
          .send(createApiError('NO_UNREAD_MESSAGES', 'This group has no unread messages'));
      const timezone: string = context.config.timezone;
      const first: number = snapshot.earliest ?? snapshot.latest ?? Math.floor(Date.now() / 1000);
      // Both workers claim from this durable queue. Persist the exact sampled IDs
      // together with the job before making it available to either worker.
      const submission: AiAnalysisSubmissionResult = await submitAiAnalysisJob({
        body: {
          accountId,
          groupId,
          from: localScheduleClock(first, timezone).date,
          to: localScheduleClock(snapshot.latest ?? first, timezone).date,
        },
        ownerUserId,
        kind: 'summary',
        allowSend: false,
        timeZone: timezone,
        unreadSnapshot: { ids: snapshot.ids, total: snapshot.total },
        context,
        llmConfig: await resolveLlmConfig(context),
        startJob: (job) => {
          if (!remote) runtime.startJob(job);
        },
      });
      if (!submission.ok) return reply.code(submission.error.statusCode).send(submission.error.body);
      return reply.code(202).send(publicAiAnalysisJob(submission.job, submission.reused));
    },
  );
  registerContractRoute<{ Params: AiAnalysisJobParams }>(
    app,
    getUnreadSummaryContract,
    {},
    async (request, reply) => {
      const summary: Awaited<ReturnType<typeof context.db.aiAnalysisJobs.unreadSummaryForOwner>> =
        await context.db.aiAnalysisJobs.unreadSummaryForOwner(
          request.params.id,
          requirePrincipal(request).userId,
        );
      if (!summary)
        return reply.code(404).send(createApiError('AI_ANALYSIS_JOB_NOT_FOUND', 'Unread summary not found'));
      const { job, throughMessageId }: typeof summary = summary;
      const result: AiAnalysisJobResponse = publicAiAnalysisJob(job);
      result.throughMessageId = throughMessageId;
      if (job.content && job.status === 'succeeded') {
        const ids: Set<string> = new Set(
          messageReferenceSegments(job.content).flatMap((s) => (s.messageId ? [s.messageId] : [])),
        );
        result.citations = Array.from(ids, (messageId) => ({
          messageId,
          url: buildPublicMessageUrl(context.config.publicBaseUrl, {
            accountId: job.accountId,
            groupId: job.groupId,
            messageId,
          }),
        }));
      }
      return result;
    },
  );

  registerContractRoute<{ Body: AiConversationBody }>(app, aiSummaryContract, {}, async (request, reply) => {
    const resolved = await resolveRequestedLlmConfig(context, {
      profileId: request.body.profileId,
      model: request.body.model,
      reasoningEffort: request.body.reasoningEffort,
      params: request.body.params,
    });
    if (!resolved.ok) {
      return reply.code(resolved.statusCode).send(createApiError(resolved.code, resolved.error));
    }
    const ownerUserId: string = requirePrincipal(request).userId;
    const submission: AiAnalysisSubmissionResult = await submit({
      body: request.body,
      ownerUserId,
      kind: 'summary',
      profileId: request.body.profileId,
      model: request.body.model,
      reasoningEffort: request.body.reasoningEffort,
      params: request.body.params,
      context,
      llmConfig: resolved.config,
      startJob: (job: AiAnalysisJob): void => runtime.startJob(job),
    });
    if (!submission.ok) return reply.code(submission.error.statusCode).send(submission.error.body);
    return reply.code(202).send(publicAiAnalysisJob(submission.job, submission.reused));
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiAskContract, {}, async (request, reply) => {
    const question: string = request.body.question?.trim() ?? '';
    if (!question) return reply.code(400).send(createApiError('QUESTION_REQUIRED', 'question is required'));
    const resolved = await resolveRequestedLlmConfig(context, {
      profileId: request.body.profileId,
      model: request.body.model,
      reasoningEffort: request.body.reasoningEffort,
      params: request.body.params,
    });
    if (!resolved.ok) {
      return reply.code(resolved.statusCode).send(createApiError(resolved.code, resolved.error));
    }
    const ownerUserId: string = requirePrincipal(request).userId;
    const submission: AiAnalysisSubmissionResult = await submit({
      body: request.body,
      ownerUserId,
      kind: 'ask',
      question,
      profileId: request.body.profileId,
      model: request.body.model,
      reasoningEffort: request.body.reasoningEffort,
      params: request.body.params,
      context,
      llmConfig: resolved.config,
      startJob: (job: AiAnalysisJob): void => runtime.startJob(job),
    });
    if (!submission.ok) return reply.code(submission.error.statusCode).send(submission.error.body);
    return reply.code(202).send(publicAiAnalysisJob(submission.job, submission.reused));
  });

  registerContractRoute<{ Params: AiAnalysisJobParams }>(
    app,
    aiAnalysisJobContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const job: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(
        request.params.id,
        ownerUserId,
      );
      if (!job)
        return reply
          .code(404)
          .send(createApiError('AI_ANALYSIS_JOB_NOT_FOUND', 'The analysis job was not found'));
      if (!remote) await runtime.resumeJob(job);
      const updated: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(
        request.params.id,
        ownerUserId,
      );
      return publicAiAnalysisJob(updated ?? job);
    },
  );

  registerContractRoute<{ Querystring: AiHistoryQuery }>(
    app,
    listAiHistoryContract,
    {},
    async (request) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      return context.db.aiAnalysisJobs.listHistoryForOwner(ownerUserId, {
        accountId: request.query.accountId,
        groupId: request.query.groupId,
        kind: request.query.kind,
        status: request.query.status,
        q: request.query.q,
        limit: request.query.limit ?? 20,
        offset: request.query.offset ?? 0,
      });
    },
  );

  registerContractRoute<{ Params: AiAnalysisJobParams }>(
    app,
    getAiHistoryContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const detail = await context.db.aiAnalysisJobs.getHistoryDetailForOwner(
        request.params.id,
        ownerUserId,
      );
      if (!detail) {
        return reply
          .code(404)
          .send(createApiError('AI_ANALYSIS_JOB_NOT_FOUND', 'The analysis job was not found'));
      }
      return detail;
    },
  );

  registerContractRoute<{ Params: AiAnalysisJobParams }>(
    app,
    deleteAiHistoryContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const result: 'deleted' | 'not_found' | 'active' =
        await context.db.aiAnalysisJobs.deleteHistoryForOwner(request.params.id, ownerUserId);
      if (result === 'not_found') {
        return reply
          .code(404)
          .send(createApiError('AI_ANALYSIS_JOB_NOT_FOUND', 'The analysis job was not found'));
      }
      if (result === 'active') {
        return reply
          .code(409)
          .send(createApiError('AI_JOB_ACTIVE', 'Cannot delete a queued or running AI analysis job'));
      }
      return reply.code(204).send();
    },
  );

  registerContractRoute<{ Body: CreateAiSummaryScheduleBody }>(
    app,
    createAiSummaryScheduleContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const group: Awaited<ReturnType<typeof context.db.groups.getGroup>> = await context.db.groups.getGroup(
        request.body.accountId,
        request.body.groupId,
        ownerUserId,
      );
      if (!group) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'The group was not found'));
      const timezone: string = (request.body.timezone ?? context.config.timezone).trim();
      if (!isValidTimeZone(timezone)) {
        return reply
          .code(400)
          .send(createApiError('INVALID_TIMEZONE', 'timezone must be a valid IANA time zone'));
      }
      const time: string = request.body.time ?? DEFAULT_DAILY_SUMMARY_TIME;
      if (!isDailyTime(time)) {
        return reply
          .code(400)
          .send(createApiError('INVALID_SCHEDULE_TIME', 'time must be a daily HH:mm value'));
      }
      const prompt: string | null = request.body.prompt?.trim() || null;
      if (
        request.body.promptProfileId &&
        !(await context.db.aiPromptProfiles.getForOwner(request.body.promptProfileId, ownerUserId))
      ) {
        return reply
          .code(404)
          .send(createApiError('AI_PROMPT_PROFILE_NOT_FOUND', 'The prompt profile was not found'));
      }
      const now: number = await context.db.groups.currentEpoch();
      const schedule: AiSummarySchedule = await context.db.aiSummarySchedules.create({
        ownerUserId,
        accountId: group.accountId,
        groupId: group.groupId,
        timeZone: timezone,
        scheduledTime: time,
        prompt,
        promptProfileId: request.body.promptProfileId ?? null,
        nextRunDate: initialNextRunDate(now, timezone, time),
      });
      return reply.code(201).send(publicAiSummarySchedule(schedule));
    },
  );

  registerContractRoute<{ Querystring: AiSummaryScheduleQuery }>(
    app,
    listAiSummarySchedulesContract,
    {},
    async (request) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const schedules: AiSummarySchedule[] = await context.db.aiSummarySchedules.listForOwnerScope({
        ownerUserId,
        accountId: request.query.accountId,
        groupId: request.query.groupId,
      });
      return { schedules: schedules.map(publicAiSummarySchedule) };
    },
  );

  registerContractRoute<{ Params: AiSummaryScheduleParams; Body: UpdateAiSummaryScheduleBody }>(
    app,
    updateAiSummaryScheduleContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const existing: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(
        request.params.id,
        ownerUserId,
      );
      if (!existing)
        return reply
          .code(404)
          .send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      const timezone: string = (request.body.timezone ?? existing.timeZone).trim();
      if (!isValidTimeZone(timezone)) {
        return reply
          .code(400)
          .send(createApiError('INVALID_TIMEZONE', 'timezone must be a valid IANA time zone'));
      }
      const time: string = request.body.time ?? existing.scheduledTime;
      if (!isDailyTime(time)) {
        return reply
          .code(400)
          .send(createApiError('INVALID_SCHEDULE_TIME', 'time must be a daily HH:mm value'));
      }
      const timingChanged: boolean = timezone !== existing.timeZone || time !== existing.scheduledTime;
      const reenabled: boolean = request.body.enabled === true && !existing.enabled;
      const shouldResetNextRun: boolean = timingChanged || reenabled;
      const now: number = await context.db.groups.currentEpoch();
      const prompt: string | null | undefined = Object.hasOwn(request.body, 'prompt')
        ? request.body.prompt?.trim() || null
        : undefined;
      if (
        request.body.promptProfileId &&
        !(await context.db.aiPromptProfiles.getForOwner(request.body.promptProfileId, ownerUserId))
      ) {
        return reply
          .code(404)
          .send(createApiError('AI_PROMPT_PROFILE_NOT_FOUND', 'The prompt profile was not found'));
      }
      const updated: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.updateForOwner(
        existing.id,
        ownerUserId,
        {
          enabled: request.body.enabled,
          timeZone: timezone,
          scheduledTime: time,
          prompt,
          promptProfileId: Object.hasOwn(request.body, 'promptProfileId')
            ? (request.body.promptProfileId ?? null)
            : undefined,
          ...(shouldResetNextRun ? { nextRunDate: initialNextRunDate(now, timezone, time) } : {}),
        },
      );
      if (!updated)
        return reply
          .code(404)
          .send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      if (timingChanged || request.body.enabled === false)
        await context.db.aiSummarySchedules.cancelPendingRuns(existing.id, now);
      return publicAiSummarySchedule(updated);
    },
  );

  registerContractRoute<{ Params: AiSummaryScheduleParams }>(
    app,
    triggerAiSummaryScheduleContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const schedule: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(
        request.params.id,
        ownerUserId,
      );
      if (!schedule)
        return reply
          .code(404)
          .send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      if (!schedule.enabled) {
        return reply
          .code(409)
          .send(
            createApiError(
              'AI_SUMMARY_SCHEDULE_DISABLED',
              'Enable the summary schedule before triggering it manually',
            ),
          );
      }
      const now: number = await context.db.groups.currentEpoch();
      const run: Awaited<ReturnType<typeof context.db.aiSummarySchedules.triggerForOwner>> =
        await context.db.aiSummarySchedules.triggerForOwner(schedule.id, ownerUserId, now);
      if (!run) {
        return reply
          .code(409)
          .send(
            createApiError(
              'AI_SUMMARY_SCHEDULE_DISABLED',
              'Enable the summary schedule before triggering it manually',
            ),
          );
      }
      await scheduleScheduler.tick(now);
      const current: Awaited<ReturnType<typeof context.db.aiSummarySchedules.getRunForOwner>> =
        await context.db.aiSummarySchedules.getRunForOwner(run.id, ownerUserId);
      return reply.code(202).send(await publicAiSummaryScheduleRun(context, ownerUserId, current ?? run));
    },
  );

  registerContractRoute<{ Params: AiSummaryScheduleParams }>(
    app,
    deleteAiSummaryScheduleContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const deleted: boolean = await context.db.aiSummarySchedules.deleteForOwner(
        request.params.id,
        ownerUserId,
      );
      if (!deleted)
        return reply
          .code(404)
          .send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      return reply.code(204).send();
    },
  );

  registerContractRoute<{ Params: AiSummaryScheduleParams; Querystring: AiSummaryScheduleRunsQuery }>(
    app,
    listAiSummaryScheduleRunsContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const schedule: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(
        request.params.id,
        ownerUserId,
      );
      if (!schedule)
        return reply
          .code(404)
          .send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      const runs: Awaited<ReturnType<typeof context.db.aiSummarySchedules.listRunsForOwner>> =
        await context.db.aiSummarySchedules.listRunsForOwner(
          request.params.id,
          ownerUserId,
          request.query.limit ?? 10,
        );
      const jobs: AiAnalysisJob[] = await context.db.aiAnalysisJobs.getManyForOwner(
        runs.flatMap((run) => (run.jobId ? [run.jobId] : [])),
        ownerUserId,
      );
      const byId: Map<string, AiAnalysisJob> = new Map(jobs.map((job) => [job.id, job]));
      return {
        runs: await Promise.all(
          runs.map((run) => publicAiSummaryScheduleRun(context, ownerUserId, run, byId)),
        ),
      };
    },
  );
}
