<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import LocaleSwitcher from '../components/LocaleSwitcher.vue';
import { AUTHENTICATION_REQUIRED_EVENT, localizedError } from '../utils/api';
import { loginLocation, safeAuthenticationCallback } from '../utils/auth-continuation';
import { useAuthSession } from './useAuthSession';

const session: ReturnType<typeof useAuthSession> = useAuthSession();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const appVersion: string = __APP_VERSION__;
const username = ref<string>('');
const password = ref<string>('');
const confirmPassword = ref<string>('');
const busy = ref<boolean>(false);
const error = ref<string>('');
const registerMode = ref<boolean>(false);

const setupRequired = computed<boolean>(() => session.status.value?.setupRequired === true);
const lazycatSetupRequired = computed<boolean>(() => session.status.value?.lazycatSetupRequired === true);
const canRegister = computed<boolean>(() => session.status.value?.registrationEnabled === true);
const actionIsRegister = computed<boolean>(() => setupRequired.value || registerMode.value);

function currentRoute(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

function isLoginRoute(): boolean {
  return window.location.pathname === '/login';
}

function loginCallback(): string {
  return safeAuthenticationCallback(new URLSearchParams(window.location.search).get('callback'));
}

function continueAfterAuthentication(): void {
  if (!isLoginRoute()) return;
  // Production reloads /login with the new cookie; the server then owns the
  // 302. Vite's development fallback completes the same continuation below.
  window.location.replace(window.location.href);
}

async function submit(): Promise<void> {
  if (actionIsRegister.value && password.value !== confirmPassword.value) {
    error.value = t('auth.passwordMismatch');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    if (actionIsRegister.value) {
      await session.register({
        username: username.value,
        password: password.value,
      });
    } else {
      await session.login(username.value, password.value);
    }
    password.value = '';
    confirmPassword.value = '';
    continueAfterAuthentication();
  } catch (cause: unknown) {
    error.value = localizedError(cause);
  } finally {
    busy.value = false;
  }
}

function onAuthenticationRequired(): void {
  error.value = '';
  session.expire();
  if (!isLoginRoute()) window.location.replace(loginLocation(currentRoute()));
}

onMounted(() => {
  window.addEventListener(AUTHENTICATION_REQUIRED_EVENT, onAuthenticationRequired);
  void session
    .restore()
    .then(() => {
      if (session.user.value && isLoginRoute()) window.location.replace(loginCallback());
      else if (!session.user.value && !isLoginRoute()) window.location.replace(loginLocation(currentRoute()));
    })
    .catch((cause) => {
      error.value = localizedError(cause);
    });
});
onUnmounted(() => window.removeEventListener(AUTHENTICATION_REQUIRED_EVENT, onAuthenticationRequired));
</script>

<template>
  <div v-if="session.checking.value" class="auth-loading">{{ t('auth.checking') }}</div>
  <div v-else-if="session.user.value" class="auth-content">
    <slot :user="session.user.value" />
    <div class="auth-session-badge">
      <span>{{ session.user.value.username }}</span>
      <small>{{ session.user.value.role === 'admin' ? t('auth.admin') : t('auth.user') }}</small>
      <button type="button" @click="session.logout">{{ t('auth.logout') }}</button>
    </div>
  </div>
  <main v-else class="auth-shell">
    <form class="auth-card" @submit.prevent="submit">
      <header>
        <div>
          <div class="auth-kicker">
            WeiboGroup <span class="app-version">{{ t('common.version', { version: appVersion }) }}</span>
          </div>
          <h1>
            {{
              setupRequired
                ? t('auth.setupTitle')
                : actionIsRegister
                  ? t('auth.registerTitle')
                  : t('auth.loginTitle')
            }}
          </h1>
        </div>
        <LocaleSwitcher />
      </header>
      <p>
        {{
          lazycatSetupRequired
            ? t('auth.lazycatSetupHelp')
            : setupRequired
              ? t('auth.setupHelp')
              : actionIsRegister
                ? t('auth.registerHelp')
                : t('auth.loginHelp')
        }}
      </p>
      <a
        v-if="session.status.value?.lazycatSsoEnabled && !session.status.value?.lazycatLinkPending"
        class="auth-submit auth-sso"
        :href="`/auth/lazycat/login?callback=${encodeURIComponent(loginCallback())}`"
        >{{ t('auth.lazycatLogin') }}</a
      >
      <p v-if="session.status.value?.lazycatLinkPending">{{ t('auth.lazycatLinkHelp') }}</p>
      <template v-if="!lazycatSetupRequired">
        <label>
          <span>{{ t('auth.username') }}</span>
          <input
            v-model="username"
            name="username"
            autocomplete="username"
            minlength="3"
            maxlength="32"
            required
          />
        </label>
        <label>
          <span>{{ t('auth.password') }}</span>
          <input
            v-model="password"
            name="password"
            type="password"
            :autocomplete="actionIsRegister ? 'new-password' : 'current-password'"
            minlength="12"
            maxlength="256"
            required
          />
        </label>
        <label v-if="actionIsRegister">
          <span>{{ t('auth.confirmPassword') }}</span>
          <input
            v-model="confirmPassword"
            name="confirmPassword"
            type="password"
            autocomplete="new-password"
            minlength="12"
            maxlength="256"
            required
          />
        </label>
        <div v-if="error" class="auth-error" role="alert">{{ error }}</div>
        <button class="auth-submit" type="submit" :disabled="busy">
          {{
            busy
              ? t('auth.working')
              : setupRequired
                ? t('auth.setup')
                : actionIsRegister
                  ? t('auth.register')
                  : t('auth.login')
          }}
        </button>
      </template>
      <button
        v-if="!setupRequired && canRegister"
        class="auth-switch"
        type="button"
        @click="
          registerMode = !registerMode;
          error = '';
        "
      >
        {{ registerMode ? t('auth.useLogin') : t('auth.useRegister') }}
      </button>
    </form>
  </main>
</template>

<style scoped>
.auth-content {
  min-height: 100vh;
}
.auth-loading,
.auth-shell {
  display: grid;
  min-height: 100vh;
  place-items: center;
  padding: 24px;
  background: var(--body-bg);
  color: var(--color-ink);
}
.auth-card {
  width: min(100%, 440px);
  display: grid;
  gap: 16px;
  padding: 28px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  box-shadow: 0 18px 60px rgb(45 34 25 / 12%);
}
.auth-card header {
  display: flex;
  justify-content: space-between;
  gap: 20px;
  align-items: flex-start;
}
.auth-card h1 {
  margin: 5px 0 0;
  font-size: 24px;
}
.auth-kicker {
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}
.app-version {
  margin-left: 6px;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0;
  text-transform: none;
}
.auth-card p {
  margin: 0;
  color: var(--color-muted);
  font-size: 13px;
  line-height: 1.65;
}
.auth-card label {
  display: grid;
  gap: 7px;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 700;
}
.auth-card input {
  width: 100%;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 11px 12px;
  background: var(--color-wash);
  color: var(--color-ink);
  font: inherit;
}
.auth-card input:focus {
  border-color: var(--color-accent);
  outline: 2px solid rgb(181 63 55 / 16%);
}
.auth-error {
  color: var(--color-danger);
  font-size: 12px;
}
.auth-submit {
  border: 0;
  border-radius: 7px;
  padding: 11px 16px;
  background: var(--color-accent);
  color: white;
  font: inherit;
  font-weight: 700;
  cursor: pointer;
}
.auth-submit:disabled {
  cursor: wait;
  opacity: 0.65;
}
.auth-sso {
  text-align: center;
  text-decoration: none;
}
.auth-switch {
  border: 0;
  background: transparent;
  color: var(--color-accent);
  cursor: pointer;
}
.auth-session-badge {
  position: fixed;
  z-index: 1000;
  left: 14px;
  bottom: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-panel) 94%, transparent);
  box-shadow: 0 5px 20px rgb(0 0 0 / 10%);
  font-size: 11px;
}
.auth-session-badge small {
  color: var(--color-muted);
}
.auth-session-badge button {
  border: 0;
  border-radius: 5px;
  padding: 4px 7px;
  background: var(--color-wash);
  color: var(--color-ink);
  cursor: pointer;
}

/* On phones the floating badge overlaps the composer and the AI sheet; it is
   hidden so the bottom corners stay tappable. */
@media (max-width: 640px) {
  .auth-session-badge {
    display: none;
  }
}
</style>
