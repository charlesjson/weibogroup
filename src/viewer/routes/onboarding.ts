import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import type { OnboardingSession } from '../../db/types.js';
import { parseVerificationAction } from '../../services/verification-action.js';
import { requirePrincipal } from '../user-auth.js';

const PG_INTEGER_MAX = 2_147_483_647;

interface StartOnboardingBody {
  mode: 'qr' | 'sms';
  label?: string;
  phone?: string;
}

interface OnboardingIdParams {
  id: number;
}

interface OnboardingCodeBody {
  code: string;
}

const onboardingIdParamsSchema = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'integer' as const, minimum: 1, maximum: PG_INTEGER_MAX },
  },
};

/** Shape returned to the Add Account modal — includes the QR image while pending. */
function toDto(s: OnboardingSession): Record<string, unknown> {
  return {
    id: s.id,
    label: s.label,
    mode: s.mode,
    status: s.status,
    qrImage: s.qrImage ?? null,
    qrExpiresAt: s.qrExpiresAt ?? null,
    verificationImage: s.verificationImage ?? null,
    verificationPrompt: s.verificationPrompt ?? null,
    verificationRequestedAt: s.verificationRequestedAt ?? null,
    accountId: s.accountId ?? null,
    error: s.error ?? null,
    codeRequestedAt: s.codeRequestedAt ?? null,
    smsResendRequestedAt: s.smsResendRequestedAt ?? null,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function registerOnboardingRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Start a browser-login onboarding session; the collector drives the browser.
  app.post<{ Body: StartOnboardingBody }>('/api/admin/onboarding', {
    schema: {
      body: {
        type: 'object', required: ['mode'],
        properties: {
          mode: { type: 'string', enum: ['qr', 'sms'] },
          label: { type: 'string' },
          phone: { type: 'string', pattern: '^\\d{6,20}$' },
        },
      },
    },
  }, async (request, reply) => {
    const { mode, label, phone } = request.body;
    if (mode === 'sms' && !phone) {
      reply.code(400);
      return { error: 'phone is required for SMS onboarding' };
    }
    const session = await context.db.onboarding.createSession({
      ownerUserId: requirePrincipal(request).userId, mode, label, phone,
    });
    return { session: toDto(session) };
  });

  // Poll session status (QR image, awaiting_code, success, …).
  app.get<{ Params: OnboardingIdParams }>('/api/admin/onboarding/:id', {
    schema: { params: onboardingIdParamsSchema },
  }, async (request, reply) => {
    const { id } = request.params;
    const session = await context.db.onboarding.getSession(id, requirePrincipal(request).userId);
    if (!session) { reply.code(404); return { error: 'session not found' }; }
    return { session: toDto(session) };
  });

  // Relay an SMS verification code into a session awaiting one.
  app.post<{ Params: OnboardingIdParams; Body: OnboardingCodeBody }>('/api/admin/onboarding/:id/code', {
    schema: {
      params: onboardingIdParamsSchema,
      body: { type: 'object', required: ['code'], properties: { code: { type: 'string', pattern: '^\\d{4,8}$' } } },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const { code } = request.body;
    const ownerUserId = requirePrincipal(request).userId;
    const session = await context.db.onboarding.getSession(id, ownerUserId);
    if (!session) { reply.code(404); return { error: 'session not found' }; }
    await context.db.onboarding.setCode(id, code, ownerUserId);
    return { ok: true };
  });

  // Ask the collector-owned browser to click Weibo's SMS-code button again.
  app.post<{ Params: OnboardingIdParams }>('/api/admin/onboarding/:id/resend-code', {
    schema: {
      params: onboardingIdParamsSchema,
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const session = await context.db.onboarding.requestSmsResend(
      id, requirePrincipal(request).userId,
    );
    if (!session) {
      reply.code(409);
      return { error: 'SMS code can only be resent while the session is awaiting a code' };
    }
    return { session: toDto(session) };
  });

  // Relay an operator click/drag back to the collector-owned browser when Weibo
  // shows an image-pick, puzzle or other CAPTCHA-like manual verification.
  app.post<{ Params: OnboardingIdParams; Body: unknown }>('/api/admin/onboarding/:id/verification-action', {
    schema: {
      params: onboardingIdParamsSchema,
      body: { type: 'object', required: ['type'], additionalProperties: true },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const action = parseVerificationAction(request.body);
    if (!action) { reply.code(400); return { error: 'invalid verification action' }; }
    const ownerUserId = requirePrincipal(request).userId;
    const existing = await context.db.onboarding.getSession(id, ownerUserId);
    if (!existing) { reply.code(404); return { error: 'session not found' }; }
    if (existing.status !== 'awaiting_verification') {
      reply.code(409);
      return { error: 'verification action can only be submitted while awaiting verification' };
    }
    const session = await context.db.onboarding.setVerificationAction(id, JSON.stringify(action), ownerUserId);
    return { session: toDto(session ?? existing) };
  });

  // Cancel an in-flight onboarding session.
  app.post<{ Params: OnboardingIdParams }>('/api/admin/onboarding/:id/cancel', {
    schema: { params: onboardingIdParamsSchema },
  }, async (request, reply) => {
    const { id } = request.params;
    const ownerUserId = requirePrincipal(request).userId;
    if (!await context.db.onboarding.getSession(id, ownerUserId)) {
      return reply.code(404).send({ error: 'session not found' });
    }
    await context.db.onboarding.cancel(id, ownerUserId);
    return { ok: true };
  });
}
