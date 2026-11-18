import { Server, ServerCredentials } from '@grpc/grpc-js';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, resolve } from 'node:path';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { SemanticSearchService } from '../semantic-search/service.js';
import { createAuthRateLimiter } from '../auth/rate-limiter.js';
import { ConversationAnalysisRuntime } from '../ai-analysis/ai-analysis-runtime.js';
import { resolveLlmConfig } from '../ai-analysis/llm-settings.js';
import { submitAiAnalysisJob } from '../ai-analysis/ai-analysis-submission.js';
import { registerSubmission } from '../ai-analysis/rpc.js';
import { rootLogger } from '../logger.js';

// A SIGKILL leaves the Unix socket in the shared volume. Only reclaim the
// same inode after a connection probe confirms that its listener is gone.
async function removeStaleSocket(path: string): Promise<void> {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!entry) return;
  if (!entry.isSocket()) throw new Error('Analysis socket path is occupied');
  const stale = await new Promise<boolean>((done, fail) => {
    const probe = createConnection(path);
    probe.once('connect', () => { probe.destroy(); done(false); });
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') done(true);
      else if (error.code === 'ENOENT') done(false);
      else fail(error);
    });
  });
  if (stale && (await lstat(path)).ino === entry.ino) await unlink(path);
}

async function main() {
  const config = loadConfig();
  const db = await ChatDatabase.open(config.databaseUrl);
  const semanticSearch = new SemanticSearchService(db, config.semanticSearch);
  const authRateLimiter = await createAuthRateLimiter(config.redisUrl, config.redisConnectTimeoutMs);
  const context = { db, config, semanticSearch, authRateLimiter };
  const runtime = new ConversationAnalysisRuntime(context, { sendToolContext: { db } });
  const server = new Server();
  registerSubmission(server, async req => {
    if (!req.ownerUserId || !req.accountId || !req.groupId || !['ask', 'summary'].includes(req.kind) || (req.kind === 'ask' && !req.question?.trim())) {
      return { statusCode: 400, code: 'INVALID_ANALYSIS_REQUEST', error: 'Incomplete analysis request' };
    }
    const result = await submitAiAnalysisJob({
      ...req, allowSend: req.allowSend === true, body: { accountId: req.accountId, groupId: req.groupId, from: req.from, to: req.to, question: req.question },
      context, llmConfig: await resolveLlmConfig(context), startJob: job => runtime.startJob(job),
    });
    return result.ok ? { jobId: result.job.id, reused: result.reused } : { statusCode: result.error.statusCode, code: result.error.body.code, error: result.error.body.error };
  });
  const socket = resolve(process.env.AI_ANALYSIS_SOCKET || './data/analysis-rpc/service.sock');
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
  await removeStaleSocket(socket);
  await new Promise<void>((ok, fail) => server.bindAsync('unix:' + socket, ServerCredentials.createInsecure(), err => err ? fail(err) : ok()));
  await chmod(socket, 0o600);
  runtime.start();
  rootLogger.info('analysis worker ready');
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await new Promise<void>(done => server.tryShutdown(() => done()));
    await runtime.close();
    await semanticSearch.close();
    await authRateLimiter.close();
    await db.close();
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}
void main().catch(() => { rootLogger.error('analysis worker startup failed'); process.exit(1); });
