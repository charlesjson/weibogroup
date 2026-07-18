<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  createApiToken,
  destroyApiToken,
  listApiTokens,
  revokeApiToken,
  API_TOKEN_MAX_EXPIRY_SECONDS,
  type ApiTokenRecord,
  type ApiTokenScope,
  type ApiTokenStatus,
  type CreateApiTokenInput,
} from '../api/apiTokens';
import { formatTime } from '../utils/format';

const { t } = useI18n({ useScope: 'global' });
const tokens = ref<ApiTokenRecord[]>([]);
const loading = ref(true);
const listFailed = ref(false);
const tokenName = ref('');
const selectedScopes = ref<ApiTokenScope[]>(['api:read']);
const expiresLocal = ref('');
const creating = ref(false);
type FormErrorKey = 'nameRequired' | 'scopeRequired' | 'expiryInvalid' | 'expiryFuture' | 'expiryOutOfRange' | 'createFailed';
const formErrorKey = ref<FormErrorKey | null>(null);
const createdSecret = ref<string | null>(null);
type CopyFeedbackKey = 'copied' | 'copyFailed';
const copyFeedbackKey = ref<CopyFeedbackKey | null>(null);
const busyTokenId = ref<number | null>(null);
type ActionErrorKey = 'revokeFailed' | 'destroyFailed';
const actionErrorKey = ref<ActionErrorKey | null>(null);

const statusKeys: Record<ApiTokenStatus, string> = {
  active: 'admin.ui.apiTokens.statusActive',
  expired: 'admin.ui.apiTokens.statusExpired',
  revoked: 'admin.ui.apiTokens.statusRevoked',
};

const scopeKeys: Record<ApiTokenScope, string> = {
  'api:read': 'admin.ui.apiTokens.scopeRead',
  'api:write': 'admin.ui.apiTokens.scopeWrite',
};

function statusLabel(status: ApiTokenStatus): string {
  return t(statusKeys[status]);
}

function scopeLabel(scope: ApiTokenScope): string {
  return t(scopeKeys[scope]);
}

function optionalTime(seconds: number | null, emptyKey: string): string {
  return seconds === null ? t(emptyKey) : formatTime(seconds);
}

function parseLocalExpiry(value: string): number | undefined {
  if (value === '') return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return undefined;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText = '0'] = match;
  const year = Number.parseInt(yearText, 10);
  const month = Number.parseInt(monthText, 10);
  const day = Number.parseInt(dayText, 10);
  const hour = Number.parseInt(hourText, 10);
  const minute = Number.parseInt(minuteText, 10);
  const second = Number.parseInt(secondText, 10);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, 0);
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
    || date.getHours() !== hour
    || date.getMinutes() !== minute
    || date.getSeconds() !== second
  ) return undefined;
  const epochSeconds = Math.floor(date.getTime() / 1000);
  return Number.isSafeInteger(epochSeconds) ? epochSeconds : undefined;
}

async function submitToken(): Promise<void> {
  formErrorKey.value = null;
  copyFeedbackKey.value = null;
  const name = tokenName.value.trim();
  if (!name) {
    formErrorKey.value = 'nameRequired';
    return;
  }
  if (selectedScopes.value.length === 0) {
    formErrorKey.value = 'scopeRequired';
    return;
  }

  const hasExpiry = expiresLocal.value !== '';
  const expiresAt = parseLocalExpiry(expiresLocal.value);
  if (hasExpiry && expiresAt === undefined) {
    formErrorKey.value = 'expiryInvalid';
    return;
  }
  if (expiresAt !== undefined && expiresAt <= Math.floor(Date.now() / 1000)) {
    formErrorKey.value = 'expiryFuture';
    return;
  }
  if (expiresAt !== undefined && expiresAt > API_TOKEN_MAX_EXPIRY_SECONDS) {
    formErrorKey.value = 'expiryOutOfRange';
    return;
  }

  const input: CreateApiTokenInput = { name, scopes: [...selectedScopes.value] };
  if (expiresAt !== undefined) input.expiresAt = expiresAt;

  creating.value = true;
  try {
    const created = await createApiToken(input);
    createdSecret.value = created.token;
    tokenName.value = '';
    selectedScopes.value = ['api:read'];
    expiresLocal.value = '';
    await loadTokens();
  } catch {
    formErrorKey.value = 'createFailed';
  } finally {
    creating.value = false;
  }
}

function fallbackCopy(value: string): boolean {
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  return copied;
}

async function copyCreatedToken(): Promise<void> {
  const secret = createdSecret.value;
  if (!secret) return;
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(secret);
    else if (!fallbackCopy(secret)) throw new Error('copy failed');
    copyFeedbackKey.value = 'copied';
  } catch {
    copyFeedbackKey.value = fallbackCopy(secret) ? 'copied' : 'copyFailed';
  }
}

function dismissCreatedToken(): void {
  createdSecret.value = null;
  copyFeedbackKey.value = null;
}

async function revokeToken(token: ApiTokenRecord): Promise<void> {
  if (!window.confirm(t('admin.ui.apiTokens.confirmRevoke', { name: token.name }))) return;
  busyTokenId.value = token.id;
  actionErrorKey.value = null;
  try {
    await revokeApiToken(token.id);
    await loadTokens();
  } catch {
    actionErrorKey.value = 'revokeFailed';
  } finally {
    busyTokenId.value = null;
  }
}

async function destroyToken(token: ApiTokenRecord): Promise<void> {
  if (!window.confirm(t('admin.ui.apiTokens.confirmDestroy', { name: token.name }))) return;
  busyTokenId.value = token.id;
  actionErrorKey.value = null;
  try {
    await destroyApiToken(token.id);
    await loadTokens();
  } catch {
    actionErrorKey.value = 'destroyFailed';
  } finally {
    busyTokenId.value = null;
  }
}

async function loadTokens(): Promise<void> {
  loading.value = true;
  listFailed.value = false;
  try {
    tokens.value = await listApiTokens();
  } catch {
    listFailed.value = true;
  } finally {
    loading.value = false;
  }
}

onMounted(loadTokens);
</script>

<template>
  <section class="api-token-manager" aria-labelledby="api-token-title">
    <header class="token-page-header">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.apiTokens.accessKicker') }}</div>
        <h2 id="api-token-title">{{ $t('admin.ui.apiTokens.title') }}</h2>
        <p>{{ $t('admin.ui.apiTokens.description') }}</p>
      </div>
    </header>

    <section v-if="createdSecret" class="created-token" aria-labelledby="created-token-title">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.apiTokens.oneTimeKicker') }}</div>
        <h3 id="created-token-title">{{ $t('admin.ui.apiTokens.createdTitle') }}</h3>
        <p>{{ $t('admin.ui.apiTokens.createdWarning') }}</p>
      </div>
      <code class="created-token-value">{{ createdSecret }}</code>
      <div class="created-token-actions">
        <button type="button" class="admin-btn" @click="copyCreatedToken">{{ $t('admin.ui.apiTokens.copy') }}</button>
        <button type="button" class="token-secondary-button" @click="dismissCreatedToken">{{ $t('admin.ui.apiTokens.saved') }}</button>
        <span v-if="copyFeedbackKey" role="status" aria-live="polite">
          {{ $t(`admin.ui.apiTokens.${copyFeedbackKey}`) }}
        </span>
      </div>
    </section>

    <form class="token-create-form" @submit.prevent="submitToken">
      <div class="token-form-heading">
        <div>
          <div class="section-kicker">{{ $t('admin.ui.apiTokens.newCredentialKicker') }}</div>
          <h3>{{ $t('admin.ui.apiTokens.createTitle') }}</h3>
        </div>
        <button type="submit" class="admin-btn" :disabled="creating">
          {{ creating ? $t('admin.ui.apiTokens.creating') : $t('admin.ui.apiTokens.create') }}
        </button>
      </div>
      <div class="token-form-grid">
        <label class="token-field">
          <span>{{ $t('admin.ui.apiTokens.nameLabel') }}</span>
          <input
            v-model="tokenName"
            class="admin-control"
            type="text"
            maxlength="100"
            autocomplete="off"
            :placeholder="$t('admin.ui.apiTokens.namePlaceholder')"
          />
        </label>
        <fieldset class="token-scope-field">
          <legend>{{ $t('admin.ui.apiTokens.scopes') }}</legend>
          <label><input v-model="selectedScopes" type="checkbox" value="api:read" /> {{ $t('admin.ui.apiTokens.scopeRead') }}</label>
          <label><input v-model="selectedScopes" type="checkbox" value="api:write" /> {{ $t('admin.ui.apiTokens.scopeWrite') }}</label>
        </fieldset>
        <label class="token-field">
          <span>{{ $t('admin.ui.apiTokens.expiresAt') }}</span>
          <input v-model="expiresLocal" class="admin-control" type="datetime-local" />
          <small>{{ $t('admin.ui.apiTokens.expiryHint') }}</small>
        </label>
      </div>
      <div v-if="formErrorKey" class="admin-feedback error" role="alert">
        {{ $t(`admin.ui.apiTokens.${formErrorKey}`) }}
      </div>
    </form>

    <div v-if="actionErrorKey" class="admin-feedback error" role="alert">
      {{ $t(`admin.ui.apiTokens.${actionErrorKey}`) }}
    </div>

    <div v-if="loading" class="token-state" role="status">{{ $t('admin.ui.loading') }}</div>
    <div v-else-if="listFailed" class="token-state error" role="alert">
      {{ $t('admin.ui.apiTokens.loadFailed') }}
    </div>
    <div v-else-if="tokens.length === 0" class="token-state">{{ $t('admin.ui.apiTokens.empty') }}</div>
    <div v-else class="token-table-wrap">
      <table class="token-table">
        <thead>
          <tr>
            <th scope="col">{{ $t('admin.ui.apiTokens.name') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.prefix') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.scopes') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.status') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.createdAt') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.expiresAt') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.lastUsedAt') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="token in tokens" :key="token.id">
            <td class="token-name">{{ token.name }}</td>
            <td><code>{{ token.prefix }}</code></td>
            <td>
              <span v-for="scope in token.scopes" :key="scope" class="scope-badge">{{ scopeLabel(scope) }}</span>
            </td>
            <td><span class="status-badge" :class="`status-${token.status}`">{{ statusLabel(token.status) }}</span></td>
            <td>{{ formatTime(token.createdAt) }}</td>
            <td>{{ optionalTime(token.expiresAt, 'admin.ui.apiTokens.neverExpires') }}</td>
            <td>{{ optionalTime(token.lastUsedAt, 'admin.ui.apiTokens.neverUsed') }}</td>
            <td>
              <div class="token-row-actions">
                <button
                  v-if="token.status === 'active'"
                  type="button"
                  class="token-secondary-button"
                  :disabled="busyTokenId === token.id"
                  @click="revokeToken(token)"
                >{{ $t('admin.ui.apiTokens.revoke') }}</button>
                <button
                  type="button"
                  class="token-destroy-button"
                  :disabled="busyTokenId === token.id"
                  @click="destroyToken(token)"
                >{{ $t('admin.ui.apiTokens.destroy') }}</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.api-token-manager {
  min-height: 0;
  display: grid;
  align-content: start;
  gap: 20px;
  padding: clamp(20px, 2vw, 30px);
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
  overflow: auto;
}

.token-page-header {
  display: flex;
  align-items: start;
  justify-content: space-between;
  gap: 20px;
}

.token-page-header h2 { margin-top: 4px; }
.token-page-header p { margin-top: 6px; color: var(--color-muted); font-size: 12.5px; }

.section-kicker {
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--color-accent);
}

.created-token,
.token-create-form {
  display: grid;
  gap: 14px;
  padding: 18px;
  border: 1px solid var(--color-line);
  background: var(--color-surface);
}

.created-token {
  border-color: color-mix(in srgb, var(--color-accent) 50%, var(--color-line));
  background: color-mix(in srgb, var(--color-accent) 6%, var(--color-surface));
}

.created-token h3,
.token-create-form h3 { margin-top: 3px; font-size: 17px; }
.created-token p { margin-top: 4px; color: var(--color-muted); font-size: 12px; }

.created-token-value {
  display: block;
  max-width: 100%;
  padding: 12px 14px;
  border: 1px solid var(--color-line);
  background: var(--color-panel);
  font-family: var(--font-family-mono);
  font-size: 12px;
  overflow-wrap: anywhere;
  user-select: all;
}

.created-token-actions,
.token-form-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.created-token-actions { justify-content: flex-start; }
.created-token-actions span { color: var(--color-ok); font-size: 12px; }

.token-secondary-button {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 8px 12px;
  cursor: pointer;
}

.token-form-grid {
  display: grid;
  grid-template-columns: minmax(180px, 1.4fr) minmax(210px, 1fr) minmax(220px, 1fr);
  gap: 14px;
  align-items: start;
}

.token-field { display: grid; gap: 6px; }
.token-field > span,
.token-scope-field legend { color: var(--color-muted); font-size: 11px; font-weight: 600; }
.token-field small { color: var(--color-muted); font-size: 10.5px; }

.token-scope-field {
  display: flex;
  min-width: 0;
  gap: 14px;
  padding: 0;
  border: 0;
}

.token-scope-field legend { margin-bottom: 8px; }
.token-scope-field label { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }

.token-state {
  padding: 24px;
  border: 1px dashed var(--color-line);
  color: var(--color-muted);
  text-align: center;
}

.token-state.error { color: var(--color-danger); }

.token-table-wrap { overflow-x: auto; }

.token-table {
  width: 100%;
  min-width: 940px;
  border-collapse: collapse;
  font-size: 12px;
}

.token-table th,
.token-table td {
  padding: 12px 10px;
  border-bottom: 1px solid var(--color-line);
  text-align: left;
  vertical-align: middle;
}

.token-table th {
  color: var(--color-muted);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.token-name { font-weight: 650; }
.token-table code { font-family: var(--font-family-mono); font-size: 11px; }

.token-row-actions { display: flex; gap: 6px; }

.token-destroy-button {
  border: 1px solid color-mix(in srgb, var(--color-danger) 45%, var(--color-line));
  border-radius: 7px;
  background: transparent;
  color: var(--color-danger);
  padding: 8px 10px;
  white-space: nowrap;
  cursor: pointer;
}

.token-row-actions button:disabled { cursor: wait; opacity: 0.55; }

.scope-badge,
.status-badge {
  display: inline-flex;
  margin: 2px 4px 2px 0;
  padding: 3px 7px;
  border-radius: 999px;
  background: var(--color-wash);
  white-space: nowrap;
}

.status-active { color: var(--color-ok); }
.status-expired,
.status-revoked { color: var(--color-muted); }

@media (max-width: 980px) {
  .token-form-grid { grid-template-columns: 1fr; }
}
</style>
