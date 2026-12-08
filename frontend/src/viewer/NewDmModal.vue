<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { listBilateralFriends, lookupWeiboUser } from '../api/messages';
import { localizedError } from '../utils/api';
import { proxiedAvatarUrl } from '../utils/assets';
import type { WeiboUserCandidate } from '../types';

const props = defineProps<{
  open: boolean;
  accountId: string | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'open-dm', uid: string, screenName?: string, avatarUrl?: string): void;
}>();

const { t } = useI18n({ useScope: 'global' });

const uidInput = ref<string>('');
const error = ref<string>('');
const inputRef = ref<HTMLInputElement | null>(null);
const bilateralFriends = ref<WeiboUserCandidate[]>([]);
const bilateralFriendsLoading = ref<boolean>(false);
const bilateralFriendsError = ref<string>('');
const lookedUpUser = ref<WeiboUserCandidate | null>(null);
const lookingUpUser = ref<boolean>(false);
let lookupController: AbortController | null = null;

const filteredBilateralFriends = computed<WeiboUserCandidate[]>(() => {
  const q = uidInput.value.trim().toLowerCase();
  if (!q) return bilateralFriends.value;
  return bilateralFriends.value.filter(
    (f) => f.screenName.toLowerCase().includes(q) || f.uid.toLowerCase().includes(q),
  );
});

function abortLookup(): void {
  lookupController?.abort();
  lookupController = null;
  lookingUpUser.value = false;
}

async function loadBilateralFriendsList(accountId: string): Promise<void> {
  bilateralFriendsLoading.value = true;
  bilateralFriendsError.value = '';
  try {
    const list = await listBilateralFriends(accountId);
    if (props.open && props.accountId === accountId) {
      bilateralFriends.value = list;
    }
  } catch (err: unknown) {
    if (props.open && props.accountId === accountId) {
      bilateralFriendsError.value = localizedError(err);
    }
  } finally {
    if (props.accountId === accountId) {
      bilateralFriendsLoading.value = false;
    }
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      abortLookup();
      return;
    }
    uidInput.value = '';
    error.value = '';
    lookedUpUser.value = null;
    bilateralFriends.value = [];
    bilateralFriendsError.value = '';
    if (props.accountId) {
      void loadBilateralFriendsList(props.accountId);
    }
    void nextTick(() => inputRef.value?.focus());
  },
);

onUnmounted(abortLookup);

async function lookupCandidate(): Promise<{ user: WeiboUserCandidate | null; aborted: boolean }> {
  const accountId = props.accountId;
  const query = uidInput.value.trim();
  if (!accountId || !query) return { user: null, aborted: false };
  lookupController?.abort();
  const controller = new AbortController();
  lookupController = controller;
  lookingUpUser.value = true;
  error.value = '';
  try {
    const user = await lookupWeiboUser(
      accountId,
      /^\d+$/u.test(query) ? { uid: query } : { screenName: query },
      { signal: controller.signal },
    );
    if (controller.signal.aborted || !props.open || props.accountId !== accountId) {
      return { user: null, aborted: true };
    }
    lookedUpUser.value = user;
    return { user, aborted: false };
  } catch (err: unknown) {
    if (controller.signal.aborted || !props.open || props.accountId !== accountId) {
      return { user: null, aborted: true };
    }
    lookedUpUser.value = null;
    error.value = t('viewer.userLookupFailed', { error: localizedError(err) });
    return { user: null, aborted: false };
  } finally {
    if (lookupController === controller) {
      lookingUpUser.value = false;
    }
  }
}

function startDmFromCandidate(candidate: WeiboUserCandidate): void {
  emit('close');
  emit('open-dm', candidate.uid, candidate.screenName, candidate.avatarUrl);
}

async function submit(): Promise<void> {
  const query = uidInput.value.trim();
  if (!query) return;
  if (
    lookedUpUser.value &&
    (lookedUpUser.value.uid === query ||
      lookedUpUser.value.screenName.toLowerCase() === query.toLowerCase())
  ) {
    startDmFromCandidate(lookedUpUser.value);
    return;
  }
  if (/^\d+$/u.test(query)) {
    const existing = bilateralFriends.value.find((f) => f.uid === query);
    if (existing) {
      startDmFromCandidate(existing);
      return;
    }
    const { user, aborted } = await lookupCandidate();
    if (aborted || !props.open) return;
    if (user) {
      startDmFromCandidate(user);
    } else {
      emit('close');
      emit('open-dm', query);
    }
    return;
  }
  await lookupCandidate();
}
</script>

<template>
  <div v-if="open" class="dm-modal-backdrop" role="presentation" @click.self="emit('close')">
    <form
      class="dm-modal new-dm-modal"
      role="dialog"
      aria-modal="true"
      :aria-label="$t('viewer.newDirectMessage')"
      @submit.prevent="submit"
    >
      <div class="dm-modal-header">
        <strong>{{ $t('viewer.newDirectMessage') }}</strong>
      </div>
      <div class="new-dm-search-row">
        <input
          ref="inputRef"
          v-model="uidInput"
          type="text"
          class="dm-modal-input"
          :placeholder="$t('viewer.newDmSearchPlaceholder')"
        />
        <button
          type="button"
          class="dm-modal-btn new-dm-lookup-btn"
          :disabled="!uidInput.trim() || lookingUpUser"
          @click="void lookupCandidate()"
        >
          {{ lookingUpUser ? $t('viewer.lookingUpUser') : $t('viewer.lookupWeiboUser') }}
        </button>
      </div>
      <div v-if="error" class="dm-modal-error">{{ error }}</div>
      <div v-if="lookedUpUser" class="new-dm-lookup-card">
        <img
          v-if="lookedUpUser.avatarUrl && accountId"
          class="new-dm-candidate-avatar"
          :src="proxiedAvatarUrl(accountId, lookedUpUser.avatarUrl)"
          :alt="lookedUpUser.screenName"
        />
        <span v-else class="new-dm-candidate-fallback">{{ lookedUpUser.screenName.slice(0, 1) }}</span>
        <div class="new-dm-candidate-meta">
          <strong>{{ lookedUpUser.screenName }}</strong>
          <small>UID {{ lookedUpUser.uid }}</small>
          <small v-if="lookedUpUser.description" class="new-dm-candidate-desc">{{
            lookedUpUser.description
          }}</small>
        </div>
        <button type="button" class="dm-modal-btn primary" @click="startDmFromCandidate(lookedUpUser)">
          {{ $t('viewer.newDmOpen') }}
        </button>
      </div>
      <div class="new-dm-friends-section">
        <div class="new-dm-friends-heading">{{ $t('viewer.bilateralFriends') }}</div>
        <div v-if="bilateralFriendsLoading" class="new-dm-friends-empty">
          {{ $t('viewer.loadingBilateralFriends') }}
        </div>
        <div v-else-if="bilateralFriendsError" class="dm-modal-error">{{ bilateralFriendsError }}</div>
        <div v-else-if="!filteredBilateralFriends.length" class="new-dm-friends-empty">
          {{ $t('viewer.noBilateralFriends') }}
        </div>
        <ul v-else class="new-dm-friends-list" role="listbox" :aria-label="$t('viewer.bilateralFriends')">
          <li v-for="friend in filteredBilateralFriends" :key="friend.uid">
            <button type="button" class="new-dm-friend-btn" @click="startDmFromCandidate(friend)">
              <img
                v-if="friend.avatarUrl && accountId"
                class="new-dm-candidate-avatar"
                :src="proxiedAvatarUrl(accountId, friend.avatarUrl)"
                :alt="friend.screenName"
              />
              <span v-else class="new-dm-candidate-fallback">{{ friend.screenName.slice(0, 1) }}</span>
              <span class="new-dm-candidate-meta">
                <strong>{{ friend.screenName }}</strong>
                <small>UID {{ friend.uid }}</small>
              </span>
            </button>
          </li>
        </ul>
      </div>
      <div class="dm-modal-actions">
        <button type="button" class="dm-modal-btn" @click="emit('close')">
          {{ $t('common.cancel') }}
        </button>
        <button type="submit" class="dm-modal-btn primary" :disabled="!uidInput.trim() || lookingUpUser">
          {{ $t('viewer.newDmOpen') }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.dm-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10025;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgb(0 0 0 / 42%);
}

.dm-modal {
  width: min(100%, 460px);
  display: grid;
  gap: 10px;
  padding: 16px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  color: var(--color-ink);
  box-shadow: var(--shadow-card);
}

.dm-modal-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.dm-modal-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font: inherit;
  font-size: 13px;
}

.dm-modal-error {
  font-size: 12px;
  color: var(--color-danger);
}

.dm-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.dm-modal-btn {
  padding: 6px 12px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  cursor: pointer;
  font-size: 13px;
}

.dm-modal-btn.primary {
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: #fff;
}

.dm-modal-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.new-dm-search-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.new-dm-lookup-btn {
  flex-shrink: 0;
  white-space: nowrap;
}

.new-dm-lookup-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-accent-soft) 50%, var(--color-surface));
}

.new-dm-friends-section {
  display: grid;
  gap: 6px;
}

.new-dm-friends-heading {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-muted);
}

.new-dm-friends-empty {
  padding: 10px;
  text-align: center;
  font-size: 12px;
  color: var(--color-muted);
  border: 1px dashed var(--color-line);
  border-radius: 8px;
}

.new-dm-friends-list {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 220px;
  overflow-y: auto;
  display: grid;
  gap: 4px;
}

.new-dm-friend-btn {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 9px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
}

.new-dm-friend-btn:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.new-dm-candidate-avatar,
.new-dm-candidate-fallback {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  flex-shrink: 0;
  object-fit: cover;
}

.new-dm-candidate-fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--color-surface-subtle);
  color: var(--color-accent);
  font-size: 13px;
  font-weight: 700;
}

.new-dm-candidate-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1 1 auto;
  gap: 1px;
}

.new-dm-candidate-meta strong {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.new-dm-candidate-meta small {
  font-size: 11px;
  color: var(--color-muted);
}

.new-dm-candidate-desc {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
