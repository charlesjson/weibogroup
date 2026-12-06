import { randomUUID } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { rootLogger } from '../../logger.js';
import type { ExportJobArtifact } from '../../exports/message-format.js';
import type { ExportJob } from '../../exports/types.js';

export const EXPORT_RETENTION_MS: number = 7 * 24 * 60 * 60 * 1000;
const MAX_PENDING_JOBS = 5 satisfies number;
const MAX_JOBS_PER_OWNER = 30 satisfies number;
const MAX_SAVED_JOBS = 200 satisfies number;
const MAX_ARTIFACT_BYTES: number = 512 * 1024 * 1024;

interface StoredJob extends ExportJob {
  ownerUserId: string;
  realtimeTransitions?: Array<{ status: ExportJob['status']; at: number }>;
}
export class ExportQueueFullError extends Error {
  readonly statusCode = 429 satisfies number;
  readonly code = 'EXPORT_QUEUE_FULL' satisfies string;
}

export class ExportJobs {
  private readonly jobs = new Map<string, StoredJob>();
  private readonly pending = new Map<
    string,
    (signal: AbortSignal, outputPath: string) => Promise<ExportJobArtifact>
  >();
  private readonly ready: Promise<void>;
  private running: boolean = false;
  private activeDrain: Promise<void> | null = null;
  private stopped: boolean = false;
  private controller: AbortController | null = null;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(
    private readonly directory: string,
    private readonly onSaved?: (owner: string, job: ExportJob) => void,
  ) {
    this.ready = this.load();
    this.cleanupTimer = setInterval(
      () => {
        void this.cleanup().catch((error: unknown) => {
          rootLogger.warn({ err: error }, 'export cleanup failed');
        });
      },
      60 * 60 * 1000,
    );
    this.cleanupTimer.unref();
  }

  private metadataPath(id: string): string {
    return join(this.directory, `${id}.json`);
  }
  private artifactPath(id: string): string {
    return join(this.directory, `${id}.bin`);
  }

  private async save(job: StoredJob): Promise<void> {
    const transitions = Array.isArray(job.realtimeTransitions) ? job.realtimeTransitions.slice(-31) : [];
    if (transitions.at(-1)?.status !== job.status) transitions.push({ status: job.status, at: Date.now() });
    const temporary: string = join(this.directory, `${job.id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ ...job, realtimeTransitions: transitions }), {
        mode: 0o600,
      });
      await rename(temporary, this.metadataPath(job.id));
      job.realtimeTransitions = transitions;
      this.onSaved?.(job.ownerUserId, this.publicJob(job));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async load(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const names: string[] = await readdir(this.directory);
    for (const name of names) {
      if (!/^[0-9a-f-]{36}\.json$/u.test(name)) continue;
      try {
        const job = JSON.parse(await readFile(join(this.directory, name), 'utf8')) as StoredJob;
        if (job.id + '.json' !== name || typeof job.ownerUserId !== 'string') continue;
        if (job.status === 'queued' || job.status === 'running') {
          job.status = 'failed';
          job.errorCode = 'EXPORT_INTERRUPTED';
          job.finishedAt = Date.now();
          job.expiresAt = job.finishedAt + EXPORT_RETENTION_MS;
          await this.save(job);
        } else if (job.status === 'ready') {
          try {
            await stat(this.artifactPath(job.id));
          } catch {
            job.status = 'failed';
            job.errorCode = 'EXPORT_FILE_MISSING';
            await this.save(job);
          }
        }
        this.jobs.set(job.id, job);
      } catch (error: unknown) {
        rootLogger.warn({ name, err: error }, 'could not restore export job');
      }
    }
    await this.cleanup();
  }

  async submit(
    ownerUserId: string,
    input: Pick<ExportJob, 'kind' | 'accountId' | 'groupId' | 'format'>,
    render: (signal: AbortSignal, outputPath: string) => Promise<ExportJobArtifact>,
  ): Promise<ExportJob> {
    await this.ready;
    if (this.stopped) throw new ExportQueueFullError('Export service is stopping');
    if (
      [...this.jobs.values()].filter((job) => job.status === 'queued' || job.status === 'running').length >=
        MAX_PENDING_JOBS + 1 ||
      this.jobs.size >= MAX_SAVED_JOBS ||
      [...this.jobs.values()].filter((job) => job.ownerUserId === ownerUserId).length >= MAX_JOBS_PER_OWNER
    ) {
      throw new ExportQueueFullError('Export queue is full');
    }
    const job: StoredJob = {
      ...input,
      id: randomUUID(),
      ownerUserId,
      status: 'queued',
      createdAt: Date.now(),
      finishedAt: null,
      expiresAt: null,
      filename: null,
      contentType: null,
      size: null,
      errorCode: null,
    };
    this.jobs.set(job.id, job);
    try {
      await this.save(job);
    } catch (error: unknown) {
      this.jobs.delete(job.id);
      throw error;
    }
    this.pending.set(job.id, render);
    if (!this.running) this.activeDrain = this.drain();
    return this.publicJob(job);
  }

  private async drain(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      while (!this.stopped && this.pending.size) {
        const [id, render]: [
          string,
          (signal: AbortSignal, outputPath: string) => Promise<ExportJobArtifact>,
        ] = this.pending.entries().next().value!;
        this.pending.delete(id);
        const job: StoredJob = this.jobs.get(id)!;
        job.status = 'running';
        this.controller = new AbortController();
        try {
          await this.save(job);
          this.controller.signal.throwIfAborted();
          const targetPath: string = this.artifactPath(id);
          const artifact: ExportJobArtifact = await render(this.controller.signal, targetPath);
          this.controller.signal.throwIfAborted();
          let size: number;
          if ('filePath' in artifact) {
            const info: Stats = await stat(artifact.filePath);
            if (info.size > MAX_ARTIFACT_BYTES) throw new Error('Export artifact too large');
            if (artifact.filePath !== targetPath) {
              await rename(artifact.filePath, targetPath);
            }
            size = info.size;
          } else {
            const body: Buffer<ArrayBufferLike> =
              typeof artifact.body === 'string' ? Buffer.from(artifact.body) : artifact.body;
            if (body.length > MAX_ARTIFACT_BYTES) throw new Error('Export artifact too large');
            await writeFile(targetPath, body, { mode: 0o600 });
            size = body.length;
          }
          job.filename = artifact.filename;
          job.contentType = artifact.contentType;
          job.size = size;
          job.result = artifact.result;
          job.status = 'ready';
          job.errorCode = null;
        } catch (error: unknown) {
          await rm(this.artifactPath(id), { force: true }).catch(() => undefined);
          job.status = 'failed';
          job.errorCode =
            error instanceof Error && error.message === 'NO_MESSAGES' ? 'NO_MESSAGES' : 'EXPORT_FAILED';
          rootLogger.warn({ id, err: error }, 'export job failed');
        } finally {
          job.finishedAt = Date.now();
          job.expiresAt = job.finishedAt + EXPORT_RETENTION_MS;
          await this.save(job).catch((error: unknown) =>
            rootLogger.error({ id, err: error }, 'export job metadata save failed'),
          );
          this.controller = null;
        }
      }
    } finally {
      this.running = false;
    }
  }

  private publicJob(job: StoredJob): ExportJob {
    const { ownerUserId: _ownerUserId, realtimeTransitions: _transitions, ...result }: StoredJob = job;
    return result;
  }

  async list(ownerUserId: string): Promise<ExportJob[]> {
    await this.ready;
    return [...this.jobs.values()]
      .filter(
        (job) => job.ownerUserId === ownerUserId && (job.expiresAt === null || job.expiresAt > Date.now()),
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((job) => this.publicJob(job));
  }

  async get(id: string, ownerUserId: string): Promise<ExportJob | null> {
    await this.ready;
    const job: StoredJob | undefined = this.jobs.get(id);
    return job?.ownerUserId === ownerUserId && (job.expiresAt === null || job.expiresAt > Date.now())
      ? this.publicJob(job)
      : null;
  }

  async open(
    id: string,
    ownerUserId: string,
  ): Promise<{ job: ExportJob; stream: ReturnType<typeof createReadStream> } | null> {
    const job: ExportJob | null = await this.get(id, ownerUserId);
    if (!job || job.status !== 'ready') return null;
    try {
      await stat(this.artifactPath(id));
      return { job, stream: createReadStream(this.artifactPath(id)) };
    } catch {
      return null;
    }
  }

  async cleanup(now = Date.now()): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const job of this.jobs.values()) {
      if (job.expiresAt === null || job.expiresAt > now) continue;
      this.jobs.delete(job.id);
      await Promise.all([
        rm(this.metadataPath(job.id), { force: true }),
        rm(this.artifactPath(job.id), { force: true }),
      ]);
    }
    // A crash can leave temporary or unreferenced binary files behind.
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith('.tmp') && !(name.endsWith('.bin') && !this.jobs.has(name.slice(0, -4)))) continue;
      const path: string = join(this.directory, name);
      if ((await stat(path)).mtimeMs < now - 60 * 60 * 1000) await rm(path, { force: true });
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearInterval(this.cleanupTimer);
    this.controller?.abort(new Error('Export service is stopping'));
    await this.activeDrain;
  }
}
