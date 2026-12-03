import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import type { ViewerContext } from '../context.js';
import type { OnboardingSession } from '../../db/types.js';
import { parseVerificationAction } from '../../services/verification-action.js';
import { requirePrincipal } from '../user-auth.js';
import {
  cancelOnboardingContract,
  getOnboardingContract,
  resendOnboardingCodeContract,
  startOnboardingContract,
  submitOnboardingCodeContract,
  submitOnboardingVerificationContract,
  type OnboardingCodeBody,
  type OnboardingIdParams,
  type OnboardingVerificationBody,
  type StartOnboardingBody,
} from '../contracts/onboarding.js';

/** Shape returned to the Add Account modal — includes the QR image while pending. */
function toDto(s: OnboardingSession): Record<string, unknown> {
  return {
    id: s.id,
    targetAccountId: s.targetAccountId ?? null,
    label: s.label,
    mode: s.mode,
    status: s.status,
    qrImage:
      s.status === 'awaiting_scan' && Number(s.qrExpiresAt) > Date.now() / 1000 ? (s.qrImage ?? null) : null,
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
  registerContractRoute<{ Body: StartOnboardingBody }>(
    app,
    startOnboardingContract,
    {},
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { mode, label, phone, targetAccountId }: StartOnboardingBody = request.body;
      if (mode === 'sms') {
        reply.code(400);
        return { error: 'Use QR login and confirm in the Weibo app' };
      }
      try {
        const session = await context.db.onboarding.createSession({
          ownerUserId: requirePrincipal(request).userId,
          mode,
          label,
          phone,
          targetAccountId,
        });
        return { session: toDto(session) };
      } catch (error) {
        if (error instanceof Error && error.message === 'TARGET_NOT_FOUND')
          return reply.code(404).send({ error: 'account not found' });
        if (error instanceof Error && error.message === 'TARGET_UID_UNKNOWN')
          return reply.code(409).send({ error: 'Account has no verified UID' });
        throw error;
      }
    },
  );

  // Poll session status (QR image, awaiting_code, success, …).
  registerContractRoute<{ Params: OnboardingIdParams }>(
    app,
    getOnboardingContract,
    {},
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id }: OnboardingIdParams = request.params;
      const session: OnboardingSession | undefined = await context.db.onboarding.getSession(
        id,
        requirePrincipal(request).userId,
      );
      if (!session) {
        reply.code(404);
        return { error: 'session not found' };
      }
      return { session: toDto(session) };
    },
  );

  // Relay an SMS verification code into a session awaiting one.
  registerContractRoute<{ Params: OnboardingIdParams; Body: OnboardingCodeBody }>(
    app,
    submitOnboardingCodeContract,
    {},
    async (request, reply) => {
      const { id }: OnboardingIdParams = request.params;
      const { code }: OnboardingCodeBody = request.body;
      const ownerUserId: string = requirePrincipal(request).userId;
      const session: OnboardingSession | undefined = await context.db.onboarding.getSession(id, ownerUserId);
      if (!session) {
        reply.code(404);
        return { error: 'session not found' };
      }
      await context.db.onboarding.setCode(id, code, ownerUserId);
      return { ok: true };
    },
  );

  // Ask the collector-owned browser to click Weibo's SMS-code button again.
  registerContractRoute<{ Params: OnboardingIdParams }>(
    app,
    resendOnboardingCodeContract,
    {},
    async (request, reply) => {
      const { id }: OnboardingIdParams = request.params;
      const session: OnboardingSession | undefined = await context.db.onboarding.requestSmsResend(
        id,
        requirePrincipal(request).userId,
      );
      if (!session) {
        reply.code(409);
        return { error: 'SMS code can only be resent while the session is awaiting a code' };
      }
      return { session: toDto(session) };
    },
  );

  // Relay an operator click/drag back to the collector-owned browser when Weibo
  // shows an image-pick, puzzle or other CAPTCHA-like manual verification.
  registerContractRoute<{ Params: OnboardingIdParams; Body: OnboardingVerificationBody }>(
    app,
    submitOnboardingVerificationContract,
    {},
    async (request, reply) => {
      const { id }: OnboardingIdParams = request.params;
      const action: ReturnType<typeof parseVerificationAction> = parseVerificationAction(request.body);
      if (!action) {
        reply.code(400);
        return { error: 'invalid verification action' };
      }
      const ownerUserId: string = requirePrincipal(request).userId;
      const existing: OnboardingSession | undefined = await context.db.onboarding.getSession(id, ownerUserId);
      if (!existing) {
        reply.code(404);
        return { error: 'session not found' };
      }
      if (existing.status !== 'awaiting_verification') {
        reply.code(409);
        return { error: 'verification action can only be submitted while awaiting verification' };
      }
      const session: OnboardingSession | undefined = await context.db.onboarding.setVerificationAction(
        id,
        JSON.stringify(action),
        ownerUserId,
      );
      return { session: toDto(session ?? existing) };
    },
  );

  // Cancel an in-flight onboarding session.
  registerContractRoute<{ Params: OnboardingIdParams }>(
    app,
    cancelOnboardingContract,
    {},
    async (request, reply) => {
      const { id }: OnboardingIdParams = request.params;
      const ownerUserId: string = requirePrincipal(request).userId;
      await context.db.onboarding.cancel(id, ownerUserId);
      const session = await context.db.onboarding.getSession(id, ownerUserId);
      if (!session) return reply.code(404).send({ error: 'session not found' });
      reply.header('Cache-Control', 'no-store');
      return { ok: true, session: toDto(session) };
    },
  );
}
