import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import type { OnboardingSession } from '../../db/types.js';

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

function normalizeVerificationAction(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const body = input as Record<string, unknown>;
  const type = body.type;
  if (type === 'refresh') return { type };
  if (type === 'click') {
    const xRatio = Number(body.xRatio);
    const yRatio = Number(body.yRatio);
    if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio)) return undefined;
    if (xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) return undefined;
    return { type, xRatio, yRatio };
  }
  if (type === 'drag') {
    const rawPoints: unknown[] = Array.isArray(body.points) ? body.points.slice(0, 80) : [];
    const points = rawPoints.map((point) => {
      if (!point || typeof point !== 'object') return undefined;
      const p = point as Record<string, unknown>;
      const xRatio = Number(p.xRatio);
      const yRatio = Number(p.yRatio);
      if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio)) return undefined;
      return {
        xRatio: Math.max(0, Math.min(1, xRatio)),
        yRatio: Math.max(0, Math.min(1, yRatio)),
      };
    }).filter((point): point is { xRatio: number; yRatio: number } => !!point);
    if (points.length < 2) return undefined;
    return { type, points };
  }
  return undefined;
}

export function registerOnboardingRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Start a browser-login onboarding session; the collector drives the browser.
  app.post('/api/admin/onboarding', {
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
    const { mode, label, phone } = request.body as { mode: 'qr' | 'sms'; label?: string; phone?: string };
    if (mode === 'sms' && !phone) {
      reply.code(400);
      return { error: 'phone is required for SMS onboarding' };
    }
    const session = await context.db.onboarding.createSession({ mode, label, phone });
    return { session: toDto(session) };
  });

  // Poll session status (QR image, awaiting_code, success, …).
  app.get('/api/admin/onboarding/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } } },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await context.db.onboarding.getSession(Number(id));
    if (!session) { reply.code(404); return { error: 'session not found' }; }
    return { session: toDto(session) };
  });

  // Relay an SMS verification code into a session awaiting one.
  app.post('/api/admin/onboarding/:id/code', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      body: { type: 'object', required: ['code'], properties: { code: { type: 'string', pattern: '^\\d{4,8}$' } } },
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { code } = request.body as { code: string };
    const session = await context.db.onboarding.getSession(Number(id));
    if (!session) { reply.code(404); return { error: 'session not found' }; }
    await context.db.onboarding.setCode(Number(id), code);
    return { ok: true };
  });

  // Ask the collector-owned browser to click Weibo's SMS-code button again.
  app.post('/api/admin/onboarding/:id/resend-code', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await context.db.onboarding.requestSmsResend(Number(id));
    if (!session) {
      reply.code(409);
      return { error: 'SMS code can only be resent while the session is awaiting a code' };
    }
    return { session: toDto(session) };
  });

  // Relay an operator click/drag back to the collector-owned browser when Weibo
  // shows an image-pick, puzzle or other CAPTCHA-like manual verification.
  app.post('/api/admin/onboarding/:id/verification-action', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      body: { type: 'object', required: ['type'], additionalProperties: true },
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const action = normalizeVerificationAction(request.body);
    if (!action) { reply.code(400); return { error: 'invalid verification action' }; }
    const existing = await context.db.onboarding.getSession(Number(id));
    if (!existing) { reply.code(404); return { error: 'session not found' }; }
    if (existing.status !== 'awaiting_verification') {
      reply.code(409);
      return { error: 'verification action can only be submitted while awaiting verification' };
    }
    const session = await context.db.onboarding.setVerificationAction(Number(id), JSON.stringify(action));
    return { session: toDto(session ?? existing) };
  });

  // Cancel an in-flight onboarding session.
  app.post('/api/admin/onboarding/:id/cancel', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } } },
  }, async (request) => {
    const { id } = request.params as { id: string };
    await context.db.onboarding.cancel(Number(id));
    return { ok: true };
  });
}
