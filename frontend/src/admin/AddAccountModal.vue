<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { localizedError } from '../utils/api';
import {
  cancelOnboardingSession,
  createOnboardingSession,
  getOnboardingSession,
  resendOnboardingCode,
  submitOnboardingCode,
  submitOnboardingVerificationAction,
} from '../api/admin';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'added', accountId: string): void }>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

interface Session {
  id: number;
  mode: 'qr' | 'sms';
  status: string;
  qrImage: string | null;
  qrExpiresAt: number | null;
  verificationImage: string | null;
  verificationPrompt: string | null;
  verificationRequestedAt: number | null;
  accountId: string | null;
  error: string | null;
  codeRequestedAt: number | null;
  smsResendRequestedAt: number | null;
}

interface VerificationPoint {
  xRatio: number;
  yRatio: number;
}

type Step = 'choose' | 'sms-phone' | 'progress';

const step = ref<Step>('choose');
const label = ref<string>('');
const phone = ref<string>('');
const code = ref<string>('');
const session = ref<Session | null>(null);
const errorMsg = ref<string>('');
const busy = ref<boolean>(false);
const verificationDrag = ref<{ pointerId: number; points: VerificationPoint[]; moved: boolean } | null>(null);
const nowSec = ref<number>(Math.floor(Date.now() / 1000));
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollController: AbortController | undefined;
let cooldownTimer: ReturnType<typeof setInterval> | null = null;

const statusText = computed<Record<string, string>>(
  (): Record<string, string> => ({
    pending: t('admin.ui.onboarding.pending'),
    launching: t('admin.ui.onboarding.launching'),
    awaiting_scan: t('admin.ui.onboarding.awaitingScan'),
    awaiting_code: t('admin.ui.onboarding.awaitingCode'),
    awaiting_verification: t('admin.ui.onboarding.awaitingVerification'),
    success: t('admin.ui.onboarding.success'),
    failed: t('admin.ui.onboarding.failed'),
    expired: t('admin.ui.onboarding.expired'),
    canceled: t('admin.ui.onboarding.canceled'),
  }),
);

const resendCooldownSeconds = computed<number>(() => {
  const requestedAt: number = session.value?.codeRequestedAt ?? 0;
  if (!requestedAt) return 0;
  return Math.max(0, requestedAt + 60 - nowSec.value);
});

function stopCooldownTimer(): void {
  if (cooldownTimer !== null) {
    clearInterval(cooldownTimer);
    cooldownTimer = null;
  }
}

watch(
  () => [props.open, session.value?.status, session.value?.codeRequestedAt] as const,
  ([open, status, requestedAt]) => {
    stopCooldownTimer();
    if (!open || status !== 'awaiting_code' || !requestedAt) return;
    nowSec.value = Math.floor(Date.now() / 1000);
    if (requestedAt + 60 <= nowSec.value) return;
    cooldownTimer = setInterval(() => {
      nowSec.value = Math.floor(Date.now() / 1000);
      if (requestedAt + 60 <= nowSec.value) stopCooldownTimer();
    }, 1000);
  },
);

const resendLabel = computed<string>(() =>
  resendCooldownSeconds.value > 0
    ? t('admin.ui.onboarding.resendIn', { count: resendCooldownSeconds.value })
    : t('admin.ui.onboarding.resendCode'),
);

function stopPolling(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pollController?.abort();
  pollController = undefined;
}

function reset(): void {
  stopPolling();
  step.value = 'choose';
  label.value = '';
  phone.value = '';
  code.value = '';
  session.value = null;
  errorMsg.value = '';
  busy.value = false;
  verificationDrag.value = null;
}

async function startPolling(id: number): Promise<void> {
  stopPolling();
  const controller: AbortController = new AbortController();
  pollController = controller;
  const poll = async (): Promise<void> => {
    try {
      const data = await getOnboardingSession<{ session: Session }>(id, controller.signal);
      if (controller.signal.aborted || !props.open) return;
      session.value = data.session;
      if (data.session.status === 'success' && data.session.accountId) {
        stopPolling();
        emit('added', data.session.accountId);
      } else if (['failed', 'expired', 'canceled'].includes(data.session.status)) {
        stopPolling();
        errorMsg.value = statusText.value[data.session.status] || t('admin.ui.onboarding.failed');
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
    } finally {
      if (!controller.signal.aborted && props.open) pollTimer = setTimeout(poll, 2000);
    }
  };
  pollTimer = setTimeout(poll, 2000);
}

async function beginQr(): Promise<void> {
  busy.value = true;
  errorMsg.value = '';
  try {
    const data = await createOnboardingSession<{ session: Session }>({
      mode: 'qr',
      label: label.value.trim(),
    });
    session.value = data.session;
    step.value = 'progress';
    await startPolling(data.session.id);
  } catch (err: unknown) {
    errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
  } finally {
    busy.value = false;
  }
}

async function beginSms(): Promise<void> {
  if (!/^\d{6,20}$/.test(phone.value.trim())) {
    errorMsg.value = t('admin.ui.onboarding.invalidPhone');
    return;
  }
  busy.value = true;
  errorMsg.value = '';
  try {
    const data = await createOnboardingSession<{ session: Session }>({
      mode: 'sms',
      phone: phone.value.trim(),
      label: label.value.trim(),
    });
    session.value = data.session;
    step.value = 'progress';
    await startPolling(data.session.id);
  } catch (err: unknown) {
    errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
  } finally {
    busy.value = false;
  }
}

async function submitCode(): Promise<void> {
  if (!session.value || !/^\d{4,8}$/.test(code.value.trim())) {
    errorMsg.value = t('admin.ui.onboarding.invalidCode');
    return;
  }
  busy.value = true;
  errorMsg.value = '';
  try {
    await submitOnboardingCode(session.value.id, code.value.trim());
    code.value = '';
  } catch (err: unknown) {
    errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
  } finally {
    busy.value = false;
  }
}

async function resendCode(): Promise<void> {
  if (!session.value || session.value.status !== 'awaiting_code') return;
  busy.value = true;
  errorMsg.value = '';
  try {
    const data = await resendOnboardingCode<{ session: Session }>(session.value.id);
    session.value = data.session;
  } catch (err: unknown) {
    errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
  } finally {
    busy.value = false;
  }
}

function verificationPoint(event: PointerEvent): VerificationPoint | null {
  const img = event.currentTarget as HTMLImageElement | null;
  if (!img) return null;
  const rect: DOMRect = img.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    xRatio: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    yRatio: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
  };
}

async function submitVerificationAction(action: Record<string, unknown>): Promise<void> {
  if (!session.value || session.value.status !== 'awaiting_verification') return;
  busy.value = true;
  errorMsg.value = '';
  try {
    const data = await submitOnboardingVerificationAction<{ session: Session }>(session.value.id, action);
    session.value = data.session;
  } catch (err: unknown) {
    errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
  } finally {
    busy.value = false;
  }
}

function onVerificationPointerDown(event: PointerEvent): void {
  if (!session.value || session.value.status !== 'awaiting_verification' || busy.value) return;
  const point: VerificationPoint | null = verificationPoint(event);
  if (!point) return;
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  verificationDrag.value = { pointerId: event.pointerId, points: [point], moved: false };
  event.preventDefault();
}

function onVerificationPointerMove(event: PointerEvent): void {
  const drag: typeof verificationDrag.value = verificationDrag.value;
  if (!drag || drag.pointerId !== event.pointerId) return;
  const point: VerificationPoint | null = verificationPoint(event);
  if (!point) return;
  const last: (typeof drag.points)[number] = drag.points[drag.points.length - 1];
  const dist: number = Math.hypot(point.xRatio - last.xRatio, point.yRatio - last.yRatio);
  if (dist > 0.004) {
    drag.points.push(point);
    if (Math.hypot(point.xRatio - drag.points[0].xRatio, point.yRatio - drag.points[0].yRatio) > 0.015) {
      drag.moved = true;
    }
  }
  event.preventDefault();
}

async function onVerificationPointerUp(event: PointerEvent): Promise<void> {
  const drag: typeof verificationDrag.value = verificationDrag.value;
  if (!drag || drag.pointerId !== event.pointerId) return;
  (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
  const point: VerificationPoint | null = verificationPoint(event);
  if (point) drag.points.push(point);
  verificationDrag.value = null;
  event.preventDefault();

  if (drag.moved && drag.points.length >= 2) {
    await submitVerificationAction({ type: 'drag', points: drag.points.slice(0, 80) });
  } else {
    const click: VerificationPoint = point ?? drag.points[0];
    await submitVerificationAction({ type: 'click', xRatio: click.xRatio, yRatio: click.yRatio });
  }
}

function onVerificationPointerCancel(event: PointerEvent): void {
  if (verificationDrag.value?.pointerId === event.pointerId) verificationDrag.value = null;
}

async function refreshVerificationImage(): Promise<void> {
  await submitVerificationAction({ type: 'refresh' });
}

async function submitCurrentStep(): Promise<void> {
  if (step.value === 'sms-phone') await beginSms();
  else if (step.value === 'progress' && session.value?.status === 'awaiting_code') await submitCode();
}

function showPhoneValidationError(event: Event): void {
  event.preventDefault();
  errorMsg.value = t('admin.ui.onboarding.invalidPhone');
}

function showCodeValidationError(event: Event): void {
  event.preventDefault();
  errorMsg.value = t('admin.ui.onboarding.invalidCode');
}

async function close(): Promise<void> {
  stopPolling();
  await cancelActiveSession();
  reset();
  emit('close');
}

async function cancelActiveSession(): Promise<void> {
  const active: typeof session.value = session.value;
  if (!active || ['success', 'failed', 'expired', 'canceled'].includes(active.status)) return;
  await cancelOnboardingSession(active.id).catch(() => undefined);
}

function onModalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.open) {
    event.preventDefault();
    void close();
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      window.addEventListener('keydown', onModalKeydown);
    } else {
      window.removeEventListener('keydown', onModalKeydown);
      stopCooldownTimer();
      void cancelActiveSession();
      reset();
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onModalKeydown);
  stopCooldownTimer();
  stopPolling();
  void cancelActiveSession();
});
</script>

<template>
  <div v-if="open" class="modal-overlay" @click.self="close">
    <div class="modal" role="dialog" aria-modal="true" :aria-label="$t('admin.ui.onboarding.title')">
      <header class="modal-head">
        <h2>{{ $t('admin.ui.onboarding.title') }}</h2>
        <button class="icon-btn" type="button" :aria-label="$t('common.close')" @click="close">✕</button>
      </header>

      <form class="modal-body" @submit.prevent="submitCurrentStep">
        <!-- Step 1: choose method -->
        <template v-if="step === 'choose'">
          <label class="field">
            <span class="field-label">{{ $t('admin.ui.onboarding.label') }}</span>
            <input
              v-model="label"
              class="admin-control"
              type="text"
              autocomplete="off"
              :placeholder="$t('admin.ui.onboarding.labelPlaceholder')"
            />
          </label>
          <div class="method-grid">
            <button class="method-card" type="button" :disabled="busy" @click="beginQr">
              <div class="method-icon">▦</div>
              <div class="method-title">{{ $t('admin.ui.onboarding.qrLogin') }}</div>
              <div class="method-sub">{{ $t('admin.ui.onboarding.qrHelp') }}</div>
            </button>
            <button class="method-card" type="button" :disabled="busy" @click="step = 'sms-phone'">
              <div class="method-icon">✉</div>
              <div class="method-title">{{ $t('admin.ui.onboarding.smsLogin') }}</div>
              <div class="method-sub">{{ $t('admin.ui.onboarding.smsHelp') }}</div>
            </button>
          </div>
        </template>

        <!-- Step 2: SMS phone entry -->
        <template v-else-if="step === 'sms-phone'">
          <label class="field">
            <span class="field-label">{{ $t('admin.ui.onboarding.phone') }}</span>
            <input
              v-model="phone"
              class="admin-control"
              type="tel"
              inputmode="numeric"
              autocomplete="tel"
              minlength="6"
              maxlength="20"
              pattern="[0-9]{6,20}"
              required
              :aria-invalid="Boolean(errorMsg)"
              :placeholder="$t('admin.ui.onboarding.phonePlaceholder')"
              @input="errorMsg = ''"
              @invalid="showPhoneValidationError"
            />
          </label>
          <div class="row-actions">
            <button class="ghost-btn" type="button" @click="step = 'choose'">
              {{ $t('admin.ui.onboarding.back') }}
            </button>
            <button class="primary-btn" type="submit" :disabled="busy">
              {{ $t('admin.ui.onboarding.sendCode') }}
            </button>
          </div>
        </template>

        <!-- Step 3: progress (QR display / code relay / result) -->
        <template v-else>
          <div class="progress">
            <div
              class="status-line"
              :class="{ ok: session?.status === 'success' }"
              role="status"
              aria-live="polite"
            >
              {{ statusText[session?.status ?? ''] ?? session?.status }}
            </div>

            <div v-if="session?.qrImage && session.status === 'awaiting_scan'" class="qr-wrap">
              <img :src="session.qrImage" :alt="$t('admin.ui.onboarding.qrAlt')" class="qr-img" />
              <p class="qr-hint">{{ $t('admin.ui.onboarding.qrHint') }}</p>
            </div>

            <div v-else-if="session?.status === 'awaiting_code'" class="code-wrap">
              <label class="field">
                <span class="field-label">{{ $t('admin.ui.onboarding.code') }}</span>
                <input
                  v-model="code"
                  class="admin-control"
                  type="text"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  minlength="4"
                  maxlength="8"
                  pattern="[0-9]{4,8}"
                  required
                  :aria-invalid="Boolean(errorMsg)"
                  :placeholder="$t('admin.ui.onboarding.codePlaceholder')"
                  @input="errorMsg = ''"
                  @invalid="showCodeValidationError"
                />
              </label>
              <div class="code-actions">
                <button class="primary-btn" type="submit" :disabled="busy">
                  {{ $t('admin.ui.onboarding.submitCode') }}
                </button>
                <button
                  class="ghost-btn"
                  type="button"
                  :disabled="busy || resendCooldownSeconds > 0"
                  @click="resendCode"
                >
                  {{ resendLabel }}
                </button>
              </div>
            </div>

            <div
              v-else-if="session?.status === 'awaiting_verification' && session.verificationImage"
              class="verification-wrap"
            >
              <p class="hint">{{ $t('admin.ui.onboarding.verificationHint') }}</p>
              <img
                :src="session.verificationImage"
                :alt="$t('admin.ui.onboarding.verificationAlt')"
                class="verification-img"
                draggable="false"
                @dragstart.prevent
                @pointerdown="onVerificationPointerDown"
                @pointermove="onVerificationPointerMove"
                @pointerup="onVerificationPointerUp"
                @pointercancel="onVerificationPointerCancel"
              />
              <div class="code-actions">
                <button class="ghost-btn" type="button" :disabled="busy" @click="refreshVerificationImage">
                  {{ $t('admin.ui.onboarding.refreshVerification') }}
                </button>
              </div>
              <p class="hint">{{ $t('admin.ui.onboarding.verificationHelp') }}</p>
            </div>

            <div v-else-if="session?.status === 'success'" class="success-mark">✓</div>

            <div v-else class="spinner" aria-hidden="true"></div>
            <p
              v-if="session?.error && !['failed', 'expired', 'canceled'].includes(session.status)"
              class="hint"
            >
              {{ $t('admin.ui.onboarding.failed') }}
            </p>
          </div>
        </template>

        <p v-if="errorMsg" class="error" role="alert" aria-live="assertive">{{ errorMsg }}</p>
      </form>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgb(15 32 25 / 45%);
  display: grid;
  place-items: center;
  padding: 20px;
}
.modal {
  width: min(720px, 100%);
  background: var(--color-panel, #fff);
  border: 1px solid var(--color-line);
  border-radius: 18px;
  box-shadow: 0 20px 60px rgb(0 0 0 / 25%);
  overflow: hidden;
}
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--color-line);
}
.modal-head h2 {
  font-size: 16px;
  font-weight: 700;
}
.icon-btn {
  border: none;
  background: transparent;
  color: var(--color-muted);
  font-size: 16px;
  cursor: pointer;
}
.modal-body {
  padding: 20px;
  display: grid;
  gap: 16px;
}

.field {
  display: grid;
  gap: 6px;
}
.field-label {
  font-size: 12px;
  color: var(--color-muted);
  font-weight: 700;
}
.method-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.method-card {
  display: grid;
  gap: 4px;
  justify-items: center;
  text-align: center;
  padding: 18px 12px;
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: var(--color-wash);
  cursor: pointer;
  transition:
    border-color 140ms,
    transform 140ms;
}
.method-card:hover:not(:disabled) {
  border-color: var(--color-accent);
  transform: translateY(-1px);
}
.method-card:disabled {
  opacity: 0.5;
  cursor: default;
}
.method-icon {
  font-size: 26px;
  color: var(--color-accent);
}
.method-title {
  font-weight: 700;
  font-size: 14px;
}
.method-sub {
  font-size: 11px;
  color: var(--color-muted);
}

.row-actions {
  display: flex;
  justify-content: space-between;
  gap: 10px;
}
.primary-btn {
  border: none;
  border-radius: 7px;
  background: var(--color-ink);
  color: var(--color-panel);
  padding: 9px 16px;
  font-weight: 500;
  cursor: pointer;
}
.primary-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.ghost-btn {
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: transparent;
  color: var(--color-muted);
  padding: 9px 16px;
  font-weight: 600;
  cursor: pointer;
}

.progress {
  display: grid;
  gap: 14px;
  justify-items: center;
  padding: 8px 0;
}
.status-line {
  font-size: 14px;
  font-weight: 600;
  color: var(--color-ink);
}
.status-line.ok {
  color: var(--color-ok);
}
.qr-wrap {
  display: grid;
  gap: 8px;
  justify-items: center;
}
.qr-img {
  width: 200px;
  height: 200px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: #fff;
}
.qr-hint {
  font-size: 12px;
  color: var(--color-muted);
}
.hint {
  margin: 0;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
}
.code-wrap {
  display: grid;
  gap: 12px;
  width: 100%;
  max-width: 260px;
}
.code-actions {
  display: flex;
  gap: 10px;
  justify-content: space-between;
}
.code-actions > button {
  flex: 1;
}
.verification-wrap {
  display: grid;
  gap: 10px;
  justify-items: center;
  width: 100%;
}
.verification-img {
  max-width: min(640px, 100%);
  max-height: 60vh;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: #fff;
  object-fit: contain;
  touch-action: none;
  user-select: none;
  cursor: crosshair;
}
.success-mark {
  width: 64px;
  height: 64px;
  border-radius: 50%;
  background: var(--color-accent-soft, #dcefe8);
  color: var(--color-accent);
  font-size: 32px;
  display: grid;
  place-items: center;
}
.spinner {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 3px solid var(--color-line);
  border-top-color: var(--color-accent);
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.error {
  color: var(--color-danger);
  font-size: 13px;
  text-align: center;
}

@media (max-width: 560px) {
  .method-grid {
    grid-template-columns: 1fr;
  }
  .row-actions,
  .code-actions {
    flex-direction: column-reverse;
  }
}
</style>
