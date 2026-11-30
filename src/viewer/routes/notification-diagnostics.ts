import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { registerContractRoute, type RouteContract } from '../contracts/common.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import {
  listNotificationChannelsContract,
  getNotificationStatsContract,
  listNotificationPushJobsContract,
  type NotificationQuery,
} from '../contracts/notification-diagnostics.js';
import { NotificationDiagnostics } from '../services/notification-diagnostics.js';
import { requirePrincipal } from '../user-auth.js';

export function registerNotificationDiagnosticRoutes(app: FastifyInstance, context: ViewerContext): void {
  const service: NotificationDiagnostics = new NotificationDiagnostics(context.db);
  const external = (
    contract: Parameters<typeof resolveQueryRouteContract>[1],
  ): Omit<RouteContract, 'path'> & { readonly path: string } =>
    resolveQueryRouteContract('external', contract);
  registerContractRoute<{ Querystring: NotificationQuery }>(
    app,
    external(listNotificationChannelsContract),
    {},
    async (request) => service.channels(requirePrincipal(request).userId, request.query),
  );
  registerContractRoute<{ Querystring: NotificationQuery }>(
    app,
    external(getNotificationStatsContract),
    {},
    async (request) => service.stats(requirePrincipal(request).userId, request.query),
  );
  registerContractRoute<{ Querystring: NotificationQuery }>(
    app,
    external(listNotificationPushJobsContract),
    {},
    async (request) => service.jobs(requirePrincipal(request).userId, request.query),
  );
}
