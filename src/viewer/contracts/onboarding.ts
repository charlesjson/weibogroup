import { defineRouteContract, integerIdParamsSchema, type RouteContract } from './common.js';

export interface StartOnboardingBody {
  mode: 'qr' | 'sms';
  targetAccountId?: string;
  label?: string;
  phone?: string;
}

export interface OnboardingIdParams {
  id: number;
}

export interface OnboardingCodeBody {
  code: string;
}

export type OnboardingVerificationBody = Record<string, unknown> & { type: unknown };

export const startOnboardingContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/onboarding',
  schema: {
    body: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['qr', 'sms'] },
        label: { type: 'string' },
        targetAccountId: { type: 'string', minLength: 1, maxLength: 128 },
        phone: { type: 'string', pattern: '^\\d{6,20}$' },
      },
    },
  },
}) satisfies RouteContract;

export const getOnboardingContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/onboarding/:id',
  schema: { params: integerIdParamsSchema },
}) satisfies RouteContract;

export const submitOnboardingCodeContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/onboarding/:id/code',
  schema: {
    params: integerIdParamsSchema,
    body: {
      type: 'object',
      required: ['code'],
      properties: { code: { type: 'string', pattern: '^\\d{4,8}$' } },
    },
  },
}) satisfies RouteContract;

export const resendOnboardingCodeContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/onboarding/:id/resend-code',
  schema: { params: integerIdParamsSchema },
}) satisfies RouteContract;

export const submitOnboardingVerificationContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/onboarding/:id/verification-action',
  schema: {
    params: integerIdParamsSchema,
    body: { type: 'object', required: ['type'], additionalProperties: true },
  },
}) satisfies RouteContract;

export const cancelOnboardingContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/onboarding/:id/cancel',
  schema: { params: integerIdParamsSchema },
}) satisfies RouteContract;

export const onboardingContracts = [
  startOnboardingContract,
  getOnboardingContract,
  submitOnboardingCodeContract,
  resendOnboardingCodeContract,
  submitOnboardingVerificationContract,
  cancelOnboardingContract,
] as const;
