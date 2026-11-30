import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { registerContractRoute, type RouteContract } from '../contracts/common.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import {
  listNotificationTargetsContract,
  listMonitorRulesContract,
  getMonitorRuleContract,
  createMonitorRuleContract,
  updateMonitorRuleContract,
  deleteMonitorRuleContract,
  listMonitorRuleHitsContract,
  listMonitorRulePushJobsContract,
  type MonitorIdParams,
  type MonitorListQuery,
  type MonitorPageQuery,
  type MonitorCreateBody,
  type MonitorPatchBody,
} from '../contracts/monitor.js';
import { MonitorService } from '../services/monitor.js';
import { requirePrincipal } from '../user-auth.js';

/** HTTP adaptation only: contracts validate input, MonitorService owns scoped operations. */
export function registerMonitorRoutes(app: FastifyInstance, context: ViewerContext): void {
  const service: MonitorService = new MonitorService(context.db);
  const external = (
    contract: Parameters<typeof resolveQueryRouteContract>[1],
  ): Omit<RouteContract, 'path'> & { readonly path: string } =>
    resolveQueryRouteContract('external', contract);

  registerContractRoute<{ Querystring: MonitorListQuery }>(
    app,
    external(listNotificationTargetsContract),
    {},
    async (request) => service.listTargets(requirePrincipal(request).userId, request.query),
  );
  registerContractRoute<{ Querystring: MonitorListQuery }>(
    app,
    external(listMonitorRulesContract),
    {},
    async (request) => service.listRules(requirePrincipal(request).userId, request.query),
  );
  registerContractRoute<{ Params: MonitorIdParams }>(
    app,
    external(getMonitorRuleContract),
    {},
    async (request) => ({
      rule: await service.get(Number(request.params.id), requirePrincipal(request).userId),
    }),
  );
  registerContractRoute<{ Body: MonitorCreateBody }>(
    app,
    external(createMonitorRuleContract),
    {},
    async (request, reply) =>
      reply.code(201).send({ rule: await service.create(requirePrincipal(request).userId, request.body) }),
  );
  registerContractRoute<{ Params: MonitorIdParams; Body: MonitorPatchBody }>(
    app,
    external(updateMonitorRuleContract),
    {},
    async (request) => ({
      rule: await service.update(Number(request.params.id), requirePrincipal(request).userId, request.body),
    }),
  );
  registerContractRoute<{ Params: MonitorIdParams }>(
    app,
    external(deleteMonitorRuleContract),
    {},
    async (request) => service.delete(Number(request.params.id), requirePrincipal(request).userId),
  );
  registerContractRoute<{ Params: MonitorIdParams; Querystring: MonitorPageQuery }>(
    app,
    external(listMonitorRuleHitsContract),
    {},
    async (request) =>
      service.listHits(Number(request.params.id), requirePrincipal(request).userId, request.query),
  );
  registerContractRoute<{ Params: MonitorIdParams; Querystring: MonitorPageQuery }>(
    app,
    external(listMonitorRulePushJobsContract),
    {},
    async (request) =>
      service.listPushJobs(Number(request.params.id), requirePrincipal(request).userId, request.query),
  );
}
