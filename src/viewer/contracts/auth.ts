import { currentPasswordSchema, defineRouteContract, passwordSchema, usernameSchema } from './common.js';

export interface RegisterBody {
  username: string;
  password: string;
}

export type LoginBody = RegisterBody;

export interface ChangePasswordBody {
  currentPassword: string;
  newPassword: string;
}

export interface LazycatLoginQuery {
  callback?: string;
}

export interface LazycatCallbackQuery {
  code?: string;
  state?: string;
  error?: string;
  error_description?: string;
  error_uri?: string;
  iss?: string;
  session_state?: string;
}

export const lazycatLoginContract = defineRouteContract({
  method: 'GET',
  path: '/auth/lazycat/login',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { callback: { type: 'string', maxLength: 4096 } },
    },
  },
});

export const lazycatCallbackContract = defineRouteContract({
  method: 'GET',
  path: '/auth/lazycat/callback',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', maxLength: 8192 },
        state: { type: 'string', maxLength: 1024 },
        error: { type: 'string', maxLength: 256 },
        error_description: { type: 'string', maxLength: 2048 },
        error_uri: { type: 'string', maxLength: 2048 },
        iss: { type: 'string', maxLength: 2048 },
        session_state: { type: 'string', maxLength: 1024 },
      },
    },
  },
});

const credentialsBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['username', 'password'],
  properties: { username: usernameSchema, password: passwordSchema },
} as const;

export const authStatusContract = defineRouteContract({
  method: 'GET',
  path: '/api/auth/status',
  schema: { hide: true },
});

export const registerContract = defineRouteContract({
  method: 'POST',
  path: '/api/auth/register',
  schema: { hide: true, body: credentialsBodySchema },
});

export const loginContract = defineRouteContract({
  method: 'POST',
  path: '/api/auth/login',
  schema: { hide: true, body: credentialsBodySchema },
});

export const currentUserContract = defineRouteContract({
  method: 'GET',
  path: '/api/auth/me',
  schema: { hide: true },
});

export const logoutContract = defineRouteContract({
  method: 'POST',
  path: '/api/auth/logout',
  schema: { hide: true },
});

export const changePasswordContract = defineRouteContract({
  method: 'POST',
  path: '/api/auth/change-password',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['currentPassword', 'newPassword'],
      properties: {
        currentPassword: currentPasswordSchema,
        newPassword: passwordSchema,
      },
    },
  },
});

export const authContracts = [
  lazycatLoginContract,
  lazycatCallbackContract,
  authStatusContract,
  registerContract,
  loginContract,
  currentUserContract,
  logoutContract,
  changePasswordContract,
] as const;
