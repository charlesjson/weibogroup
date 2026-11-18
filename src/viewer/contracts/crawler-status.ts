import { defineRouteContract } from './common.js';

export const liveHealthContract = defineRouteContract({ method: 'GET', path: '/health/live', schema: {} });
export const readyHealthContract = defineRouteContract({ method: 'GET', path: '/health/ready', schema: {} });
export const crawlerStatusContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/crawler/status',
  schema: { hide: true },
});

export const crawlerStatusContracts = [
  liveHealthContract,
  readyHealthContract,
  crawlerStatusContract,
] as const;
