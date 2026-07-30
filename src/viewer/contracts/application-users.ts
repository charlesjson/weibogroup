import type { AppUserRole } from '../../db/repo/auth.js';
import {
  defineRouteContract,
  passwordSchema,
  usernameSchema,
} from './common.js';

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
});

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
});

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
});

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
});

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
});

export const revokeApplicationUserSessionsContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/application-users/:userId/revoke-sessions',
  schema: { hide: true, params: userParamsSchema },
});

export const applicationUserContracts = [
  listApplicationUsersContract,
  listSecurityAuditContract,
  createApplicationUserContract,
  updateApplicationUserContract,
  resetApplicationUserPasswordContract,
  revokeApplicationUserSessionsContract,
] as const;
