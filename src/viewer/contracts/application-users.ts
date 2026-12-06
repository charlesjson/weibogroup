import type { AppUserRole } from '../../db/repo/auth.js';
import { defineRouteContract, passwordSchema, usernameSchema, type RouteContract } from './common.js';

export interface UserParams {
  userId: string;
}

export interface SecurityAuditQuery {
  limit?: number;
}

export interface CreateUserBody {
  username: string;
  password: string;
  role?: AppUserRole;
}

export interface UpdateUserBody {
  username?: string;
  role?: AppUserRole;
  status?: 'active' | 'disabled';
}

export interface ResetPasswordBody {
  password: string;
}

export interface BatchDeleteUsersBody {
  userIds: string[];
}

const userParamsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['userId'],
  properties: { userId: { type: 'string', minLength: 1 } },
} as const;

export const listApplicationUsersContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/application-users',
  schema: { hide: true },
}) satisfies RouteContract;

export const listSecurityAuditContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/security-audit',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'integer', minimum: 1, maximum: 500, default: 200 } },
    },
  },
}) satisfies RouteContract;

export const createApplicationUserContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/application-users',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['username', 'password'],
      properties: {
        username: usernameSchema,
        password: passwordSchema,
        role: { type: 'string', enum: ['admin', 'user'], default: 'user' },
      },
    },
  },
}) satisfies RouteContract;

export const updateApplicationUserContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/application-users/:userId',
  schema: {
    hide: true,
    params: userParamsSchema,
    body: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        username: usernameSchema,
        role: { type: 'string', enum: ['admin', 'user'] },
        status: { type: 'string', enum: ['active', 'disabled'] },
      },
    },
  },
}) satisfies RouteContract;

export const resetApplicationUserPasswordContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/application-users/:userId/reset-password',
  schema: {
    hide: true,
    params: userParamsSchema,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['password'],
      properties: { password: passwordSchema },
    },
  },
}) satisfies RouteContract;

export const revokeApplicationUserSessionsContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/application-users/:userId/revoke-sessions',
  schema: { hide: true, params: userParamsSchema },
}) satisfies RouteContract;

export const deleteApplicationUserContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/application-users/:userId',
  schema: { hide: true, params: userParamsSchema },
}) satisfies RouteContract;

export const batchDeleteApplicationUsersContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/application-users/batch-delete',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['userIds'],
      properties: {
        userIds: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          uniqueItems: true,
          items: { type: 'string', minLength: 1 },
        },
      },
    },
  },
}) satisfies RouteContract;

export const applicationUserContracts = [
  listApplicationUsersContract,
  listSecurityAuditContract,
  createApplicationUserContract,
  updateApplicationUserContract,
  resetApplicationUserPasswordContract,
  revokeApplicationUserSessionsContract,
  deleteApplicationUserContract,
  batchDeleteApplicationUsersContract,
] as const;
