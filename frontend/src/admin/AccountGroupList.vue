<script setup lang="ts">
import { ref, watch } from 'vue';
import { formatTime } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import type { Account, Group } from '../types';
import GroupMembersPanel from './GroupMembersPanel.vue';
import { requestProfileSync } from '../api/accounts';

const props = defineProps<{ account: Account; groups: Group[] }>();
const emit = defineEmits<{
  (e: 'set-tracked', groupId: string, tracked: boolean): void;
  (e: 'delete-messages', accountId: string, groupId: string | null): void;
}>();

const expandedGroup = ref<string | null>(null);
const syncingGroup = ref<string | null>(null);
const syncFeedback = ref<Record<string, 'ok' | 'error'>>({});
const failedAvatars = ref<Set<string>>(new Set());

watch(
  () => props.groups,
  () => {
    failedAvatars.value = new Set();
  },
);

function groupAvatarSrc(group: Group): string {
  if (!group.avatarUrl || failedAvatars.value.has(group.groupId)) return '';
  return proxiedAvatarUrl(props.account.accountId, group.avatarUrl);
}

function onAvatarError(groupId: string): void {
  const next = new Set(failedAvatars.value);
  next.add(groupId);
  failedAvatars.value = next;
}

function groupBadgeLetter(name: string): string {
  const trimmed = name.trim();
  return trimmed ? Array.from(trimmed)[0].toUpperCase() : '#';
}

function toggleMembers(groupId: string): void {
  expandedGroup.value = expandedGroup.value === groupId ? null : groupId;
}

async function syncProfiles(groupId: string): Promise<void> {
  if (syncingGroup.value) return;
  syncingGroup.value = groupId;
  const next: { [x: string]: 'ok' | 'error' } = { ...syncFeedback.value };
  delete next[groupId];
  syncFeedback.value = next;
  try {
    await requestProfileSync(props.account.accountId, groupId);
    syncFeedback.value = { ...syncFeedback.value, [groupId]: 'ok' };
  } catch {
    syncFeedback.value = { ...syncFeedback.value, [groupId]: 'error' };
  } finally {
    syncingGroup.value = null;
  }
}
</script>

<template>
  <div class="group-list">
    <div v-if="!groups.length" class="empty-state">{{ $t('viewer.noSyncedGroups') }}</div>

    <div v-for="group in groups" :key="group.groupId" class="group-wrap">
      <div class="group-row">
        <div class="group-avatar-wrap" aria-hidden="true">
          <img
            v-if="groupAvatarSrc(group)"
            class="group-avatar"
            :src="groupAvatarSrc(group)"
            alt=""
            @error="onAvatarError(group.groupId)"
          />
          <span v-else class="group-avatar-letter">{{ groupBadgeLetter(group.name) }}</span>
        </div>
        <div class="group-info">
          <div class="group-name-line">
            <strong class="group-name">{{ group.name }}</strong>
            <span v-if="Number(group.tracked)" class="fetch-badge" :class="{ live: group.active }">{{
              group.active ? $t('admin.ui.collecting') : $t('admin.ui.pending')
            }}</span>
            <span v-else class="fetch-badge off">{{ $t('admin.ui.notTracked') }}</span>
          </div>
          <div class="muted">
            {{
              $t('admin.ui.messageCoverage', {
                count: group.messageCount ?? 0,
                first: formatTime(group.firstMessageTime),
                last: formatTime(group.lastMessageTime),
              })
            }}
          </div>
        </div>
        <div class="group-actions">
          <button
            v-if="Number(group.tracked)"
            type="button"
            class="ghost-button"
            @click="toggleMembers(group.groupId)"
          >
            {{ expandedGroup === group.groupId ? $t('admin.ui.hideMembers') : $t('admin.ui.showMembers') }}
          </button>
          <button
            type="button"
            class="ghost-button"
            :disabled="syncingGroup === group.groupId"
            @click="syncProfiles(group.groupId)"
          >
            {{
              syncingGroup === group.groupId ? $t('admin.ui.syncingProfiles') : $t('admin.ui.syncProfiles')
            }}
          </button>
          <button type="button" @click="emit('set-tracked', group.groupId, !Number(group.tracked))">
            {{ Number(group.tracked) ? $t('viewer.stopTracking') : $t('viewer.startTracking') }}
          </button>
          <button
            type="button"
            class="danger-button"
            @click="emit('delete-messages', account.accountId, group.groupId)"
          >
            {{ $t('admin.ui.deleteMessages') }}
          </button>
          <span v-if="syncFeedback[group.groupId]" class="sync-feedback" :class="syncFeedback[group.groupId]">
            {{
              syncFeedback[group.groupId] === 'ok'
                ? $t('admin.ui.profileSyncQueued')
                : $t('admin.ui.profileSyncFailed')
            }}
          </span>
        </div>
      </div>

      <GroupMembersPanel
        v-if="expandedGroup === group.groupId"
        :account-id="account.accountId"
        :group-id="group.groupId"
        :group-name="group.name"
      />
    </div>
  </div>
</template>

<style scoped>
.group-list {
  display: grid;
  gap: 8px;
}

.group-wrap {
  display: grid;
  gap: 0;
}

.group-row {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  border: 1px solid var(--color-line);
  border-radius: 9px;
  padding: 12px 14px;
  background: var(--color-wash);
}

.group-avatar-wrap {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: var(--color-panel);
  border: 1px solid var(--color-line);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  flex-shrink: 0;
}

.group-avatar {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.group-avatar-letter {
  font-size: 13px;
  font-weight: 700;
  color: var(--color-muted);
}

.group-info {
  flex: 1 1 auto;
  display: grid;
  gap: 3px;
  min-width: 0;
}

.group-name-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.group-name {
  font-size: 13px;
}

.fetch-badge {
  font-size: 11px;
  font-weight: 600;
  border-radius: 999px;
  padding: 1px 8px;
  color: var(--color-muted);
  background: var(--color-panel);
  border: 1px solid var(--color-line);
}

.fetch-badge.live {
  color: var(--color-ok);
  background: var(--color-ok-soft);
  border-color: transparent;
}
.fetch-badge.off {
  opacity: 0.7;
}

.muted {
  color: var(--color-muted);
  font-size: 12px;
}

.group-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-shrink: 0;
}
.sync-feedback {
  font-size: 11px;
  color: var(--color-ok);
}
.sync-feedback.error {
  color: var(--color-danger);
}

/* Actions are ink; the cinnabar accent stays reserved for danger. */
button {
  border: none;
  border-radius: 7px;
  background: var(--color-ink);
  color: var(--color-panel);
  padding: 8px 14px;
  font-weight: 500;
  font-size: 13px;
  transition:
    opacity 140ms ease,
    background 140ms ease;
}

button:hover {
  opacity: 0.85;
}

.ghost-button {
  background: var(--color-surface);
  color: var(--color-ink);
  border: 1px solid var(--color-line);
}
.ghost-button:hover {
  background: var(--color-wash);
  opacity: 1;
}

.danger-button {
  background: var(--color-danger);
}
.danger-button:hover {
  background: var(--color-danger-h);
}

.empty-state {
  display: grid;
  min-height: 80px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}

@media (max-width: 980px) {
  .group-row,
  .group-actions {
    flex-direction: column;
    align-items: flex-start;
  }
  .group-actions {
    align-items: stretch;
    width: 100%;
  }
}
</style>
