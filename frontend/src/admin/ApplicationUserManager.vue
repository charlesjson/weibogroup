<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { AuthUser } from '../api/auth';
import { formatTime } from '../utils/format';
import { localizedError } from '../utils/api';
import { requestConfirm } from './confirm-dialog';
import {
  createApplicationUser,
  listApplicationUsers,
  resetApplicationUserPassword,
  revokeApplicationUserSessions,
  updateApplicationUser,
  type ApplicationUserRole,
  type ApplicationUserStatus,
  type ManagedApplicationUser,
} from '../api/application-users';

const props = defineProps<{ currentUser: AuthUser }>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const users = ref<ManagedApplicationUser[]>([]);
const selectedId = ref<string>('');
const loading = ref<boolean>(true);
const busy = ref<boolean>(false);
const error = ref<string>('');
const feedback = ref<string>('');

const createUsername = ref<string>('');
const createPassword = ref<string>('');
const createRole = ref<ApplicationUserRole>('user');
const editUsername = ref<string>('');
const editRole = ref<ApplicationUserRole>('user');
const editStatus = ref<'active' | 'disabled'>('active');
const replacementPassword = ref<string>('');

const selected = computed<ManagedApplicationUser | null>(
  () => users.value.find((user) => user.id === selectedId.value) ?? null,
);
const editingSelf = computed<boolean>(() => selected.value?.id === props.currentUser.id);

watch(
  selected,
  (user) => {
    editUsername.value = user?.username ?? '';
    editRole.value = user?.role ?? 'user';
    editStatus.value = user?.status === 'disabled' ? 'disabled' : 'active';
    replacementPassword.value = '';
    feedback.value = '';
    error.value = '';
  },
  { immediate: true },
);

function formatOptionalTime(epoch: number | null): string {
  return epoch == null ? t('admin.ui.applicationUsers.never') : formatTime(epoch);
}

function roleLabel(role: ApplicationUserRole): string {
  return t(role === 'admin' ? 'auth.admin' : 'auth.user');
}

function statusLabel(status: ApplicationUserStatus): string {
  if (status === 'active') return t('admin.ui.applicationUsers.active');
  if (status === 'disabled') return t('admin.ui.applicationUsers.disabled');
  return t('admin.ui.applicationUsers.pending');
}

async function load(preferredId?: string): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    users.value = await listApplicationUsers();
    const next: string = preferredId ?? selectedId.value;
    selectedId.value = users.value.some((user) => user.id === next) ? next : (users.value[0]?.id ?? '');
  } catch (cause: unknown) {
    error.value = localizedError(cause);
  } finally {
    loading.value = false;
  }
}

async function createUser(): Promise<void> {
  busy.value = true;
  error.value = '';
  feedback.value = '';
  try {
    await createApplicationUser({
      username: createUsername.value.trim(),
      password: createPassword.value,
      role: createRole.value,
    });
    const username: string = createUsername.value.trim().toLowerCase();
    createUsername.value = '';
    createPassword.value = '';
    createRole.value = 'user';
    await load();
    const created: (typeof users.value)[number] | undefined = users.value.find(
      (user) => user.username === username,
    );
    if (created) selectedId.value = created.id;
    feedback.value = t('admin.ui.applicationUsers.created');
  } catch (cause: unknown) {
    error.value = localizedError(cause);
  } finally {
    busy.value = false;
  }
}

async function saveUser(): Promise<void> {
  if (!selected.value || editingSelf.value) return;
  busy.value = true;
  error.value = '';
  try {
    await updateApplicationUser(selected.value.id, {
      username: editUsername.value.trim(),
      role: editRole.value,
      status: editStatus.value,
    });
    await load(selected.value.id);
    feedback.value = t('admin.ui.applicationUsers.saved');
  } catch (cause: unknown) {
    error.value = localizedError(cause);
  } finally {
    busy.value = false;
  }
}

async function resetPassword(): Promise<void> {
  if (!selected.value || editingSelf.value || replacementPassword.value.length < 12) return;
  if (
    !(await requestConfirm(
      t('admin.ui.applicationUsers.confirmReset', { username: selected.value.username }),
    ))
  )
    return;
  busy.value = true;
  error.value = '';
  try {
    await resetApplicationUserPassword(selected.value.id, replacementPassword.value);
    replacementPassword.value = '';
    await load(selected.value.id);
    feedback.value = t('admin.ui.applicationUsers.passwordReset');
  } catch (cause: unknown) {
    error.value = localizedError(cause);
  } finally {
    busy.value = false;
  }
}

async function revokeSessions(): Promise<void> {
  if (!selected.value || editingSelf.value) return;
  if (
    !(await requestConfirm(
      t('admin.ui.applicationUsers.confirmRevoke', { username: selected.value.username }),
    ))
  )
    return;
  busy.value = true;
  error.value = '';
  try {
    await revokeApplicationUserSessions(selected.value.id);
    await load(selected.value.id);
    feedback.value = t('admin.ui.applicationUsers.sessionsRevoked');
  } catch (cause: unknown) {
    error.value = localizedError(cause);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="application-users">
    <header class="manager-head">
      <div>
        <div class="manager-kicker">{{ $t('admin.ui.applicationUsers.kicker') }}</div>
        <h2>{{ $t('admin.ui.applicationUsers.title') }}</h2>
        <p>{{ $t('admin.ui.applicationUsers.description') }}</p>
      </div>
      <span class="user-count">{{ users.length }}</span>
    </header>

    <form class="create-card" @submit.prevent="createUser">
      <strong>{{ $t('admin.ui.applicationUsers.createTitle') }}</strong>
      <input
        v-model="createUsername"
        autocomplete="off"
        minlength="3"
        maxlength="32"
        required
        :placeholder="$t('admin.ui.applicationUsers.username')"
      />
      <input
        v-model="createPassword"
        type="password"
        autocomplete="new-password"
        minlength="12"
        maxlength="256"
        required
        :placeholder="$t('admin.ui.applicationUsers.password')"
      />
      <select v-model="createRole">
        <option value="user">{{ $t('auth.user') }}</option>
        <option value="admin">{{ $t('auth.admin') }}</option>
      </select>
      <button type="submit" :disabled="busy">{{ $t('admin.ui.applicationUsers.create') }}</button>
    </form>

    <div v-if="error" class="manager-feedback error" role="alert">{{ error }}</div>
    <div v-else-if="feedback" class="manager-feedback" role="status">{{ feedback }}</div>
    <div v-if="loading" class="manager-state">{{ $t('common.loading') }}</div>

    <div v-else class="manager-layout">
      <section class="user-list">
        <button
          v-for="user in users"
          :key="user.id"
          type="button"
          class="user-row"
          :class="{ selected: user.id === selectedId }"
          @click="selectedId = user.id"
        >
          <span class="identity"
            ><strong>{{ user.username }}</strong
            ><small>{{
              user.id === currentUser.id ? $t('admin.ui.applicationUsers.current') : user.id
            }}</small></span
          >
          <span class="badges">
            <em :class="`role-${user.role}`">{{ roleLabel(user.role) }}</em>
            <em :class="`status-${user.status}`">{{ statusLabel(user.status) }}</em>
          </span>
          <span class="resource-counts">{{
            $t('admin.ui.applicationUsers.resourceCounts', {
              accounts: user.accountCount,
              tokens: user.apiTokenCount,
              rules: user.ruleCount,
            })
          }}</span>
        </button>
      </section>

      <section v-if="selected" class="editor-card">
        <header>
          <div>
            <small>{{ $t('admin.ui.applicationUsers.detail') }}</small>
            <h3>{{ selected.username }}</h3>
          </div>
          <span>{{ $t('admin.ui.applicationUsers.sessions', { count: selected.activeSessionCount }) }}</span>
        </header>
        <div class="metadata">
          <span
            >{{ $t('admin.ui.applicationUsers.createdAt') }}：{{
              formatOptionalTime(selected.createdAt)
            }}</span
          >
          <span
            >{{ $t('admin.ui.applicationUsers.lastLogin') }}：{{
              formatOptionalTime(selected.lastLoginAt)
            }}</span
          >
        </div>
        <div v-if="editingSelf" class="self-notice">{{ $t('admin.ui.applicationUsers.selfNotice') }}</div>
        <form class="edit-form" @submit.prevent="saveUser">
          <label
            ><span>{{ $t('admin.ui.applicationUsers.username') }}</span
            ><input v-model="editUsername" :disabled="editingSelf" minlength="3" maxlength="32" required
          /></label>
          <label
            ><span>{{ $t('admin.ui.applicationUsers.role') }}</span
            ><select v-model="editRole" :disabled="editingSelf">
              <option value="user">{{ $t('auth.user') }}</option>
              <option value="admin">{{ $t('auth.admin') }}</option>
            </select></label
          >
          <label
            ><span>{{ $t('admin.ui.applicationUsers.status') }}</span
            ><select v-model="editStatus" :disabled="editingSelf">
              <option value="active">{{ $t('admin.ui.applicationUsers.active') }}</option>
              <option value="disabled">{{ $t('admin.ui.applicationUsers.disabled') }}</option>
            </select></label
          >
          <button type="submit" :disabled="busy || editingSelf">
            {{ $t('admin.ui.applicationUsers.save') }}
          </button>
        </form>
        <div class="security-actions">
          <label
            ><span>{{ $t('admin.ui.applicationUsers.newPassword') }}</span
            ><input
              v-model="replacementPassword"
              type="password"
              autocomplete="new-password"
              minlength="12"
              maxlength="256"
              :disabled="editingSelf"
          /></label>
          <button
            type="button"
            :disabled="busy || editingSelf || replacementPassword.length < 12"
            @click="resetPassword"
          >
            {{ $t('admin.ui.applicationUsers.resetPassword') }}
          </button>
          <button type="button" class="secondary" :disabled="busy || editingSelf" @click="revokeSessions">
            {{ $t('admin.ui.applicationUsers.revokeSessions') }}
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.application-users {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  container-type: inline-size;
}
.manager-head,
.create-card,
.editor-card,
.user-list {
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
}
.manager-head {
  display: flex;
  justify-content: space-between;
  gap: 20px;
  padding: 20px;
}
.manager-head h2,
.editor-card h3 {
  margin: 4px 0;
}
.manager-head p {
  margin: 0;
  color: var(--color-muted);
  font-size: 12px;
}
.manager-kicker,
.editor-card small {
  color: var(--color-accent);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}
.user-count {
  align-self: flex-start;
  border-radius: 999px;
  padding: 5px 9px;
  background: var(--color-wash);
  font-weight: 700;
}
.create-card {
  display: grid;
  grid-template-columns: auto minmax(140px, 1fr) minmax(180px, 1fr) 120px auto;
  gap: 9px;
  align-items: center;
  padding: 14px;
}
input,
select,
button {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 9px 10px;
  background: var(--color-wash);
  color: var(--color-ink);
  font: inherit;
}
button {
  cursor: pointer;
  background: var(--color-accent);
  color: white;
  font-weight: 700;
}
button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.manager-feedback,
.manager-state {
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--color-wash);
  font-size: 12px;
}
.manager-feedback.error {
  color: var(--color-danger);
}
.manager-layout {
  display: grid;
  grid-template-columns: minmax(300px, 0.8fr) minmax(420px, 1.2fr);
  gap: 16px;
  min-height: 0;
}
.user-list {
  display: grid;
  gap: 1px;
  align-content: start;
  padding: 6px;
  overflow: auto;
}
.user-row {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 6px 12px;
  width: 100%;
  border: 0;
  padding: 11px;
  background: transparent;
  color: var(--color-ink);
  text-align: left;
}
.user-row:hover,
.user-row.selected {
  background: var(--color-wash);
}
.identity {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.identity small {
  overflow: hidden;
  color: var(--color-muted);
  text-overflow: ellipsis;
}
.badges {
  display: flex;
  gap: 5px;
}
.badges em {
  align-self: start;
  border-radius: 999px;
  padding: 3px 6px;
  background: var(--color-wash);
  font-size: 9px;
  font-style: normal;
  text-transform: uppercase;
}
.badges .role-admin,
.badges .status-active {
  color: var(--color-accent);
}
.badges .status-disabled {
  color: var(--color-danger);
}
.resource-counts {
  grid-column: 1 / -1;
  color: var(--color-muted);
  font-size: 10px;
}
.editor-card {
  display: grid;
  gap: 15px;
  padding: 18px;
  align-content: start;
}
.editor-card header {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: start;
}
.metadata {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  color: var(--color-muted);
  font-size: 11px;
}
.self-notice {
  border-left: 3px solid var(--color-accent);
  padding: 9px 11px;
  background: var(--color-wash);
  font-size: 11px;
}
.edit-form {
  display: grid;
  grid-template-columns: 1fr 130px 130px auto;
  gap: 10px;
  align-items: end;
}
label {
  display: grid;
  gap: 5px;
  color: var(--color-muted);
  font-size: 10px;
  font-weight: 700;
}
.security-actions {
  display: grid;
  grid-template-columns: minmax(220px, 1fr) auto auto;
  gap: 10px;
  align-items: end;
  padding-top: 14px;
  border-top: 1px solid var(--color-line);
}
button.secondary {
  background: var(--color-wash);
  color: var(--color-ink);
}
@container (max-width: 1100px) {
  .create-card,
  .edit-form,
  .security-actions {
    grid-template-columns: 1fr;
  }
  .manager-layout {
    grid-template-columns: 1fr;
  }
}
</style>
