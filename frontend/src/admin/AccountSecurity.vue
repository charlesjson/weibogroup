<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { changePassword, type AuthUser } from '../api/auth';
import { listSecurityAuditEvents, type SecurityAuditEvent } from '../api/security';
import { formatTime } from '../utils/format';
import { localizedError } from '../utils/api';

const props = defineProps<{ currentUser: AuthUser }>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const currentPassword = ref<string>('');
const newPassword = ref<string>('');
const confirmPassword = ref<string>('');
const busy = ref<boolean>(false);
const auditBusy = ref<boolean>(false);
const feedback = ref<string>('');
const failed = ref<boolean>(false);
const events = ref<SecurityAuditEvent[]>([]);

let auditRevision = 0;

async function loadAudit(): Promise<void> {
  if (props.currentUser.role !== 'admin') return;
  const revision = ++auditRevision;
  auditBusy.value = true;
  try {
    const result = await listSecurityAuditEvents();
    if (revision !== auditRevision) return;
    events.value = result;
  } catch (error: unknown) {
    if (revision !== auditRevision) return;
    failed.value = true;
    feedback.value = localizedError(error);
  } finally {
    if (revision === auditRevision) auditBusy.value = false;
  }
}

function outcomeLabel(outcome: string): string {
  if (outcome === 'success') return t('admin.ui.security.outcomeSuccess');
  if (outcome === 'failure') return t('admin.ui.security.outcomeFailure');
  return outcome;
}

async function submit(): Promise<void> {
  failed.value = false;
  feedback.value = '';
  if (newPassword.value !== confirmPassword.value) {
    failed.value = true;
    feedback.value = t('admin.ui.security.passwordMismatch');
    return;
  }
  busy.value = true;
  try {
    await changePassword(currentPassword.value, newPassword.value);
    currentPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    feedback.value = t('admin.ui.security.passwordChanged');
    if (props.currentUser.role === 'admin') events.value = await listSecurityAuditEvents();
  } catch (error: unknown) {
    failed.value = true;
    feedback.value = localizedError(error);
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  await loadAudit();
});

onUnmounted(() => {
  auditRevision += 1;
});
</script>

<template>
  <section class="security-page">
    <header>
      <div class="section-kicker">{{ $t('admin.ui.security.kicker') }}</div>
      <h2>{{ $t('admin.ui.security.title') }}</h2>
      <p>{{ $t('admin.ui.security.description', { username: currentUser.username }) }}</p>
    </header>

    <form class="security-card" @submit.prevent="submit">
      <label
        ><span>{{ $t('admin.ui.security.currentPassword') }}</span
        ><input v-model="currentPassword" type="password" autocomplete="current-password" required
      /></label>
      <label
        ><span>{{ $t('admin.ui.security.newPassword') }}</span
        ><input
          v-model="newPassword"
          type="password"
          autocomplete="new-password"
          minlength="12"
          maxlength="256"
          required
      /></label>
      <label
        ><span>{{ $t('admin.ui.security.confirmPassword') }}</span
        ><input
          v-model="confirmPassword"
          type="password"
          autocomplete="new-password"
          minlength="12"
          maxlength="256"
          required
      /></label>
      <button type="submit" :disabled="busy">
        {{ busy ? $t('auth.working') : $t('admin.ui.security.changePassword') }}
      </button>
      <div v-if="feedback" class="feedback" :class="{ error: failed }" role="status">{{ feedback }}</div>
    </form>

    <section v-if="currentUser.role === 'admin'" class="audit-card">
      <div class="audit-head">
        <div>
          <div class="section-kicker">{{ $t('admin.ui.security.auditKicker') }}</div>
          <h3>{{ $t('admin.ui.security.auditTitle') }}</h3>
        </div>
        <button type="button" class="audit-refresh-btn" :disabled="auditBusy" @click="loadAudit">
          {{ auditBusy ? $t('common.loading') : $t('admin.ui.refresh') }}
        </button>
      </div>
      <div class="audit-table-wrap">
        <table>
          <thead>
            <tr>
              <th>{{ $t('admin.ui.security.time') }}</th>
              <th>{{ $t('admin.ui.security.actor') }}</th>
              <th>{{ $t('admin.ui.security.action') }}</th>
              <th>{{ $t('admin.ui.security.target') }}</th>
              <th>{{ $t('admin.ui.security.outcome') }}</th>
              <th>IP</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="event in events" :key="event.id">
              <td>{{ formatTime(event.createdAt) }}</td>
              <td>{{ event.actorUsername ?? '—' }}</td>
              <td>
                <code>{{ event.action }}</code>
              </td>
              <td>{{ event.targetUsername ?? '—' }}</td>
              <td>
                <span class="audit-outcome" :class="`outcome-${event.outcome}`">
                  {{ outcomeLabel(event.outcome) }}
                </span>
              </td>
              <td>{{ event.ipAddress ?? '—' }}</td>
            </tr>
            <tr v-if="events.length === 0">
              <td colspan="6">{{ $t('admin.ui.security.auditEmpty') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </section>
</template>

<style scoped>
.security-page {
  display: grid;
  gap: 18px;
  min-height: 0;
  overflow-y: auto;
  align-content: start;
  padding-right: 4px;
}
.security-page > header,
.audit-card {
  max-width: 1080px;
}
.security-page header p {
  color: var(--color-muted);
}
.security-card,
.audit-card {
  display: grid;
  gap: 14px;
  padding: 18px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
}
.security-card {
  max-width: 560px;
}
.audit-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.audit-head h3 {
  margin: 4px 0 0;
}
.audit-refresh-btn {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 6px 12px;
  background: var(--color-wash);
  color: var(--color-ink);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.audit-refresh-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}
.audit-refresh-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}
label {
  display: grid;
  gap: 6px;
  color: var(--color-muted);
  font-size: 12px;
}
input {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 10px 11px;
  background: var(--color-wash);
  color: var(--color-ink);
}
.security-card button[type='submit'] {
  justify-self: start;
  border: 0;
  border-radius: 7px;
  padding: 9px 14px;
  background: var(--color-accent);
  color: white;
  cursor: pointer;
}
.security-card button[type='submit']:disabled {
  opacity: 0.6;
  cursor: wait;
}
.feedback {
  color: var(--color-ok);
  font-size: 12px;
}
.feedback.error {
  color: var(--color-danger);
}
.audit-table-wrap {
  max-height: 520px;
  overflow: auto;
  border: 1px solid var(--color-line);
  border-radius: 8px;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
th,
td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-line);
  text-align: left;
  white-space: nowrap;
}
th {
  position: sticky;
  top: 0;
  background: var(--color-wash);
  color: var(--color-muted);
  z-index: 1;
}
.audit-outcome {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--color-wash);
  color: var(--color-muted);
}
.audit-outcome.outcome-success {
  background: color-mix(in srgb, var(--color-ok) 14%, transparent);
  color: var(--color-ok);
}
.audit-outcome.outcome-failure {
  background: color-mix(in srgb, var(--color-danger) 14%, transparent);
  color: var(--color-danger);
}
code {
  font-size: 11px;
}
</style>
