<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import {
  createApiToken,
  destroyApiToken,
  listApiTokenAudit,
  listApiTokens,
  revokeApiToken,
  API_TOKEN_MAX_EXPIRY_SECONDS,
  type ApiTokenRecord,
  type ApiTokenAuditRecord,
  type ApiTokenAuditOutcome,
  type ApiTokenScope,
  type ApiTokenStatus,
  type CreateApiTokenInput,
} from '../api/apiTokens';
import { formatNumber, formatTime } from '../utils/format';
import { copyToClipboard } from '../utils/clipboard';
import { requestConfirm } from './confirm-dialog';
import {
  getSemanticSearchStatus,
  reindexSemanticSearch,
  runSemanticSearchIndex,
  type SemanticSearchStatus,
} from '../api/semanticSearch';

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const tokens = ref<ApiTokenRecord[]>([]);
const loading = ref<boolean>(true);
const listFailed = ref<boolean>(false);
const tokenName = ref<string>('');
const selectedScopes = ref<ApiTokenScope[]>(['api:read']);
const expiresLocal = ref<string>('');
const creating = ref<boolean>(false);
type FormErrorKey =
  | 'nameRequired'
  | 'scopeRequired'
  | 'expiryInvalid'
  | 'expiryFuture'
  | 'expiryOutOfRange'
  | 'createFailed';
const formErrorKey = ref<FormErrorKey | null>(null);
const createdSecret = ref<string | null>(null);
type CopyFeedbackKey = 'copied' | 'copyFailed';
const copyFeedbackKey = ref<CopyFeedbackKey | null>(null);
const busyTokenId = ref<number | null>(null);
type ActionErrorKey = 'revokeFailed' | 'destroyFailed';
const actionErrorKey = ref<ActionErrorKey | null>(null);
const auditToken = ref<ApiTokenRecord | null>(null);
const auditLogs = ref<ApiTokenAuditRecord[]>([]);
const auditTotal = ref<number>(0);
const auditPage = ref<number>(0);
const auditOutcome = ref<ApiTokenAuditOutcome>('all');
const auditLoading = ref<boolean>(false);
const auditError = ref<boolean>(false);
const AUDIT_PAGE_SIZE = 50 satisfies number;
const AUDIT_OUTCOMES = ['all', 'success', 'error'] as const satisfies readonly ApiTokenAuditOutcome[];
let auditRequestSequence: number = 0;
let tokensRequestSequence: number = 0;
let semanticRequestSequence: number = 0;
let semanticAbortController: AbortController | null = null;
let semanticPollTimer: ReturnType<typeof setInterval> | null = null;
const semanticStatus = ref<SemanticSearchStatus | null>(null);
const semanticLoading = ref<boolean>(true);
const semanticLoadError = ref<boolean>(false);
const semanticAction = ref<'run' | 'reindex' | null>(null);
type SemanticActionError = 'runFailed' | 'reindexFailed';
const semanticActionError = ref<SemanticActionError | null>(null);
const semanticActionNotice = ref<string>('');

const semanticProgress = computed(() => {
  const s = semanticStatus.value;
  if (!s || s.eligible <= 0) return { readyPct: 0, pendingPct: 0, failedPct: 0 };
  const total = Math.max(s.eligible, s.ready + s.pending + s.failed, 1);
  return {
    readyPct: Math.min(100, (s.ready / total) * 100),
    pendingPct: Math.min(100, (s.pending / total) * 100),
    failedPct: Math.min(100, (s.failed / total) * 100),
  };
});

const semanticUpToDate = computed<boolean>(
  () =>
    Boolean(
      semanticStatus.value?.enabled &&
        semanticStatus.value.pending === 0 &&
        semanticStatus.value.failed === 0,
    ),
);

const statusKeys: Record<ApiTokenStatus, string> = {
  active: 'admin.ui.apiTokens.statusActive',
  expired: 'admin.ui.apiTokens.statusExpired',
  revoked: 'admin.ui.apiTokens.statusRevoked',
};

const scopeKeys: Record<ApiTokenScope, string> = {
  'api:read': 'admin.ui.apiTokens.scopeRead',
  'api:write': 'admin.ui.apiTokens.scopeWrite',
};

const auditOutcomeKeys: Record<ApiTokenAuditOutcome, string> = {
  all: 'admin.ui.apiTokens.auditOutcomeAll',
  success: 'admin.ui.apiTokens.auditOutcomeSuccess',
  error: 'admin.ui.apiTokens.auditOutcomeError',
};

const semanticActionErrorKeys: Record<SemanticActionError, string> = {
  runFailed: 'admin.ui.apiTokens.semanticRunFailed',
  reindexFailed: 'admin.ui.apiTokens.semanticReindexFailed',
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

function percentage(value: number): string {
  return `${(value * 100).toFixed(value > 0 && value < 0.01 ? 2 : 1)}%`;
}

function duration(value: number | null): string {
  if (value === null) return '—';
  const fractionDigits: 0 | 1 | 2 = value < 10 ? 2 : value < 100 ? 1 : 0;
  return `${value.toFixed(fractionDigits)} ms`;
}

function auditPages(): number {
  return Math.max(1, Math.ceil(auditTotal.value / AUDIT_PAGE_SIZE));
}

async function loadSemanticStatus(silent = false): Promise<void> {
  semanticAbortController?.abort();
  const controller = new AbortController();
  semanticAbortController = controller;
  const sequence = ++semanticRequestSequence;
  if (!silent) semanticLoading.value = true;
  semanticLoadError.value = false;
  try {
    const result = await getSemanticSearchStatus(controller.signal);
    if (sequence !== semanticRequestSequence) return;
    semanticStatus.value = result;
  } catch (error: unknown) {
    if (controller.signal.aborted || sequence !== semanticRequestSequence) return;
    if (!silent) semanticLoadError.value = true;
  } finally {
    if (sequence === semanticRequestSequence && !silent) semanticLoading.value = false;
  }
}

async function runSemanticIndex(): Promise<void> {
  semanticAction.value = 'run';
  semanticActionError.value = null;
  semanticActionNotice.value = '';
  try {
    const res = await runSemanticSearchIndex();
    semanticStatus.value = res.status;
    semanticActionNotice.value = t('admin.ui.apiTokens.semanticRunDone', {
      count: formatNumber(res.indexed),
    });
  } catch {
    semanticActionError.value = 'runFailed';
  } finally {
    semanticAction.value = null;
  }
}

async function reindexSemanticIndex(): Promise<void> {
  if (!(await requestConfirm(t('admin.ui.apiTokens.semanticConfirmReindex')))) return;
  semanticAction.value = 'reindex';
  semanticActionError.value = null;
  semanticActionNotice.value = '';
  try {
    const res = await reindexSemanticSearch();
    semanticStatus.value = res.status;
    semanticActionNotice.value = t('admin.ui.apiTokens.semanticReindexDone', {
      count: formatNumber(res.reset),
    });
  } catch {
    semanticActionError.value = 'reindexFailed';
  } finally {
    semanticAction.value = null;
  }
}

function stopSemanticPoll(): void {
  if (semanticPollTimer !== null) {
    clearInterval(semanticPollTimer);
    semanticPollTimer = null;
  }
}

function syncSemanticPoll(): void {
  const shouldPoll =
    Boolean(semanticStatus.value?.enabled) &&
    (semanticStatus.value?.pending ?? 0) > 0 &&
    semanticAction.value === null &&
    !document.hidden;
  if (shouldPoll && semanticPollTimer === null) {
    semanticPollTimer = setInterval(() => {
      if (!document.hidden && semanticAction.value === null) void loadSemanticStatus(true);
    }, 10_000);
  } else if (!shouldPoll) {
    stopSemanticPoll();
  }
}

watch(
  () => [semanticStatus.value?.enabled, semanticStatus.value?.pending, semanticAction.value],
  syncSemanticPoll,
);

function onSemanticVisibilityChange(): void {
  if (!document.hidden && semanticStatus.value?.enabled && semanticStatus.value.pending > 0) {
    void loadSemanticStatus(true);
  }
  syncSemanticPoll();
}

function parseLocalExpiry(value: string): number | undefined {
  if (value === '') return undefined;
  const match: RegExpExecArray | null = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return undefined;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText = '0']: RegExpExecArray = match;
  const year: number = Number.parseInt(yearText, 10);
  const month: number = Number.parseInt(monthText, 10);
  const day: number = Number.parseInt(dayText, 10);
  const hour: number = Number.parseInt(hourText, 10);
  const minute: number = Number.parseInt(minuteText, 10);
  const second: number = Number.parseInt(secondText, 10);
  const date: Date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, 0);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  )
    return undefined;
  const epochSeconds: number = Math.floor(date.getTime() / 1000);
  return Number.isSafeInteger(epochSeconds) ? epochSeconds : undefined;
}

async function submitToken(): Promise<void> {
  formErrorKey.value = null;
  copyFeedbackKey.value = null;
  const name: string = tokenName.value.trim();
  if (!name) {
    formErrorKey.value = 'nameRequired';
    return;
  }
  if (selectedScopes.value.length === 0) {
    formErrorKey.value = 'scopeRequired';
    return;
  }

  const hasExpiry: boolean = expiresLocal.value !== '';
  const expiresAt: number | undefined = parseLocalExpiry(expiresLocal.value);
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
    const created: Awaited<ReturnType<typeof createApiToken>> = await createApiToken(input);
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

async function copyCreatedToken(): Promise<void> {
  const secret: string | null = createdSecret.value;
  if (!secret) return;
  try {
    await copyToClipboard(secret);
    copyFeedbackKey.value = 'copied';
  } catch {
    copyFeedbackKey.value = 'copyFailed';
  }
}

function dismissCreatedToken(): void {
  createdSecret.value = null;
  copyFeedbackKey.value = null;
}

async function revokeToken(token: ApiTokenRecord): Promise<void> {
  if (!(await requestConfirm(t('admin.ui.apiTokens.confirmRevoke', { name: token.name })))) return;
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
  if (!(await requestConfirm(t('admin.ui.apiTokens.confirmDestroy', { name: token.name })))) return;
  busyTokenId.value = token.id;
  actionErrorKey.value = null;
  try {
    await destroyApiToken(token.id);
    if (auditToken.value?.id === token.id) closeAudit();
    await loadTokens();
  } catch {
    actionErrorKey.value = 'destroyFailed';
  } finally {
    busyTokenId.value = null;
  }
}

async function loadAudit(): Promise<void> {
  const token: typeof auditToken.value = auditToken.value;
  if (!token) return;
  const requestSequence: number = ++auditRequestSequence;
  auditLoading.value = true;
  auditError.value = false;
  try {
    const result: Awaited<ReturnType<typeof listApiTokenAudit>> = await listApiTokenAudit(token.id, {
      limit: AUDIT_PAGE_SIZE,
      offset: auditPage.value * AUDIT_PAGE_SIZE,
      outcome: auditOutcome.value,
    });
    if (requestSequence !== auditRequestSequence || auditToken.value?.id !== token.id) return;
    auditToken.value = result.token;
    auditLogs.value = result.logs;
    auditTotal.value = result.total;
  } catch {
    if (requestSequence !== auditRequestSequence || auditToken.value?.id !== token.id) return;
    auditError.value = true;
  } finally {
    if (requestSequence === auditRequestSequence) auditLoading.value = false;
  }
}

async function openAudit(token: ApiTokenRecord): Promise<void> {
  auditToken.value = token;
  auditPage.value = 0;
  auditOutcome.value = 'all';
  await loadAudit();
}

function closeAudit(): void {
  auditRequestSequence += 1;
  auditToken.value = null;
  auditLogs.value = [];
  auditTotal.value = 0;
  auditPage.value = 0;
  auditOutcome.value = 'all';
  auditLoading.value = false;
  auditError.value = false;
}

async function setAuditOutcome(value: ApiTokenAuditOutcome): Promise<void> {
  if (value === auditOutcome.value || auditLoading.value) return;
  auditOutcome.value = value;
  auditPage.value = 0;
  await loadAudit();
}

async function previousAuditPage(): Promise<void> {
  if (auditLoading.value || auditPage.value === 0) return;
  auditPage.value -= 1;
  await loadAudit();
}

async function nextAuditPage(): Promise<void> {
  if (auditLoading.value || auditPage.value >= auditPages() - 1) return;
  auditPage.value += 1;
  await loadAudit();
}

async function loadTokens(): Promise<void> {
  const sequence = ++tokensRequestSequence;
  loading.value = true;
  listFailed.value = false;
  try {
    const result = await listApiTokens();
    if (sequence !== tokensRequestSequence) return;
    tokens.value = result;
  } catch {
    if (sequence !== tokensRequestSequence) return;
    listFailed.value = true;
  } finally {
    if (sequence === tokensRequestSequence) loading.value = false;
  }
}

onMounted(() => {
  void loadTokens();
  void loadSemanticStatus();
  document.addEventListener('visibilitychange', onSemanticVisibilityChange);
});

onUnmounted(() => {
  auditRequestSequence += 1;
  tokensRequestSequence += 1;
  semanticRequestSequence += 1;
  semanticAbortController?.abort();
  stopSemanticPoll();
  document.removeEventListener('visibilitychange', onSemanticVisibilityChange);
});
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

    <section class="semantic-panel" aria-labelledby="semantic-search-title">
      <header class="semantic-head">
        <div>
          <div class="section-kicker">{{ $t('admin.ui.apiTokens.semanticKicker') }}</div>
          <h3 id="semantic-search-title">{{ $t('admin.ui.apiTokens.semanticTitle') }}</h3>
          <p>{{ $t('admin.ui.apiTokens.semanticDescription') }}</p>
        </div>
        <div class="semantic-actions">
          <button
            type="button"
            class="token-secondary-button"
            :disabled="semanticLoading || semanticAction !== null"
            @click="loadSemanticStatus(false)"
          >
            {{ $t('admin.ui.refresh') }}
          </button>
          <button
            type="button"
            class="token-secondary-button"
            :disabled="!semanticStatus?.enabled || semanticAction !== null || semanticUpToDate"
            :title="semanticUpToDate ? $t('admin.ui.apiTokens.semanticUpToDateHint') : undefined"
            @click="runSemanticIndex"
          >
            {{
              semanticAction === 'run'
                ? $t('admin.ui.apiTokens.semanticRunning')
                : $t('admin.ui.apiTokens.semanticRun')
            }}
          </button>
          <button
            type="button"
            class="token-destroy-button"
            :disabled="!semanticStatus?.enabled || semanticAction !== null"
            @click="reindexSemanticIndex"
          >
            {{
              semanticAction === 'reindex'
                ? $t('admin.ui.apiTokens.semanticReindexing')
                : $t('admin.ui.apiTokens.semanticReindex')
            }}
          </button>
        </div>
      </header>
      <div v-if="semanticLoading" class="token-state">{{ $t('common.loading') }}</div>
      <div v-else-if="semanticLoadError" class="token-state error">
        {{ $t('admin.ui.apiTokens.semanticLoadFailed') }}
      </div>
      <template v-else-if="semanticStatus">
        <div class="semantic-status-line">
          <span class="status-badge" :class="semanticStatus.enabled ? 'status-active' : 'status-revoked'">
            {{
              $t(
                semanticStatus.enabled
                  ? 'admin.ui.apiTokens.semanticEnabled'
                  : 'admin.ui.apiTokens.semanticDisabled',
              )
            }}
          </span>
          <code>{{ semanticStatus.model }}</code>
          <span>{{ semanticStatus.dimensions }}d</span>
        </div>
        <div
          v-if="semanticStatus.eligible > 0"
          class="semantic-progress-track"
          role="progressbar"
          :aria-label="$t('admin.ui.apiTokens.semanticCoverage')"
          :aria-valuenow="Math.round(semanticStatus.coverage * 100)"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <span class="semantic-progress-ready" :style="{ width: `${semanticProgress.readyPct}%` }" />
          <span class="semantic-progress-pending" :style="{ width: `${semanticProgress.pendingPct}%` }" />
          <span class="semantic-progress-failed" :style="{ width: `${semanticProgress.failedPct}%` }" />
        </div>
        <div class="semantic-metrics">
          <div>
            <span>{{ $t('admin.ui.apiTokens.semanticCoverage') }}</span
            ><strong>{{ percentage(semanticStatus.coverage) }}</strong>
          </div>
          <div>
            <span>{{ $t('admin.ui.apiTokens.semanticReady') }}</span
            ><strong>{{ formatNumber(semanticStatus.ready) }}</strong>
          </div>
          <div>
            <span>{{ $t('admin.ui.apiTokens.semanticPending') }}</span
            ><strong>{{ formatNumber(semanticStatus.pending) }}</strong>
          </div>
          <div>
            <span>{{ $t('admin.ui.apiTokens.semanticFailed') }}</span
            ><strong :class="{ 'metric-error': semanticStatus.failed > 0 }">{{
              formatNumber(semanticStatus.failed)
            }}</strong>
          </div>
          <div>
            <span>{{ $t('admin.ui.apiTokens.semanticEligible') }}</span
            ><strong>{{ formatNumber(semanticStatus.eligible) }}</strong>
          </div>
          <div>
            <span>{{ $t('admin.ui.apiTokens.semanticLastRun') }}</span
            ><strong>
              {{ optionalTime(semanticStatus.lastRunAt, 'admin.ui.apiTokens.neverUsed') }}
              <small v-if="semanticStatus.lastIndexedCount > 0" class="semantic-indexed-delta">
                (+{{ formatNumber(semanticStatus.lastIndexedCount) }})
              </small>
            </strong>
          </div>
        </div>
        <div v-if="semanticActionNotice" class="admin-feedback" role="status" aria-live="polite">
          {{ semanticActionNotice }}
        </div>
        <p v-if="!semanticStatus.enabled" class="semantic-hint">
          {{ $t('admin.ui.apiTokens.semanticDisabledHint') }}
        </p>
        <p v-if="semanticStatus.lastError" class="semantic-error-detail">
          <code>{{ semanticStatus.lastError }}</code>
        </p>
        <div v-if="semanticActionError" class="admin-feedback error" role="alert">
          {{ $t(semanticActionErrorKeys[semanticActionError]) }}
        </div>
      </template>
    </section>

    <section v-if="createdSecret" class="created-token" aria-labelledby="created-token-title">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.apiTokens.oneTimeKicker') }}</div>
        <h3 id="created-token-title">{{ $t('admin.ui.apiTokens.createdTitle') }}</h3>
        <p>{{ $t('admin.ui.apiTokens.createdWarning') }}</p>
      </div>
      <code class="created-token-value">{{ createdSecret }}</code>
      <div class="created-token-actions">
        <button type="button" class="admin-btn" @click="copyCreatedToken">
          {{ $t('admin.ui.apiTokens.copy') }}
        </button>
        <button type="button" class="token-secondary-button" @click="dismissCreatedToken">
          {{ $t('admin.ui.apiTokens.saved') }}
        </button>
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
          <label
            ><input v-model="selectedScopes" type="checkbox" value="api:read" />
            {{ $t('admin.ui.apiTokens.scopeRead') }}</label
          >
          <label
            ><input v-model="selectedScopes" type="checkbox" value="api:write" />
            {{ $t('admin.ui.apiTokens.scopeWrite') }}</label
          >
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
            <th scope="col">{{ $t('admin.ui.apiTokens.requestCount') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.errorRate') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.averageLatency') }}</th>
            <th scope="col">{{ $t('admin.ui.apiTokens.actions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="token in tokens" :key="token.id">
            <td class="token-name">{{ token.name }}</td>
            <td>
              <code>{{ token.prefix }}</code>
            </td>
            <td>
              <span v-for="scope in token.scopes" :key="scope" class="scope-badge">{{
                scopeLabel(scope)
              }}</span>
            </td>
            <td>
              <span class="status-badge" :class="`status-${token.status}`">{{
                statusLabel(token.status)
              }}</span>
            </td>
            <td>{{ formatTime(token.createdAt) }}</td>
            <td>{{ optionalTime(token.expiresAt, 'admin.ui.apiTokens.neverExpires') }}</td>
            <td>{{ optionalTime(token.lastUsedAt, 'admin.ui.apiTokens.neverUsed') }}</td>
            <td>
              {{ formatNumber(token.requestCount) }}
              <small v-if="token.lastStatusCode !== null" class="last-status"
                >HTTP {{ token.lastStatusCode }}</small
              >
            </td>
            <td :class="{ 'metric-error': token.errorCount > 0 }">{{ percentage(token.errorRate) }}</td>
            <td>{{ duration(token.averageDurationMs) }}</td>
            <td>
              <div class="token-row-actions">
                <button
                  type="button"
                  class="token-secondary-button"
                  :disabled="busyTokenId === token.id"
                  @click="openAudit(token)"
                >
                  {{ $t('admin.ui.apiTokens.audit') }}
                </button>
                <button
                  v-if="token.status === 'active'"
                  type="button"
                  class="token-secondary-button"
                  :disabled="busyTokenId === token.id"
                  @click="revokeToken(token)"
                >
                  {{ $t('admin.ui.apiTokens.revoke') }}
                </button>
                <button
                  type="button"
                  class="token-destroy-button"
                  :disabled="busyTokenId === token.id"
                  @click="destroyToken(token)"
                >
                  {{ $t('admin.ui.apiTokens.destroy') }}
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <section v-if="auditToken" class="audit-panel" aria-labelledby="token-audit-title">
      <header class="audit-head">
        <div>
          <div class="section-kicker">{{ $t('admin.ui.apiTokens.auditKicker') }}</div>
          <h3 id="token-audit-title">{{ $t('admin.ui.apiTokens.auditTitle', { name: auditToken.name }) }}</h3>
          <p>
            {{
              $t('admin.ui.apiTokens.auditSummary', {
                calls: formatNumber(auditToken.requestCount),
                errors: formatNumber(auditToken.errorCount),
              })
            }}
          </p>
        </div>
        <button type="button" class="token-secondary-button" @click="closeAudit">
          {{ $t('common.close') }}
        </button>
      </header>
      <div class="audit-controls">
        <button
          v-for="option in AUDIT_OUTCOMES"
          :key="option"
          type="button"
          :disabled="auditLoading"
          :aria-pressed="auditOutcome === option"
          :class="{ active: auditOutcome === option }"
          @click="setAuditOutcome(option)"
        >
          {{ $t(auditOutcomeKeys[option]) }}
        </button>
        <button type="button" class="token-secondary-button" :disabled="auditLoading" @click="loadAudit">
          {{ $t('admin.ui.refresh') }}
        </button>
      </div>
      <div v-if="auditLoading" class="token-state">{{ $t('common.loading') }}</div>
      <div v-else-if="auditError" class="token-state error">
        {{ $t('admin.ui.apiTokens.auditLoadFailed') }}
      </div>
      <div v-else-if="auditLogs.length === 0" class="token-state">
        {{ $t('admin.ui.apiTokens.auditEmpty') }}
      </div>
      <div v-else class="audit-table-wrap">
        <table class="audit-table">
          <thead>
            <tr>
              <th>{{ $t('admin.ui.apiTokens.auditTime') }}</th>
              <th>operationId</th>
              <th>{{ $t('admin.ui.apiTokens.auditRoute') }}</th>
              <th>{{ $t('admin.ui.apiTokens.auditScope') }}</th>
              <th>{{ $t('admin.ui.apiTokens.auditStatus') }}</th>
              <th>{{ $t('admin.ui.apiTokens.auditLatency') }}</th>
              <th>requestId</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="log in auditLogs" :key="log.id">
              <td class="nowrap">{{ formatTime(log.createdAt) }}</td>
              <td>
                <code>{{ log.operationId ?? '—' }}</code>
              </td>
              <td>
                <code>{{ log.method }} {{ log.route }}</code>
              </td>
              <td>{{ [log.accountId, log.groupId].filter(Boolean).join(' / ') || '—' }}</td>
              <td :class="{ 'metric-error': log.statusCode >= 400 }">
                HTTP {{ log.statusCode }}<small v-if="log.errorCode">{{ log.errorCode }}</small>
              </td>
              <td>{{ log.durationMs }} ms</td>
              <td>
                <code>{{ log.requestId }}</code>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="auditPages() > 1" class="audit-pager">
        <button type="button" :disabled="auditLoading || auditPage === 0" @click="previousAuditPage">
          {{ $t('admin.ui.previous') }}
        </button>
        <span>{{ auditPage + 1 }} / {{ auditPages() }}</span>
        <button
          type="button"
          :disabled="auditLoading || auditPage >= auditPages() - 1"
          @click="nextAuditPage"
        >
          {{ $t('admin.ui.next') }}
        </button>
      </div>
    </section>
  </section>
</template>

<style scoped>
.api-token-manager {
  min-height: 0;
  display: grid;
  grid-auto-rows: max-content;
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

.token-page-header h2 {
  margin-top: 4px;
}
.token-page-header p {
  margin-top: 6px;
  color: var(--color-muted);
  font-size: 12.5px;
}

.section-kicker {
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--color-accent);
}

.created-token,
.token-create-form,
.semantic-panel {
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
.token-create-form h3,
.semantic-panel h3 {
  margin-top: 3px;
  font-size: 17px;
}
.created-token p {
  margin-top: 4px;
  color: var(--color-muted);
  font-size: 12px;
}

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
.token-form-heading,
.semantic-head,
.semantic-actions,
.semantic-status-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.created-token-actions {
  justify-content: flex-start;
}
.created-token-actions span {
  color: var(--color-ok);
  font-size: 12px;
}

.semantic-head {
  align-items: flex-start;
}
.semantic-head p {
  margin-top: 4px;
  color: var(--color-muted);
  font-size: 12px;
}
.semantic-actions {
  justify-content: flex-end;
  flex-wrap: wrap;
}
.semantic-status-line {
  justify-content: flex-start;
  color: var(--color-muted);
  font-size: 11px;
}
.semantic-status-line code {
  color: var(--color-ink);
  font-family: var(--font-family-mono);
}
.semantic-progress-track {
  display: flex;
  height: 7px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--color-wash);
  border: 1px solid var(--color-line);
}
.semantic-progress-ready {
  background: var(--color-ok);
  transition: width 240ms ease;
}
.semantic-progress-pending {
  background: var(--color-accent);
  opacity: 0.45;
  transition: width 240ms ease;
}
.semantic-progress-failed {
  background: var(--color-danger);
  transition: width 240ms ease;
}
.semantic-indexed-delta {
  margin-left: 4px;
  color: var(--color-ok);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 600;
}
.semantic-metrics {
  display: grid;
  grid-template-columns: repeat(6, minmax(100px, 1fr));
  gap: 10px;
}
.semantic-metrics > div {
  display: grid;
  gap: 4px;
  padding: 10px;
  border: 1px solid var(--color-line);
  background: var(--color-panel);
}
.semantic-metrics span {
  color: var(--color-muted);
  font-size: 9.5px;
  text-transform: uppercase;
}
.semantic-metrics strong {
  font-size: 14px;
  overflow-wrap: anywhere;
}
.semantic-hint {
  color: var(--color-muted);
  font-size: 11px;
}
.semantic-error-detail {
  color: var(--color-danger);
  font-size: 10.5px;
  overflow-wrap: anywhere;
}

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

.token-field {
  display: grid;
  gap: 6px;
}
.token-field > span,
.token-scope-field legend {
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
}
.token-field small {
  color: var(--color-muted);
  font-size: 10.5px;
}

.token-scope-field {
  display: flex;
  min-width: 0;
  gap: 14px;
  padding: 0;
  border: 0;
}

.token-scope-field legend {
  margin-bottom: 8px;
}
.token-scope-field label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.token-state {
  padding: 24px;
  border: 1px dashed var(--color-line);
  color: var(--color-muted);
  text-align: center;
}

.token-state.error {
  color: var(--color-danger);
}

.token-table-wrap {
  max-height: 440px;
  overflow: auto;
  border: 1px solid var(--color-line);
  border-radius: 8px;
}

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
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.token-name {
  font-weight: 650;
}
.token-table code {
  font-family: var(--font-family-mono);
  font-size: 11px;
}
.last-status,
.audit-table small {
  display: block;
  margin-top: 3px;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 9.5px;
}

.metric-error {
  color: var(--color-danger);
}

.token-row-actions {
  display: flex;
  gap: 6px;
}

.token-destroy-button {
  border: 1px solid color-mix(in srgb, var(--color-danger) 45%, var(--color-line));
  border-radius: 7px;
  background: transparent;
  color: var(--color-danger);
  padding: 8px 10px;
  white-space: nowrap;
  cursor: pointer;
}

.token-row-actions button:disabled {
  cursor: wait;
  opacity: 0.55;
}

.scope-badge,
.status-badge {
  display: inline-flex;
  margin: 2px 4px 2px 0;
  padding: 3px 7px;
  border-radius: 999px;
  background: var(--color-wash);
  white-space: nowrap;
}

.status-active {
  color: var(--color-ok);
}
.status-expired,
.status-revoked {
  color: var(--color-muted);
}

.audit-panel {
  display: grid;
  gap: 14px;
  padding: 18px;
  border: 1px solid var(--color-line);
  background: var(--color-surface);
}

.audit-head,
.audit-controls,
.audit-pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.audit-head {
  align-items: flex-start;
}
.audit-head h3 {
  margin-top: 3px;
  font-size: 17px;
}
.audit-head p {
  margin-top: 4px;
  color: var(--color-muted);
  font-size: 12px;
}

.audit-controls {
  justify-content: flex-start;
  flex-wrap: wrap;
}
.audit-controls button,
.audit-pager button {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 7px 11px;
  cursor: pointer;
}

.audit-controls button.active {
  border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-line));
  background: color-mix(in srgb, var(--color-accent) 10%, var(--color-panel));
  color: var(--color-accent);
}

.audit-controls button:disabled,
.audit-pager button:disabled {
  cursor: default;
  opacity: 0.5;
}

.audit-table-wrap {
  max-height: 440px;
  overflow: auto;
  border: 1px solid var(--color-line);
  border-radius: 8px;
}
.audit-table {
  width: 100%;
  min-width: 980px;
  border-collapse: collapse;
  font-size: 11px;
}

.audit-table th,
.audit-table td {
  padding: 10px 9px;
  border-bottom: 1px solid var(--color-line);
  text-align: left;
  vertical-align: top;
}

.audit-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.audit-table code {
  font-family: var(--font-family-mono);
  font-size: 10px;
  overflow-wrap: anywhere;
}

.nowrap {
  white-space: nowrap;
}
.audit-pager {
  justify-content: flex-end;
  color: var(--color-muted);
  font-size: 11px;
}

@media (max-width: 980px) {
  .token-form-grid {
    grid-template-columns: 1fr;
  }
  .audit-head {
    flex-direction: column;
  }
  .semantic-head {
    flex-direction: column;
  }
  .semantic-metrics {
    grid-template-columns: repeat(2, minmax(100px, 1fr));
  }
}
</style>
