import type { FastifyInstance } from 'fastify';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import type { AiSummarySchedule } from '../../db/repo/ai-summary-schedules.js';
import {
  DEFAULT_DAILY_SUMMARY_TIME,
  initialNextRunDate,
  isDailyTime,
  isValidTimeZone,
} from '../../ai-summary-schedules/time.js';
import { submitAiAnalysisJob, type AiAnalysisSubmissionResult } from '../services/ai-analysis-submission.js';
import { AiSummaryScheduleScheduler } from '../services/ai-summary-scheduler.js';
import {
  loadAiConversation,
  type LoadedAiConversation as LoadedConversation,
} from '../services/ai-analysis-conversation.js';
import {
  ConversationAnalysisRuntime,
  resolveLlmConfig,
  type ResolvedLlmConfig,
} from '../services/ai-analysis-runtime.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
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
  type AiSummaryScheduleResponse,
  type AiSummaryScheduleQuery,
  type AiSummaryScheduleParams,
  type AiSummaryScheduleRunResponse,
  type AiSummaryScheduleRunsQuery,
  type CreateAiSummaryScheduleBody,
  type UpdateAiSummaryScheduleBody,
  createAiSummaryScheduleContract,
  deleteAiSummaryScheduleContract,
  listAiSummaryScheduleRunsContract,
  listAiSummarySchedulesContract,
  triggerAiSummaryScheduleContract,
  updateAiSummaryScheduleContract,
} from '../contracts/ai.js';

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
    model: job.model,
    content: job.content,
    errorCode: job.errorCode,
    error: job.error,
  };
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
    nextRunDate: schedule.nextRunDate,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
  };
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
): Promise<AiSummaryScheduleRunResponse> {
  const job: AiAnalysisJob | undefined = run.jobId
    ? await context.db.aiAnalysisJobs.getForOwner(run.jobId, ownerUserId)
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
  const runtime = new ConversationAnalysisRuntime(context, { sendToolContext: context });
  runtime.start();
  const scheduleScheduler = new AiSummaryScheduleScheduler({
    db: context.db,
    submit: async (schedule: AiSummarySchedule, summaryDate: string) => {
      const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
      const submission: AiAnalysisSubmissionResult = await submitAiAnalysisJob({
        body: {
          accountId: schedule.accountId,
          groupId: schedule.groupId,
          from: summaryDate,
          to: summaryDate,
        },
        ownerUserId: schedule.ownerUserId,
        kind: 'summary',
        summaryPrompt: schedule.prompt,
        timeZone: schedule.timeZone,
        context,
        llmConfig,
        startJob: (job: AiAnalysisJob): void => runtime.startJob(job),
      });
      if (submission.ok) {
        await context.db.aiPublications.subscribeOwnerTelegramInboxes(submission.job.id, schedule.ownerUserId);
        return { kind: 'submitted' as const, jobId: submission.job.id };
      }
      if (submission.error.body.code === 'NO_MESSAGES') {
        return { kind: 'skipped' as const, error: submission.error.body.error };
      }
      return {
        kind: 'deferred' as const,
        error: submission.error.body.error,
        delaySeconds: submission.error.body.code === 'AI_RATE_LIMITED' || submission.error.body.code === 'AI_QUEUE_LIMITED'
          ? 60
          : 300,
      };
    },
    resumeSubmittedJob: async (jobId: string, ownerUserId: string, now: number): Promise<void> => {
      const job: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(jobId, ownerUserId);
      if (job) await runtime.resumeJob(job, now);
    },
  });
  scheduleScheduler.start();
  app.addHook('onClose', async (): Promise<void> => {
    scheduleScheduler.stop();
    await runtime.close();
  });
  registerContractRoute<{ Body: AiConversationBody }>(app, aiContextContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const loaded: LoadedConversation | { error: { statusCode: number; body: { code: string; error: string } } } =
      await loadAiConversation(request.body, context, ownerUserId);
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const response: AiContextResponse = {
      enabled: llmConfig.enabled,
      provider: llmConfig.provider,
      baseUrl: llmConfig.baseUrl,
      configured: llmConfig.configured,
      model: llmConfig.model,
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

  registerContractRoute<{ Body: AiConversationBody }>(app, aiSummaryContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const ownerUserId: string = requirePrincipal(request).userId;
    const submission = await submitAiAnalysisJob({
      body: request.body,
      ownerUserId,
      kind: 'summary',
      context,
      llmConfig,
      startJob: (job: AiAnalysisJob): void => runtime.startJob(job),
    });
    if (!submission.ok) return reply.code(submission.error.statusCode).send(submission.error.body);
    return reply.code(202).send(publicAiAnalysisJob(submission.job, submission.reused));
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiAskContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const question: string = request.body.question?.trim() ?? '';
    if (!question) return reply.code(400).send(createApiError('QUESTION_REQUIRED', 'question is required'));
    const ownerUserId: string = requirePrincipal(request).userId;
    const submission = await submitAiAnalysisJob({
      body: request.body,
      ownerUserId,
      kind: 'ask',
      question,
      context,
      llmConfig,
      startJob: (job: AiAnalysisJob): void => runtime.startJob(job),
    });
    if (!submission.ok) return reply.code(submission.error.statusCode).send(submission.error.body);
    return reply.code(202).send(publicAiAnalysisJob(submission.job, submission.reused));
  });

  registerContractRoute<{ Params: AiAnalysisJobParams }>(app, aiAnalysisJobContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const job: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(request.params.id, ownerUserId);
    if (!job) return reply.code(404).send(createApiError('AI_ANALYSIS_JOB_NOT_FOUND', 'The analysis job was not found'));
    await runtime.resumeJob(job);
    const updated: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(request.params.id, ownerUserId);
    return publicAiAnalysisJob(updated ?? job);
  });

  registerContractRoute<{ Body: CreateAiSummaryScheduleBody }>(app, createAiSummaryScheduleContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const group = await context.db.groups.getGroup(request.body.accountId, request.body.groupId, ownerUserId);
    if (!group) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'The group was not found'));
    const timezone: string = (request.body.timezone ?? context.config.timezone).trim();
    if (!isValidTimeZone(timezone)) {
      return reply.code(400).send(createApiError('INVALID_TIMEZONE', 'timezone must be a valid IANA time zone'));
    }
    const time: string = request.body.time ?? DEFAULT_DAILY_SUMMARY_TIME;
    if (!isDailyTime(time)) {
      return reply.code(400).send(createApiError('INVALID_SCHEDULE_TIME', 'time must be a daily HH:mm value'));
    }
    const prompt: string | null = request.body.prompt?.trim() || null;
    const now: number = await context.db.groups.currentEpoch();
    const schedule = await context.db.aiSummarySchedules.create({
      ownerUserId,
      accountId: group.accountId,
      groupId: group.groupId,
      timeZone: timezone,
      scheduledTime: time,
      prompt,
      nextRunDate: initialNextRunDate(now, timezone, time),
    });
    return reply.code(201).send(publicAiSummarySchedule(schedule));
  });

  registerContractRoute<{ Querystring: AiSummaryScheduleQuery }>(app, listAiSummarySchedulesContract, {}, async (request) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const schedules = await context.db.aiSummarySchedules.listForOwnerScope({
      ownerUserId,
      accountId: request.query.accountId,
      groupId: request.query.groupId,
    });
    return { schedules: schedules.map(publicAiSummarySchedule) };
  });

  registerContractRoute<{ Params: AiSummaryScheduleParams; Body: UpdateAiSummaryScheduleBody }>(
    app,
    updateAiSummaryScheduleContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const existing: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(request.params.id, ownerUserId);
      if (!existing) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      const timezone: string = (request.body.timezone ?? existing.timeZone).trim();
      if (!isValidTimeZone(timezone)) {
        return reply.code(400).send(createApiError('INVALID_TIMEZONE', 'timezone must be a valid IANA time zone'));
      }
      const time: string = request.body.time ?? existing.scheduledTime;
      if (!isDailyTime(time)) {
        return reply.code(400).send(createApiError('INVALID_SCHEDULE_TIME', 'time must be a daily HH:mm value'));
      }
      const timingChanged: boolean = timezone !== existing.timeZone || time !== existing.scheduledTime;
      const reenabled: boolean = request.body.enabled === true && !existing.enabled;
      const shouldResetNextRun: boolean = timingChanged || reenabled;
      const now: number = await context.db.groups.currentEpoch();
      const prompt: string | null | undefined = Object.hasOwn(request.body, 'prompt')
        ? request.body.prompt?.trim() || null
        : undefined;
      const updated: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.updateForOwner(
        existing.id,
        ownerUserId,
        {
          enabled: request.body.enabled,
          timeZone: timezone,
          scheduledTime: time,
          prompt,
          ...(shouldResetNextRun ? { nextRunDate: initialNextRunDate(now, timezone, time) } : {}),
        },
      );
      if (!updated) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      if (timingChanged || request.body.enabled === false) await context.db.aiSummarySchedules.cancelPendingRuns(existing.id, now);
      return publicAiSummarySchedule(updated);
    },
  );

  registerContractRoute<{ Params: AiSummaryScheduleParams }>(app, triggerAiSummaryScheduleContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const schedule: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(request.params.id, ownerUserId);
    if (!schedule) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
    if (!schedule.enabled) {
      return reply.code(409).send(createApiError('AI_SUMMARY_SCHEDULE_DISABLED', 'Enable the summary schedule before triggering it manually'));
    }
    const now: number = await context.db.groups.currentEpoch();
    const run = await context.db.aiSummarySchedules.triggerForOwner(schedule.id, ownerUserId, now);
    if (!run) {
      return reply.code(409).send(createApiError('AI_SUMMARY_SCHEDULE_DISABLED', 'Enable the summary schedule before triggering it manually'));
    }
    await scheduleScheduler.tick(now);
    const current = await context.db.aiSummarySchedules.getRunForOwner(run.id, ownerUserId);
    return reply.code(202).send(await publicAiSummaryScheduleRun(context, ownerUserId, current ?? run));
  });

  registerContractRoute<{ Params: AiSummaryScheduleParams }>(app, deleteAiSummaryScheduleContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const deleted: boolean = await context.db.aiSummarySchedules.deleteForOwner(request.params.id, ownerUserId);
    if (!deleted) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
    return reply.code(204).send();
  });

  registerContractRoute<{ Params: AiSummaryScheduleParams; Querystring: AiSummaryScheduleRunsQuery }>(
    app,
    listAiSummaryScheduleRunsContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const schedule: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(request.params.id, ownerUserId);
      if (!schedule) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      const runs = await context.db.aiSummarySchedules.listRunsForOwner(request.params.id, ownerUserId, request.query.limit ?? 10);
      return { runs: await Promise.all(runs.map((run) => publicAiSummaryScheduleRun(context, ownerUserId, run))) };
    },
  );
}
