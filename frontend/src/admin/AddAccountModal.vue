<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { HttpError, localizedError } from '../utils/api';
import { cancelOnboardingSession, createOnboardingSession, getOnboardingSession } from '../api/admin';
import '../admin.css';
import BrowserLoginViewport from './BrowserLoginViewport.vue';

const props = defineProps<{
  open: boolean;
  target?: { accountId: string; screenName: string | null; label: string | null; uid: string | null } | null;
}>();
const title = computed(() =>
  props.target ? t('admin.ui.onboarding.rescan') : t('admin.ui.onboarding.title'),
);
const emit = defineEmits<{ (e: 'close'): void; (e: 'added', accountId: string): void }>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

interface Session {
  id: number;
  mode?: string;
  status: string;
  qrImage: string | null;
  qrExpiresAt: number | null;
  accountId: string | null;
  error: string | null;
}

const label = ref('');
const session = ref<Session | null>(null);
const errorMsg = ref('');
const busy = ref(false);
const closing = ref(false);
const cancellationFailed = ref(false);

let creating: Promise<void> | undefined;
let generation = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollController: AbortController | undefined;

const errorCodeReasons: Record<string, string> = {
  MANUAL_VERIFICATION: 'manualVerification',
  UID_MISMATCH: 'uidMismatch',
  USE_RESCAN: 'useRescan',
  UID_TAKEN: 'uidTaken',
  ACCOUNT_BUSY: 'accountBusy',
  BROWSER_LAUNCH_FAILED: 'browserLaunchFailed',
  BROWSER_UNAVAILABLE: 'browserUnavailable',
  BROWSER_BUSY: 'browserBusy',
};

const statusText = computed<Record<string, string>>(
  (): Record<string, string> => ({
    pending:
      session.value?.mode === 'sms'
        ? t('admin.ui.onboarding.browserConnecting')
        : t('admin.ui.onboarding.pending'),
    launching:
      session.value?.mode === 'sms'
        ? t('admin.ui.onboarding.browserConnecting')
        : t('admin.ui.onboarding.launching'),
    awaiting_confirm: t('admin.ui.onboarding.awaitingConfirm'),
    awaiting_scan: t('admin.ui.onboarding.awaitingScan'),
    awaiting_code:
      session.value?.mode === 'sms'
        ? t('admin.ui.onboarding.awaitingBrowser')
        : t('admin.ui.onboarding.awaitingCode'),
    success: t('admin.ui.onboarding.success'),
    failed: t('admin.ui.onboarding.failed'),
    expired: t('admin.ui.onboarding.expired'),
    canceled: t('admin.ui.onboarding.canceled'),
  }),
);

const qrTimedOut = ref(false);
watch(
  () => session.value?.qrExpiresAt,
  (expires, _, onCleanup) => {
    qrTimedOut.value = Boolean(expires && expires * 1000 <= Date.now());
    if (expires && !qrTimedOut.value) {
      const timer = setTimeout(
        () => {
          qrTimedOut.value = true;
        },
        expires * 1000 - Date.now(),
      );
      onCleanup(() => clearTimeout(timer));
    }
  },
);

const displayStatus = computed(() =>
  qrTimedOut.value && ['awaiting_scan', 'awaiting_confirm'].includes(session.value?.status || '')
    ? 'expired'
    : (session.value?.status ?? ''),
);

const isBrowserSession = computed(() => session.value?.mode === 'sms');

function mapErrorReason(code: string | null | undefined): string {
  const key = code ? errorCodeReasons[code] : undefined;
  return t('admin.ui.onboarding.' + (key || 'failed'));
}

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
  generation++;
  label.value = '';
  session.value = null;
  errorMsg.value = '';
  busy.value = false;
  closing.value = false;
  cancellationFailed.value = false;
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
        if (data.session.status === 'failed') {
          errorMsg.value = mapErrorReason(data.session.error);
        }
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
    } finally {
      if (!controller.signal.aborted && props.open) pollTimer = setTimeout(poll, 2000);
    }
  };
  pollTimer = setTimeout(poll, 2000);
}

function onBrowserStatus(payload: {
  status: string;
  accountId?: string | null;
  error?: string | null;
}): void {
  if (!session.value) return;
  session.value = {
    ...session.value,
    status: payload.status,
    ...(payload.accountId ? { accountId: payload.accountId } : {}),
    ...(payload.error ? { error: payload.error } : {}),
  };
  if (payload.status === 'success' && payload.accountId) {
    emit('added', payload.accountId);
  } else if (payload.status === 'failed') {
    errorMsg.value = mapErrorReason(payload.error);
  }
}

function onBrowserError(message: string): void {
  if (!terminal(session.value?.status || '')) {
    errorMsg.value = message;
  }
}

function beginMode(mode: 'qr' | 'sms'): Promise<void> | undefined {
  if (busy.value || closing.value || cancellationFailed.value) return;
  creating = createSession(mode).finally(() => {
    creating = undefined;
  });
  return creating;
}

function retryCurrentMode(): void {
  void beginMode(isBrowserSession.value ? 'sms' : 'qr');
}

async function createSession(mode: 'qr' | 'sms'): Promise<void> {
  const attempt = ++generation;
  busy.value = true;
  errorMsg.value = '';
  stopPolling();
  try {
    const data = await createOnboardingSession<{ session: Session }>({
      mode,
      ...(props.target ? { targetAccountId: props.target.accountId } : { label: label.value.trim() }),
    });
    if (attempt !== generation || !props.open) {
      await cancelOnboardingSession(data.session.id).catch(() => undefined);
      return;
    }
    session.value = { ...data.session, mode };
    if (!closing.value && mode === 'qr') {
      await startPolling(data.session.id);
    }
  } catch (err: unknown) {
    if (err instanceof HttpError && err.code && errorCodeReasons[err.code]) {
      errorMsg.value = mapErrorReason(err.code);
    } else {
      errorMsg.value = localizedError(err, 'admin.ui.onboarding.failed');
    }
  } finally {
    busy.value = false;
  }
}

async function close(): Promise<void> {
  if (closing.value) return;
  closing.value = true;
  stopPolling();
  try {
    await creating;
    if (!props.open) return;
    const active = session.value;
    if (active && !terminal(active.status)) {
      const { session: confirmed } = await cancelOnboardingSession<{ session: Session }>(active.id);
      if (!props.open || session.value?.id !== active.id) return;
      if (confirmed?.id !== active.id || !terminal(confirmed.status)) throw new Error('unconfirmed');
      session.value = confirmed;
      if (confirmed.status === 'success') {
        cancellationFailed.value = false;
        errorMsg.value = t('admin.ui.onboarding.confirmedBeforeCancel');
        return;
      }
    }
    if (session.value?.status === 'success' && session.value.accountId)
      emit('added', session.value.accountId);
    else emit('close');
    reset();
  } catch {
    cancellationFailed.value = true;
    errorMsg.value = t('admin.ui.onboarding.cancelUnconfirmed');
  } finally {
    closing.value = false;
  }
}

function terminal(status: string) {
  return ['success', 'failed', 'expired', 'canceled'].includes(status);
}

function cleanupAttempt() {
  const active = session.value;
  if (active && !terminal(active.status)) void cancelOnboardingSession(active.id).catch(() => undefined);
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
      cleanupAttempt();
      reset();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onModalKeydown);
  stopPolling();
  cleanupAttempt();
});
</script>

<template>
  <div v-if="open" class="modal-overlay" @click.self="close">
    <div
      class="modal"
      :class="{ 'modal-wide': isBrowserSession && !terminal(displayStatus) }"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
    >
      <header class="modal-head">
        <h2>{{ title }}</h2>
        <button
          class="icon-btn"
          type="button"
          :aria-label="$t('common.close')"
          :disabled="closing"
          @click="close"
        >
          ✕
        </button>
      </header>

      <form class="modal-body" @submit.prevent="beginMode('qr')">
        <p v-if="target">
          {{
            $t('admin.ui.onboarding.rescanTarget', {
              account:
                (target.screenName || target.label || target.accountId) +
                ' (' +
                (target.uid || target.accountId) +
                ')',
            })
          }}
        </p>

        <!-- Step 1: choose method -->
        <template v-if="!session">
          <label v-if="!target" class="field">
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
            <button
              class="method-card"
              type="button"
              :disabled="busy || closing || cancellationFailed"
              @click="beginMode('qr')"
            >
              <div class="method-icon">▦</div>
              <div class="method-title">{{ $t('admin.ui.onboarding.qrLogin') }}</div>
              <div class="method-sub">{{ $t('admin.ui.onboarding.qrHelp') }}</div>
            </button>

            <button
              class="method-card"
              type="button"
              :disabled="busy || closing || cancellationFailed"
              @click="beginMode('sms')"
            >
              <div class="method-icon">⌨</div>
              <div class="method-title">{{ $t('admin.ui.onboarding.browserLogin') }}</div>
              <div class="method-sub">{{ $t('admin.ui.onboarding.browserHelp') }}</div>
            </button>
          </div>
        </template>

        <template v-else>
          <div class="progress">
            <div
              class="status-line"
              :class="{ ok: session?.status === 'success' }"
              role="status"
              aria-live="polite"
            >
              {{ statusText[displayStatus] ?? displayStatus }}
            </div>

            <BrowserLoginViewport
              v-if="isBrowserSession && !terminal(displayStatus)"
              :session-id="session.id"
              @status="onBrowserStatus"
              @error="onBrowserError"
            />

            <div v-else-if="session?.qrImage && displayStatus === 'awaiting_scan'" class="qr-wrap">
              <img :src="session.qrImage" :alt="$t('admin.ui.onboarding.qrAlt')" class="qr-img" />
              <p class="qr-hint">{{ $t('admin.ui.onboarding.qrHint') }}</p>
            </div>

            <button
              v-else-if="['failed', 'expired', 'canceled'].includes(displayStatus)"
              class="primary-btn"
              type="button"
              :disabled="busy || closing || cancellationFailed"
              @click="retryCurrentMode"
            >
              {{
                isBrowserSession ? $t('admin.ui.onboarding.retryBrowser') : $t('admin.ui.onboarding.retryQr')
              }}
            </button>
            <div v-else-if="session?.status === 'success'" class="success-mark">✓</div>

            <div v-else class="spinner" aria-hidden="true"></div>
          </div>
        </template>

        <button
          v-if="cancellationFailed"
          type="button"
          class="primary-btn"
          :disabled="closing"
          @click="close"
        >
          {{ $t('admin.ui.onboarding.retryCancel') }}
        </button>
        <p v-if="errorMsg" class="error" role="alert" aria-live="assertive">{{ errorMsg }}</p>
      </form>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 10040;
  background: rgb(15 23 42 / 52%);
  backdrop-filter: blur(4px);
  display: grid;
  place-items: center;
  padding: 20px;
}
.modal {
  width: min(720px, 100%);
  max-height: 94vh;
  overflow-y: auto;
  background: var(--color-panel, #fff);
  border: 1px solid var(--color-line);
  border-radius: 18px;
  box-shadow: 0 20px 60px rgb(0 0 0 / 25%);
  transition: width 160ms ease;
}
.modal.modal-wide {
  width: min(820px, 96vw);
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
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--color-muted);
  font-size: 15px;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
}
.icon-btn:hover {
  background: var(--color-surface-subtle, var(--color-wash));
  color: var(--color-ink);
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
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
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
  color: var(--color-ink);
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
</style>
