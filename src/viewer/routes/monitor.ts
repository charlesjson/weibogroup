import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { registerContractRoute } from '../contracts/common.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import { listNotificationTargetsContract, listMonitorRulesContract, getMonitorRuleContract, createMonitorRuleContract, updateMonitorRuleContract, deleteMonitorRuleContract, listMonitorRuleHitsContract, listMonitorRulePushJobsContract, type MonitorIdParams, type MonitorListQuery, type MonitorPageQuery, type MonitorCreateBody, type MonitorPatchBody } from '../contracts/monitor.js';
import { MonitorService, monitorPage } from '../services/monitor.js';
import { requirePrincipal } from '../user-auth.js';

export function registerMonitorRoutes(app: FastifyInstance, context: ViewerContext): void {
  const service = new MonitorService(context.db);
  const external = (contract: Parameters<typeof resolveQueryRouteContract>[1]) => resolveQueryRouteContract('external', contract);
  registerContractRoute<{ Querystring: MonitorListQuery }>(app, external(listNotificationTargetsContract), {}, async request => {
    const { limit = 20, offset = 0, platform, q, enabled } = request.query;
    const rows = await context.db.targets.listTargets({ ownerUserId: requirePrincipal(request).userId, platform, q,
      enabled: enabled === undefined ? undefined : enabled === '1', limit: limit + 1, offset });
    const page = monitorPage(rows, limit, offset);
    return { targets: page.rows, pagination: page.pagination };
  });
  registerContractRoute<{ Querystring: MonitorListQuery }>(app, external(listMonitorRulesContract), {}, async request => {
    const { limit = 20, offset = 0, platform, q, enabled } = request.query;
    const rows = await context.db.rules.listRules({ ownerUserId: requirePrincipal(request).userId, platform, q,
      enabled: enabled === undefined ? undefined : enabled === '1', limit: limit + 1, offset });
    const page = monitorPage(rows, limit, offset);
    return { rules: page.rows, pagination: page.pagination };
  });
  registerContractRoute<{ Params: MonitorIdParams }>(app, external(getMonitorRuleContract), {}, async request => (
    { rule: await service.get(Number(request.params.id), requirePrincipal(request).userId) }
  ));
  registerContractRoute<{ Body: MonitorCreateBody }>(app, external(createMonitorRuleContract), {}, async (request, reply) => (
    reply.code(201).send({ rule: await service.create(requirePrincipal(request).userId, request.body) })
  ));
  registerContractRoute<{ Params: MonitorIdParams; Body: MonitorPatchBody }>(app, external(updateMonitorRuleContract), {}, async request => (
    { rule: await service.update(Number(request.params.id), requirePrincipal(request).userId, request.body) }
  ));
  registerContractRoute<{ Params: MonitorIdParams }>(app, external(deleteMonitorRuleContract), {}, async request => (
    service.delete(Number(request.params.id), requirePrincipal(request).userId)
  ));
  registerContractRoute<{ Params: MonitorIdParams; Querystring: MonitorPageQuery }>(app, external(listMonitorRuleHitsContract), {}, async request => {
    const owner = requirePrincipal(request).userId;
    const id = Number(request.params.id);
    await service.get(id, owner);
    const { limit = 20, offset = 0 } = request.query;
    const page = monitorPage(await context.db.rules.listRuleHitsForAdmin(id, limit + 1, owner, offset), limit, offset);
    return { hits: page.rows, pagination: page.pagination };
  });
  registerContractRoute<{ Params: MonitorIdParams; Querystring: MonitorPageQuery }>(app, external(listMonitorRulePushJobsContract), {}, async request => {
    const owner = requirePrincipal(request).userId;
    const id = Number(request.params.id);
    await service.get(id, owner);
    const { limit = 20, offset = 0 } = request.query;
    const page = monitorPage(await context.db.rules.listRecentPushJobs({ ownerUserId: owner, ruleId: id, limit: limit + 1, offset }), limit, offset);
    return { jobs: page.rows, pagination: page.pagination };
  });
}
