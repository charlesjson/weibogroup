import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import type { AdminExportQuery, AdminUserExportQuery } from '../contracts/admin.js';
import { registerContractRoute } from '../contracts/common.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import {
  createMessageExportContract,
  createUserExportContract,
  listExportJobsContract,
  getExportJobContract,
  downloadExportFileContract,
  type ExportJobParams,
} from '../contracts/exports.js';
import { requirePrincipal } from '../user-auth.js';
import { getExportService } from '../services/export-service.js';
import { sendExportDownload } from '../services/export-download.js';

export function registerAiExportRoutes(app: FastifyInstance, context: ViewerContext): void {
  const service: ReturnType<typeof getExportService> = getExportService(context);
  registerContractRoute<{ Body: AdminExportQuery }>(
    app,
    resolveQueryRouteContract('external', createMessageExportContract),
    {},
    async (request, reply) =>
      reply
        .code(202)
        .send({ job: await service.createMessages(requirePrincipal(request).userId, request.body) }),
  );
  registerContractRoute<{ Body: AdminUserExportQuery }>(
    app,
    resolveQueryRouteContract('external', createUserExportContract),
    {},
    async (request, reply) =>
      reply.code(202).send({ job: await service.createUser(requirePrincipal(request).userId, request.body) }),
  );
  registerContractRoute(
    app,
    resolveQueryRouteContract('external', listExportJobsContract),
    {},
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      return { jobs: await service.list(requirePrincipal(request).userId) };
    },
  );
  registerContractRoute<{ Params: ExportJobParams }>(
    app,
    resolveQueryRouteContract('external', getExportJobContract),
    {},
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const job: Awaited<ReturnType<typeof service.get>> = await service.get(
        request.params.id,
        requirePrincipal(request).userId,
      );
      if (!job)
        return reply.code(404).send({ code: 'EXPORT_NOT_FOUND', error: 'Export not found or expired' });
      return { job };
    },
  );
  registerContractRoute<{ Params: ExportJobParams }>(
    app,
    resolveQueryRouteContract('external', downloadExportFileContract),
    {},
    async (request, reply) => {
      const owner: string = requirePrincipal(request).userId;
      const job: Awaited<ReturnType<typeof service.get>> = await service.get(request.params.id, owner);
      if (!job)
        return reply.code(404).send({ code: 'EXPORT_NOT_FOUND', error: 'Export not found or expired' });
      if (job.status !== 'ready')
        return reply.code(409).send({ code: 'EXPORT_NOT_READY', error: 'The export file is not ready' });
      const file: Awaited<ReturnType<typeof service.open>> = await service.open(job.id, owner);
      if (!file)
        return reply.code(404).send({ code: 'EXPORT_NOT_FOUND', error: 'Export file is unavailable' });
      return sendExportDownload(
        reply,
        { filename: job.filename!, contentType: job.contentType!, body: file.stream },
        { 'content-length': job.size! },
      );
    },
  );
}
