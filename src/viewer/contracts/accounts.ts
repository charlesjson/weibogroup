import { apiErrorSchema, defineRouteContract, type RouteContract } from './common.js';
import { managedAccountSchema } from './v1/resources.js';

export interface AccountParams {
  accountId: string;
}
export interface AccountGroupParams {
  accountId: string;
  groupId: string;
}
export interface AccountListQuery {
  state?: 'active' | 'archived' | 'all';
}
export interface CreateAccountBody {
  accountId: string;
  profileDir: string;
  label?: string;
  enabled?: boolean;
}
export interface UpdateAccountBody {
  label?: string;
  profileDir?: string;
  enabled?: boolean;
}
export interface GroupTrackingBody {
  tracked: boolean;
}
export interface GroupOrderBody {
  groupIds: string[];
}
export interface AccountOrderBody {
  accountIds: string[];
}
export interface DeleteAccountQuery {
  deleteProfile?: '0' | '1';
}

const accountIdSchema = { type: 'string' } as const;
const groupIdSchema = { type: 'string' } as const;
const accountParamsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId'],
  properties: { accountId: accountIdSchema },
} as const;
const okResponseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: { ok: { type: 'boolean' } },
} as const;

export const listManagedAccountsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/accounts',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { state: { type: 'string', enum: ['active', 'archived', 'all'], default: 'all' } },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['accounts'],
        properties: { accounts: { type: 'array', items: managedAccountSchema } },
      },
    },
  },
}) satisfies RouteContract;

export const createManagedAccountContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/accounts',
  schema: {
    body: {
      type: 'object',
      required: ['accountId', 'profileDir'],
      properties: {
        accountId: { type: 'string', minLength: 1 },
        profileDir: { type: 'string', minLength: 1 },
        label: { type: 'string' },
        enabled: { type: 'boolean' },
      },
    },
  },
}) satisfies RouteContract;

export const updateManagedAccountContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/accounts/:accountId',
  schema: {
    params: { type: 'object', required: ['accountId'], properties: { accountId: accountIdSchema } },
    body: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        profileDir: { type: 'string', minLength: 1 },
        enabled: { type: 'boolean' },
      },
    },
  },
}) satisfies RouteContract;

function accountLifecycleContract(path: string): RouteContract {
  return defineRouteContract({
    method: 'POST',
    path,
    schema: {
      hide: true,
      params: accountParamsSchema,
      response: { 200: okResponseSchema, 404: apiErrorSchema },
    },
  });
}

export const archiveManagedAccountContract: RouteContract = accountLifecycleContract(
  '/api/admin/accounts/:accountId/archive',
);
export const restoreManagedAccountContract: RouteContract = accountLifecycleContract(
  '/api/admin/accounts/:accountId/restore',
);

export const deleteManagedAccountContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/accounts/:accountId',
  schema: {
    hide: true,
    params: accountParamsSchema,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deleteProfile: {
          type: 'string',
          enum: ['0', '1'],
          default: '1',
          description:
            'Set to 0 only when a legacy profile path is intentionally managed outside profilesRootDir.',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'profileRemoved', 'result'],
        properties: {
          ok: { type: 'boolean' },
          profileRemoved: { type: 'boolean' },
          result: { type: 'object', additionalProperties: true },
        },
      },
      404: apiErrorSchema,
      409: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const updateGroupTrackingContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/accounts/:accountId/groups/:groupId',
  schema: {
    params: {
      type: 'object',
      required: ['accountId', 'groupId'],
      properties: { accountId: accountIdSchema, groupId: groupIdSchema },
    },
    body: { type: 'object', required: ['tracked'], properties: { tracked: { type: 'boolean' } } },
  },
}) satisfies RouteContract;

export const updateGroupOrderContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/accounts/:accountId/groups/order',
  schema: {
    params: { type: 'object', required: ['accountId'], properties: { accountId: accountIdSchema } },
    body: {
      type: 'object',
      required: ['groupIds'],
      properties: { groupIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } },
    },
  },
}) satisfies RouteContract;

export const updateAccountOrderContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/accounts/order',
  schema: {
    params: { type: 'object', additionalProperties: false, properties: {} },
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['accountIds'],
      properties: { accountIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } },
    },
    response: { 200: okResponseSchema, 409: apiErrorSchema },
  },
}) satisfies RouteContract;

export const accountContracts = [
  listManagedAccountsContract,
  createManagedAccountContract,
  updateManagedAccountContract,
  archiveManagedAccountContract,
  restoreManagedAccountContract,
  deleteManagedAccountContract,
  updateGroupTrackingContract,
  updateGroupOrderContract,
  updateAccountOrderContract,
] as const;
