import * as grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { resolve } from 'node:path';
import type { SubmitAiAnalysisJobOptions, AiAnalysisSubmissionResult } from './ai-analysis-submission.js';
import { createApiError } from '../viewer/contracts/common.js';

export interface Submission {
  ownerUserId: string;
  kind: 'ask' | 'summary';
  accountId: string;
  groupId: string;
  from: string;
  to: string;
  question?: string;
  timeZone?: string;
  summaryPrompt?: string | null;
  promptProfileId?: string | null;
  promptProfileVersion?: number | null;
  promptProfileName?: string | null;
  scheduleRunId?: string;
  allowSend?: boolean;
  profileId?: string;
  model?: string;
  reasoningEffort?: string;
  paramsJson?: string;
}
export interface SubmissionReply {
  jobId?: string;
  reused?: boolean;
  statusCode?: number;
  code?: string;
  error?: string;
}
const method = '/weibogroup.analysis.Analysis/Submit' satisfies string;
function definition(): grpc.MethodDefinition<Submission, SubmissionReply> {
  const pkg: ReturnType<typeof loadSync> = loadSync(resolve('rpc/analysis.proto'));
  return (pkg['weibogroup.analysis.Analysis'] as grpc.ServiceDefinition).Submit as grpc.MethodDefinition<
    Submission,
    SubmissionReply
  >;
}
export function analysisClient(socket: string) {
  const client: grpc.Client = new grpc.Client('unix:' + resolve(socket), grpc.credentials.createInsecure());
  const rpc: grpc.MethodDefinition<Submission, SubmissionReply> = definition();
  return {
    close: () => client.close(),
    async submit(opts: SubmitAiAnalysisJobOptions): Promise<AiAnalysisSubmissionResult> {
      const {
        body,
        ownerUserId,
        kind,
        timeZone,
        summaryPrompt,
        promptProfileId,
        promptProfileVersion,
        promptProfileName,
        scheduleRunId,
      }: SubmitAiAnalysisJobOptions = opts;
      const profileId: string = (opts.profileId ?? body.profileId ?? '').trim();
      const model: string = (opts.model ?? body.model ?? '').trim();
      const reasoningEffort: string = (opts.reasoningEffort ?? body.reasoningEffort ?? '').trim();
      const rawParams = opts.params ?? body.params;
      const normalizedParams: Record<string, number> = {};
      if (typeof rawParams?.temperature === 'number' && Number.isFinite(rawParams.temperature)) {
        normalizedParams.temperature = rawParams.temperature;
      }
      if (typeof rawParams?.maxTokens === 'number' && Number.isFinite(rawParams.maxTokens)) {
        normalizedParams.maxTokens = Math.floor(rawParams.maxTokens);
      }
      const paramsJson: string =
        Object.keys(normalizedParams).length > 0 ? JSON.stringify(normalizedParams) : '';
      const request = {
        accountId: body.accountId,
        groupId: body.groupId,
        from: body.from,
        to: body.to,
        ownerUserId,
        kind,
        question: opts.question ?? body.question,
        timeZone,
        summaryPrompt,
        promptProfileId,
        promptProfileVersion,
        promptProfileName,
        scheduleRunId,
        allowSend: opts.allowSend !== false,
        ...(profileId ? { profileId } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(paramsJson ? { paramsJson } : {}),
      } satisfies Submission;
      const reply = await new Promise<SubmissionReply>((resolveReply) => {
        client.makeUnaryRequest(
          method,
          rpc.requestSerialize,
          rpc.responseDeserialize,
          request,
          { deadline: Date.now() + 30_000 },
          (err, value) => {
            resolveReply(
              err || !value
                ? { statusCode: 503, code: 'AI_SERVICE_UNAVAILABLE', error: 'Analysis service unavailable' }
                : value,
            );
          },
        );
      });
      if (!reply.jobId)
        return {
          ok: false,
          error: {
            statusCode: reply.statusCode || 503,
            body: createApiError(reply.code || 'AI_SERVICE_UNAVAILABLE', reply.error || 'Submission failed'),
          },
        };
      const job: Awaited<ReturnType<typeof opts.context.db.aiAnalysisJobs.getForOwner>> =
        await opts.context.db.aiAnalysisJobs.getForOwner(reply.jobId, ownerUserId);
      if (!job) throw new Error('Submitted job is missing');
      return { ok: true, job, reused: Boolean(reply.reused) };
    },
  };
}
