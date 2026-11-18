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
}
export interface SubmissionReply {
  jobId?: string;
  reused?: boolean;
  statusCode?: number;
  code?: string;
  error?: string;
}
const method = '/weibogroup.analysis.Analysis/Submit';
function definition(): grpc.MethodDefinition<Submission, SubmissionReply> {
  const pkg = loadSync(resolve('rpc/analysis.proto'));
  return (pkg['weibogroup.analysis.Analysis'] as grpc.ServiceDefinition).Submit as grpc.MethodDefinition<
    Submission,
    SubmissionReply
  >;
}
export function registerSubmission(
  server: grpc.Server,
  submit: (req: Submission) => Promise<SubmissionReply>,
): void {
  server.addService(
    { Submit: definition() },
    {
      Submit(
        call: grpc.ServerUnaryCall<Submission, SubmissionReply>,
        callback: grpc.sendUnaryData<SubmissionReply>,
      ) {
        submit(call.request).then(
          (result) => callback(null, result),
          () => callback({ code: grpc.status.INTERNAL, message: 'Analysis submission failed' }),
        );
      },
    },
  );
}
export function analysisClient(socket: string) {
  const client = new grpc.Client('unix:' + resolve(socket), grpc.credentials.createInsecure());
  const rpc = definition();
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
      } = opts;
      const request = {
        ...body,
        ownerUserId,
        kind,
        question: opts.question,
        timeZone,
        summaryPrompt,
        promptProfileId,
        promptProfileVersion,
        promptProfileName,
        scheduleRunId,
        allowSend: opts.allowSend !== false,
      };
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
      const job = await opts.context.db.aiAnalysisJobs.getForOwner(reply.jobId, ownerUserId);
      if (!job) throw new Error('Submitted job is missing');
      return { ok: true, job, reused: Boolean(reply.reused) };
    },
  };
}
