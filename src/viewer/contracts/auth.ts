import {
  currentPasswordSchema,
  defineRouteContract,
  passwordSchema,
  usernameSchema,
} from './common.js';

export interface RegisterBody {
  username: string;
  password: string;
}

export type LoginBody = RegisterBody;

export interface ChangePasswordBody {
  currentPassword: string;
  newPassword: string;
}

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
  authStatusContract,
  registerContract,
  loginContract,
  currentUserContract,
  logoutContract,
  changePasswordContract,
] as const;
