import { defineRouteContract, type RouteContract } from './common.js';

export const liveHealthContract = defineRouteContract({
  method: 'GET',
  path: '/health/live',
  schema: {},
}) satisfies RouteContract;
export const readyHealthContract = defineRouteContract({
  method: 'GET',
  path: '/health/ready',
  schema: {},
}) satisfies RouteContract;
export const crawlerStatusContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/crawler/status',
  schema: { hide: true },
}) satisfies RouteContract;

export const crawlerStatusContracts = [
  liveHealthContract,
  readyHealthContract,
  crawlerStatusContract,
] as const;
