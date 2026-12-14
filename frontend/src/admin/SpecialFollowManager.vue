<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { listUserProfiles } from '../api/accounts';
import {
  createSpecialFollow,
  deleteSpecialFollow,
  listSpecialFollows,
  updateSpecialFollow,
  type SpecialFollowItem,
} from '../api/special-follows';
import type { Account, UserProfile } from '../types';
import { proxiedAvatarUrl } from '../utils/assets';
import { createLatestTask } from '../utils/latest-task';
import { fallbackAvatar, formatTime } from '../utils/format';
import { HttpError, localizedError } from '../utils/api';
import { requestAlert, requestConfirm } from './confirm-dialog';

const props = defineProps<{ accounts: Account[] }>();
const proxyAccountId = computed<string>(() => props.accounts[0]?.accountId ?? '');
const failedAvatars = ref<Set<string>>(new Set());

watch(proxyAccountId, () => {
  if (failedAvatars.value.size > 0) failedAvatars.value = new Set();
});

function avatarSrc(url: string | null | undefined, label: string, key: string): string {
  if (!url || !proxyAccountId.value || failedAvatars.value.has(key)) return fallbackAvatar(label);
  return proxiedAvatarUrl(proxyAccountId.value, url) || fallbackAvatar(label);
}

function onAvatarError(key: string): void {
  if (!proxyAccountId.value) return;
  const next = new Set(failedAvatars.value);
  next.add(key);
  failedAvatars.value = next;
}

const MAX_ALIAS_LEN = 60 satisfies number;
const UID_RE = /^[1-9][0-9]{0,29}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const follows = ref<SpecialFollowItem[]>([]);
const maxCount = ref<number>(200);
const loading = ref<boolean>(false);
const saving = ref<boolean>(false);
const loadError = ref<string>('');
const statusMsg = ref<string>('');

const formUid = ref<string>('');
const formAlias = ref<string>('');
const editingUid = ref<string>('');
const editingAlias = ref<string>('');

const searchText = ref<string>('');
const searchResults = ref<UserProfile[]>([]);
const searching = ref<boolean>(false);
const searchError = ref<string>('');
let searchAbort: AbortController | null = null;

const followedUidSet = computed<Set<string>>(() => new Set(follows.value.map((f) => f.uid)));

const loader: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } = createLatestTask({
  load: (signal) => listSpecialFollows(signal),
  commit: (res) => {
    follows.value = res.follows;
    maxCount.value = res.maxCount;
  },
  error: (error) => {
    loadError.value = localizedError(error, 'admin.ui.specialFollows.loadFailed');
  },
  pending: (value) => {
    loading.value = value;
    if (value) loadError.value = '';
  },
});

onUnmounted(() => {
  loader.cancel();
  searchAbort?.abort();
});

function mapError(error: unknown): string {
  if (error instanceof HttpError) {
    switch (error.code) {
      case 'INVALID_SPECIAL_FOLLOW_UID':
        return t('admin.ui.specialFollows.errors.invalidUid');
      case 'INVALID_SPECIAL_FOLLOW_ALIAS':
        return t('admin.ui.specialFollows.errors.invalidAlias', { max: MAX_ALIAS_LEN });
      case 'DUPLICATE_SPECIAL_FOLLOW':
        return t('admin.ui.specialFollows.errors.duplicate');
      case 'TOO_MANY_SPECIAL_FOLLOWS':
        return t('admin.ui.specialFollows.errors.tooMany', { max: maxCount.value });
      case 'SPECIAL_FOLLOW_NOT_FOUND':
        return t('admin.ui.specialFollows.errors.notFound');
    }
  }
  return localizedError(error);
}

async function showErrorPopup(titleKey: string, message: string): Promise<void> {
  await requestAlert({ title: t(titleKey), message, danger: true });
}

function validateAddInput(rawUid: string, rawAlias: string): { ok: true; uid: string; alias: string } | { ok: false; message: string } {
  const uid: string = rawUid.trim();
  const alias: string = rawAlias.trim();
  if (!uid) {
    return { ok: false, message: t('admin.ui.specialFollows.errors.emptyUid') };
  }
  if (!UID_RE.test(uid)) {
    return { ok: false, message: t('admin.ui.specialFollows.errors.invalidUid') };
  }
  if (CONTROL_CHAR_RE.test(alias) || Array.from(alias).length > MAX_ALIAS_LEN) {
    return { ok: false, message: t('admin.ui.specialFollows.errors.invalidAlias', { max: MAX_ALIAS_LEN }) };
  }
  if (followedUidSet.value.has(uid)) {
    return { ok: false, message: t('admin.ui.specialFollows.errors.duplicate') };
  }
  if (follows.value.length >= maxCount.value) {
    return { ok: false, message: t('admin.ui.specialFollows.errors.tooMany', { max: maxCount.value }) };
  }
  return { ok: true, uid, alias };
}

async function addFollow(rawUid: string, rawAlias: string): Promise<boolean> {
  if (saving.value) return false;
  const check = validateAddInput(rawUid, rawAlias);
  if (!check.ok) {
    await showErrorPopup('admin.ui.specialFollows.validationPopupTitle', check.message);
    return false;
  }
  saving.value = true;
  statusMsg.value = '';
  try {
    const created = await createSpecialFollow({ uid: check.uid, alias: check.alias, enabled: true });
    follows.value = [created, ...follows.value.filter((f) => f.uid !== created.uid)];
    statusMsg.value = t('admin.ui.specialFollows.saved');
    return true;
  } catch (error: unknown) {
    await showErrorPopup('admin.ui.specialFollows.saveFailedTitle', mapError(error));
    return false;
  } finally {
    saving.value = false;
  }
}

async function submitManualForm(): Promise<void> {
  if (await addFollow(formUid.value, formAlias.value)) {
    formUid.value = '';
    formAlias.value = '';
  }
}

async function runUserSearch(): Promise<void> {
  const q: string = searchText.value.trim();
  searchAbort?.abort();
  searchError.value = '';
  if (!q) {
    searchResults.value = [];
    searching.value = false;
    return;
  }
  const ac = new AbortController();
  searchAbort = ac;
  searching.value = true;
  try {
    const params = new URLSearchParams({ q, limit: '10' });
    const res = await listUserProfiles(params, ac.signal);
    if (searchAbort === ac) {
      searchResults.value = res.users;
    }
  } catch (error: unknown) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    if (searchAbort === ac) {
      searchError.value = localizedError(error);
    }
  } finally {
    if (searchAbort === ac) searching.value = false;
  }
}

async function addFromUserProfile(user: UserProfile): Promise<void> {
  await addFollow(user.uid, '');
}

async function toggleEnabled(item: SpecialFollowItem): Promise<void> {
  if (saving.value) return;
  const prev: boolean = item.enabled;
  const next: boolean = !prev;
  item.enabled = next;
  saving.value = true;
  statusMsg.value = '';
  try {
    const updated = await updateSpecialFollow(item.uid, { enabled: next });
    follows.value = follows.value.map((f) => (f.uid === updated.uid ? updated : f));
    statusMsg.value = t('admin.ui.specialFollows.saved');
  } catch (error: unknown) {
    item.enabled = prev;
    await showErrorPopup('admin.ui.specialFollows.saveFailedTitle', mapError(error));
  } finally {
    saving.value = false;
  }
}

function startEditAlias(item: SpecialFollowItem): void {
  editingUid.value = item.uid;
  editingAlias.value = item.alias;
}

function cancelEditAlias(): void {
  editingUid.value = '';
  editingAlias.value = '';
}

async function saveEditAlias(item: SpecialFollowItem): Promise<void> {
  if (saving.value) return;
  const alias: string = editingAlias.value.trim();
  if (CONTROL_CHAR_RE.test(alias) || Array.from(alias).length > MAX_ALIAS_LEN) {
    await showErrorPopup(
      'admin.ui.specialFollows.validationPopupTitle',
      t('admin.ui.specialFollows.errors.invalidAlias', { max: MAX_ALIAS_LEN }),
    );
    return;
  }
  saving.value = true;
  statusMsg.value = '';
  try {
    const updated = await updateSpecialFollow(item.uid, { alias });
    follows.value = follows.value.map((f) => (f.uid === updated.uid ? updated : f));
    cancelEditAlias();
    statusMsg.value = t('admin.ui.specialFollows.saved');
  } catch (error: unknown) {
    await showErrorPopup('admin.ui.specialFollows.saveFailedTitle', mapError(error));
  } finally {
    saving.value = false;
  }
}

async function removeFollow(item: SpecialFollowItem): Promise<void> {
  if (saving.value) return;
  const displayName: string = item.alias || item.screenName || item.uid;
  const ok: boolean = await requestConfirm({
    title: t('admin.ui.specialFollows.confirmDeleteTitle'),
    message: t('admin.ui.specialFollows.confirmDeleteMessage', { name: displayName, uid: item.uid }),
    confirmLabel: t('common.delete'),
  });
  if (!ok) return;
  saving.value = true;
  statusMsg.value = '';
  try {
    await deleteSpecialFollow(item.uid);
    follows.value = follows.value.filter((f) => f.uid !== item.uid);
    if (editingUid.value === item.uid) cancelEditAlias();
    statusMsg.value = t('admin.ui.specialFollows.saved');
  } catch (error: unknown) {
    await showErrorPopup('admin.ui.specialFollows.saveFailedTitle', mapError(error));
  } finally {
    saving.value = false;
  }
}

onMounted(loader.run);
</script>

<template>
  <section class="sf-manager">
    <div class="sf-head">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.specialFollows.kicker') }}</div>
        <h2>{{ $t('admin.ui.specialFollows.title') }}</h2>
        <p>{{ $t('admin.ui.specialFollows.description') }}</p>
      </div>
      <div class="sf-meta">
        <span>{{ $t('admin.ui.specialFollows.countSummary', { count: follows.length, max: maxCount }) }}</span>
        <span v-if="statusMsg" class="sf-saved">{{ statusMsg }}</span>
      </div>
    </div>

    <section class="sf-card">
      <div class="section-kicker">{{ $t('admin.ui.specialFollows.searchSection') }}</div>
      <form class="sf-search-form" novalidate @submit.prevent="runUserSearch">
        <input
          v-model="searchText"
          class="admin-control"
          type="search"
          autocomplete="off"
          :placeholder="$t('admin.ui.specialFollows.searchPlaceholder')"
        />
        <button type="submit" class="admin-btn secondary" :disabled="searching">
          {{ searching ? $t('common.loading') : $t('admin.ui.search') }}
        </button>
      </form>
      <p v-if="searchError" class="sf-inline-error">{{ searchError }}</p>
      <div v-else-if="searchResults.length > 0" class="sf-search-results">
        <div v-for="user in searchResults" :key="user.uid" class="sf-search-item">
          <img
            class="sf-avatar"
            :src="avatarSrc(user.avatarUrl, user.screenName || user.uid, `search:${user.uid}`)"
            :alt="user.screenName || user.uid"
            @error="onAvatarError(`search:${user.uid}`)"
          />
          <div class="sf-search-info">
            <strong>{{ user.screenName || user.uid }}</strong>
            <span>UID {{ user.uid }}</span>
          </div>
          <span v-if="followedUidSet.has(user.uid)" class="sf-followed-tag">
            {{ $t('admin.ui.specialFollows.alreadyFollowed') }}
          </span>
          <button
            v-else
            type="button"
            class="admin-btn secondary"
            :disabled="saving"
            @click="addFromUserProfile(user)"
          >
            + {{ $t('admin.ui.specialFollows.addButton') }}
          </button>
        </div>
      </div>
    </section>

    <section class="sf-card">
      <div class="section-kicker">{{ $t('admin.ui.specialFollows.manualSection') }}</div>
      <form class="sf-manual-form" novalidate @submit.prevent="submitManualForm">
        <label class="field">
          <span>{{ $t('admin.ui.specialFollows.fieldUid') }}</span>
          <input
            v-model="formUid"
            class="admin-control"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="$t('admin.ui.specialFollows.uidPlaceholder')"
          />
        </label>
        <label class="field field-alias">
          <span>{{ $t('admin.ui.specialFollows.fieldAlias') }}</span>
          <input
            v-model="formAlias"
            class="admin-control"
            type="text"
            autocomplete="off"
            :placeholder="$t('admin.ui.specialFollows.aliasPlaceholder')"
          />
        </label>
        <button type="submit" class="admin-btn" :disabled="saving">
          + {{ $t('admin.ui.specialFollows.addButton') }}
        </button>
      </form>
    </section>

    <section class="sf-card">
      <div class="section-kicker">{{ $t('admin.ui.specialFollows.listSection') }}</div>
      <div v-if="loading" class="sf-state">{{ $t('common.loading') }}</div>
      <div v-else-if="loadError" class="sf-state error">
        <p>{{ loadError }}</p>
        <button type="button" class="admin-btn secondary" @click="loader.refresh">
          {{ $t('admin.ui.specialFollows.retry') }}
        </button>
      </div>
      <div v-else-if="follows.length === 0" class="sf-empty">{{ $t('admin.ui.specialFollows.empty') }}</div>
      <div v-else class="sf-table-wrap">
        <table class="sf-table">
          <thead>
            <tr>
              <th>{{ $t('admin.ui.specialFollows.colEnabled') }}</th>
              <th>{{ $t('admin.ui.specialFollows.colUser') }}</th>
              <th>{{ $t('admin.ui.specialFollows.colUid') }}</th>
              <th>{{ $t('admin.ui.specialFollows.colAlias') }}</th>
              <th>{{ $t('admin.ui.specialFollows.colUpdated') }}</th>
              <th>{{ $t('admin.ui.specialFollows.colActions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in follows" :key="item.uid" :class="{ disabled: !item.enabled }">
              <td>
                <input type="checkbox" :checked="item.enabled" :disabled="saving" @change="toggleEnabled(item)" />
              </td>
              <td>
                <div class="sf-user-cell">
                  <img
                    class="sf-avatar"
                    :src="avatarSrc(item.avatarUrl, item.screenName || item.uid, `row:${item.uid}`)"
                    :alt="item.screenName || item.uid"
                    @error="onAvatarError(`row:${item.uid}`)"
                  />
                  <span>{{ item.screenName || '—' }}</span>
                </div>
              </td>
              <td class="nowrap"><code>{{ item.uid }}</code></td>
              <td>
                <form
                  v-if="editingUid === item.uid"
                  class="sf-edit-inline"
                  novalidate
                  @submit.prevent="saveEditAlias(item)"
                >
                  <input v-model="editingAlias" class="admin-control" type="text" autocomplete="off" />
                  <button type="submit" class="mini-btn" :disabled="saving">{{ $t('common.confirm') }}</button>
                  <button type="button" class="mini-btn" :disabled="saving" @click="cancelEditAlias">
                    {{ $t('common.cancel') }}
                  </button>
                </form>
                <span v-else>{{ item.alias || '—' }}</span>
              </td>
              <td class="nowrap muted">{{ item.updatedAt ? formatTime(item.updatedAt) : '—' }}</td>
              <td class="actions-cell">
                <button
                  v-if="editingUid !== item.uid"
                  type="button"
                  class="mini-btn"
                  :disabled="saving"
                  @click="startEditAlias(item)"
                >
                  {{ $t('admin.ui.specialFollows.editAlias') }}
                </button>
                <button type="button" class="mini-btn danger" :disabled="saving" @click="removeFollow(item)">
                  {{ $t('common.delete') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </section>
</template>

<style scoped>
.sf-manager {
  display: grid;
  gap: 16px;
}
.sf-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
}
.sf-head p {
  color: var(--color-muted);
  font-size: 12.5px;
  margin-top: 4px;
}
.sf-meta {
  display: flex;
  gap: 12px;
  align-items: center;
  font-size: 12px;
  color: var(--color-muted);
}
.sf-saved {
  color: var(--color-accent);
  font-weight: 600;
}
.sf-card {
  display: grid;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
}
.sf-search-form {
  display: flex;
  gap: 8px;
}
.sf-search-form input {
  flex: 1;
}
.sf-inline-error {
  color: var(--color-danger);
  font-size: 12.5px;
}
.sf-search-results {
  display: grid;
  gap: 8px;
}
.sf-search-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-wash);
}
.sf-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  object-fit: cover;
  flex: 0 0 auto;
}
.sf-search-info {
  flex: 1;
  min-width: 0;
  display: grid;
}
.sf-search-info strong {
  font-size: 13px;
}
.sf-search-info span {
  font-size: 11.5px;
  color: var(--color-muted);
}
.sf-followed-tag {
  font-size: 12px;
  color: var(--color-accent);
  font-weight: 600;
}
.sf-manual-form {
  display: grid;
  grid-template-columns: minmax(180px, 1fr) minmax(180px, 1fr) auto;
  gap: 10px;
  align-items: end;
}
.field {
  display: grid;
  gap: 5px;
  font-size: 12px;
  color: var(--color-muted);
}
.sf-state,
.sf-empty {
  padding: 36px;
  border: 1px dashed var(--color-line);
  border-radius: 9px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
}
.sf-state.error {
  color: var(--color-danger);
  display: grid;
  gap: 10px;
  justify-items: center;
}
.sf-table-wrap {
  overflow: auto;
  border: 1px solid var(--color-line);
  border-radius: 8px;
}
.sf-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.sf-table th,
.sf-table td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--color-line);
  text-align: left;
  vertical-align: middle;
}
.sf-table th {
  color: var(--color-muted);
  background: var(--color-wash);
  white-space: nowrap;
}
.sf-table tr.disabled {
  opacity: 0.55;
}
.sf-user-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}
.nowrap {
  white-space: nowrap;
}
.muted {
  color: var(--color-muted);
}
.sf-edit-inline {
  display: flex;
  gap: 6px;
  align-items: center;
}
.actions-cell {
  display: flex;
  gap: 6px;
  white-space: nowrap;
}
.mini-btn {
  border: 1px solid var(--color-line);
  background: var(--color-panel);
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 12px;
}
.mini-btn.danger {
  color: var(--color-danger);
  border-color: var(--color-danger);
}
@media (max-width: 780px) {
  .sf-manual-form {
    grid-template-columns: 1fr;
  }
}
</style>
