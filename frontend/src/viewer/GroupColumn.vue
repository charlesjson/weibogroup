<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import ActionIcon from '../components/ActionIcon.vue';
import { fallbackAvatar, formatTime } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';
import type { ConversationTab, DirectMessageContact, Group } from '../types';

const props = withDefaults(
  defineProps<{
    groups: Group[];
    activeGroupId: string | null;
    dmContacts?: DirectMessageContact[];
    dmLoading?: boolean;
    dmError?: string;
    activeDmUid?: string | null;
    accountId?: string | null;
    conversationTab?: ConversationTab;
    pinnedGroupIds?: ReadonlySet<string>;
    mutedGroupIds?: ReadonlySet<string>;
    pinnedDmUids?: ReadonlySet<string>;
    blockedDmUids?: ReadonlySet<string>;
    publicDmBlocked?: boolean | null;
    publicDmBusy?: boolean;
    specialFollowUnreadByGroup?: ReadonlyMap<string, number>;
  }>(),
  {
    dmContacts: () => [],
    dmLoading: false,
    dmError: '',
    activeDmUid: null,
    accountId: null,
    conversationTab: 'all',
    pinnedGroupIds: () => new Set<string>(),
    mutedGroupIds: () => new Set<string>(),
    pinnedDmUids: () => new Set<string>(),
    blockedDmUids: () => new Set<string>(),
    publicDmBlocked: null,
    publicDmBusy: false,
    specialFollowUnreadByGroup: () => new Map<string, number>(),
  },
);

const emit = defineEmits<{
  (e: 'select', groupId: string): void;
  (e: 'reorder', groupIds: string[]): void;
  (e: 'context-menu', event: MouseEvent, group: Group): void;
  (e: 'select-dm', contact: DirectMessageContact): void;
  (e: 'dm-context-menu', event: MouseEvent, contact: DirectMessageContact): void;
  (e: 'refresh-dms'): void;
  (e: 'new-dm'): void;
  (e: 'mark-read', group: Group): void;
  (e: 'toggle-public-block'): void;
  (e: 'destroy-all-public-dms'): void;
  (e: 'update:conversationTab', tab: ConversationTab): void;
}>();

const draggedGroupId = ref<string | null>(null);
const dropTarget = ref<{ groupId: string; position: 'before' | 'after' } | null>(null);
const filterText = ref<string>('');
const dmFilter = ref<'all' | 'followed' | 'unfollowed'>('all');
const failedGroupAvatars = ref<Set<string>>(new Set());
const isFiltering = computed<boolean>(() => Boolean(filterText.value.trim()));

watch(
  () => props.groups,
  () => {
    failedGroupAvatars.value = new Set();
  },
);

function groupAvatarSrc(group: Group): string {
  if (!group.avatarUrl || failedGroupAvatars.value.has(group.groupId)) return '';
  return proxiedAvatarUrl(group.accountId || props.accountId || '', group.avatarUrl);
}

function onGroupAvatarError(groupId: string): void {
  const next = new Set(failedGroupAvatars.value);
  next.add(groupId);
  failedGroupAvatars.value = next;
}

const unfollowedDmCount = computed<number>(
  () => props.dmContacts.filter((dm) => Boolean(dm.isUnfollowed)).length,
);
const unfollowedUnreadCount = computed<number>(() =>
  props.dmContacts.reduce((acc, dm) => acc + (dm.isUnfollowed ? dm.unreadCount : 0), 0),
);

function isGroupPinned(groupId: string): boolean {
  return props.pinnedGroupIds.has(groupId);
}

function isGroupMuted(groupId: string): boolean {
  return props.mutedGroupIds.has(groupId);
}

function isDmPinned(dm: DirectMessageContact): boolean {
  return Boolean(dm.pinned || props.pinnedDmUids.has(dm.uid));
}

function isDmBlocked(dm: DirectMessageContact): boolean {
  return Boolean(dm.blocked || props.blockedDmUids.has(dm.uid));
}

const filteredGroups = computed<Group[]>(() => {
  const q: string = filterText.value.trim().toLowerCase();
  const matched = props.groups.filter((g) => {
    if (props.conversationTab === 'unread' && !(g.unreadCount && g.unreadCount > 0)) return false;
    if (props.conversationTab === 'dms') return false;
    if (!q) return true;
    return g.name.toLowerCase().includes(q) || g.groupId.toLowerCase().includes(q);
  });
  return [...matched].sort((a, b) => Number(isGroupPinned(b.groupId)) - Number(isGroupPinned(a.groupId)));
});

const filteredDms = computed<DirectMessageContact[]>(() => {
  const q: string = filterText.value.trim().toLowerCase();
  const matched = props.dmContacts.filter((dm) => {
    if (props.conversationTab === 'unread' && !(dm.unreadCount > 0)) return false;
    if (props.conversationTab === 'groups') return false;
    if (dmFilter.value === 'followed' && dm.isUnfollowed) return false;
    if (dmFilter.value === 'unfollowed' && !dm.isUnfollowed) return false;
    if (!q) return true;
    return (
      dm.screenName.toLowerCase().includes(q) ||
      dm.uid.toLowerCase().includes(q) ||
      dm.lastMessage.toLowerCase().includes(q)
    );
  });
  return [...matched].sort((a, b) => Number(isDmPinned(b)) - Number(isDmPinned(a)));
});

const showGroupsSection = computed<boolean>(() => props.conversationTab !== 'dms');
const showDmsSection = computed<boolean>(() => props.conversationTab !== 'groups');

function groupStatusKey(group: Group): string {
  if (group.active) return 'viewer.groupStatusActive';
  if (Number(group.tracked)) return 'viewer.groupStatusTracked';
  return 'viewer.groupStatusUntracked';
}

function groupBadgeLetter(name: string): string {
  const trimmed = name.trim();
  return trimmed ? Array.from(trimmed)[0].toUpperCase() : '#';
}

function onDragStart(event: DragEvent, groupId: string): void {
  draggedGroupId.value = groupId;
  dropTarget.value = null;
  event.dataTransfer?.setData('text/plain', groupId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function onDragOver(event: DragEvent, groupId: string): void {
  const dragged: string | null = draggedGroupId.value;
  if (!dragged || dragged === groupId) return;
  const row = event.currentTarget as HTMLElement | null;
  const rect: DOMRect | undefined = row?.getBoundingClientRect();
  const position: 'before' | 'after' =
    rect && event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
  dropTarget.value = { groupId, position };
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
}

function onDrop(groupId: string): void {
  const dragged: string | null = draggedGroupId.value;
  const target: typeof dropTarget.value = dropTarget.value;
  draggedGroupId.value = null;
  dropTarget.value = null;
  if (!dragged || dragged === groupId) return;

  const groupIds: string[] = props.groups.map((group) => group.groupId);
  const sourceIndex: number = groupIds.indexOf(dragged);
  if (sourceIndex < 0) return;
  groupIds.splice(sourceIndex, 1);

  const targetIndex: number = groupIds.indexOf(groupId);
  if (targetIndex < 0) return;
  const insertIndex: number = target?.position === 'after' ? targetIndex + 1 : targetIndex;
  groupIds.splice(insertIndex, 0, dragged);
  emit('reorder', groupIds);
}

function onDragEnd(): void {
  draggedGroupId.value = null;
  dropTarget.value = null;
}
</script>

<template>
  <div class="group-column">
    <div class="sidebar-header">
      <span class="panel-title">{{ $t('viewer.conversations') }}</span>
      <div class="sidebar-actions">
        <button
          v-if="showDmsSection && accountId"
          type="button"
          class="sidebar-icon-btn"
          :title="$t('viewer.refreshDms')"
          :aria-label="$t('viewer.refreshDms')"
          @click="emit('refresh-dms')"
        >
          ↻
        </button>
        <button
          v-if="accountId"
          type="button"
          class="sidebar-icon-btn"
          :title="$t('viewer.newDirectMessage')"
          :aria-label="$t('viewer.newDirectMessage')"
          @click="emit('new-dm')"
        >
          ＋
        </button>
      </div>
    </div>

    <div class="conv-tabs" role="tablist" :aria-label="$t('viewer.conversations')">
      <button
        v-for="tab in ['all', 'groups', 'dms', 'unread'] as const"
        :key="tab"
        type="button"
        role="tab"
        class="conv-tab"
        :class="{ active: conversationTab === tab }"
        :aria-selected="conversationTab === tab"
        @click="emit('update:conversationTab', tab)"
      >
        {{ $t(`viewer.tab_${tab}`) }}
      </button>
    </div>

    <div class="group-filter">
      <input
        v-model="filterText"
        type="search"
        class="group-filter-input"
        :placeholder="$t('viewer.filterGroups')"
        :aria-label="$t('viewer.filterGroups')"
        @keydown.esc="filterText = ''"
      />
    </div>

    <div class="group-list">
      <template v-if="showGroupsSection">
        <div v-if="conversationTab === 'all'" class="section-heading">
          {{ $t('viewer.groups') }} ({{ filteredGroups.length }})
        </div>
        <div v-if="!groups.length" class="empty-state compact-empty">{{ $t('viewer.noSyncedGroups') }}</div>
        <div v-else-if="!filteredGroups.length" class="empty-state compact-empty">
          {{ $t('viewer.noMatchingGroups') }}
        </div>
        <div
          v-for="group in filteredGroups"
          :key="group.groupId"
          class="group-row"
          :class="{
            dragging: draggedGroupId === group.groupId,
            'drop-before': dropTarget?.groupId === group.groupId && dropTarget.position === 'before',
            'drop-after': dropTarget?.groupId === group.groupId && dropTarget.position === 'after',
            'no-drag': isFiltering,
          }"
          :draggable="!isFiltering"
          @dragstart="!isFiltering && onDragStart($event, group.groupId)"
          @dragover.prevent="!isFiltering && onDragOver($event, group.groupId)"
          @drop.prevent="!isFiltering && onDrop(group.groupId)"
          @dragend="onDragEnd"
          @contextmenu.prevent="emit('context-menu', $event, group)"
        >
          <button
            type="button"
            class="group-button"
            :class="{ active: !activeDmUid && group.groupId === activeGroupId }"
            @click="emit('select', group.groupId)"
          >
            <span class="conv-badge" :class="{ active: group.active }">
              <img
                v-if="groupAvatarSrc(group)"
                class="group-avatar"
                :src="groupAvatarSrc(group)"
                alt=""
                @error="onGroupAvatarError(group.groupId)"
              />
              <template v-else>{{ groupBadgeLetter(group.name) }}</template>
              <span
                class="tracked-mark"
                :class="{ on: group.active, tracked: Number(group.tracked) }"
                :title="$t(groupStatusKey(group))"
                :aria-label="$t(groupStatusKey(group))"
              ></span>
            </span>
            <span class="conv-body">
              <span class="group-title">
                <span class="conv-name-wrap">
                  <strong>{{ group.name }}</strong>
                  <span
                    v-if="isGroupPinned(group.groupId)"
                    class="conv-flag pinned-badge"
                    :title="$t('viewer.pinnedBadge')"
                    :aria-label="$t('viewer.pinnedBadge')"
                    >📌</span
                  >
                  <span
                    v-if="isGroupMuted(group.groupId)"
                    class="conv-flag muted-badge"
                    :title="$t('viewer.groupMutedBadge')"
                    :aria-label="$t('viewer.groupMutedBadge')"
                    >🔕</span
                  >
                </span>
                <span
                  v-if="specialFollowUnreadByGroup.get(group.groupId)"
                  class="special-follow-count"
                  :title="$t('viewer.specialFollowGroupUnread', { count: specialFollowUnreadByGroup.get(group.groupId) })"
                  :aria-label="$t('viewer.specialFollowGroupUnread', { count: specialFollowUnreadByGroup.get(group.groupId) })"
                  >★ {{ specialFollowUnreadByGroup.get(group.groupId) }}</span
                >
                <span
                  v-if="group.unreadCount"
                  class="unread-count"
                  :aria-label="$t('viewer.unreadCount', { count: group.unreadCount })"
                  >{{ group.unreadCount }}</span
                >
              </span>
              <span class="muted">
                {{
                  $t('viewer.groupStats', {
                    count: group.messageCount ?? 0,
                    time: group.lastMessageTime ? formatTime(group.lastMessageTime) : $t('viewer.noMessages'),
                  })
                }}
              </span>
            </span>
          </button>
          <button
            v-if="group.unreadCount"
            type="button"
            class="group-mark-read-btn"
            :title="$t('viewer.markGroupRead')"
            :aria-label="$t('viewer.markGroupReadTarget', { name: group.name })"
            @click.stop="emit('mark-read', group)"
          >
            <ActionIcon name="mark-read" />
          </button>
        </div>
      </template>

      <template v-if="showDmsSection">
        <div class="section-heading">
          <span>{{ $t('viewer.directMessages') }}</span>
          <span v-if="dmLoading" class="section-meta">{{ $t('common.loading') }}</span>
        </div>
        <div
          v-if="dmContacts.length || dmFilter !== 'all'"
          class="dm-subfilters"
          role="group"
          :aria-label="$t('viewer.directMessages')"
        >
          <button
            type="button"
            class="dm-subfilter-btn"
            :class="{ active: dmFilter === 'all' }"
            @click="dmFilter = 'all'"
          >
            {{ $t('viewer.dmFilterAll') }}
          </button>
          <button
            type="button"
            class="dm-subfilter-btn"
            :class="{ active: dmFilter === 'followed' }"
            @click="dmFilter = 'followed'"
          >
            {{ $t('viewer.dmFilterFollowed') }}
          </button>
          <button
            type="button"
            class="dm-subfilter-btn"
            :class="{ active: dmFilter === 'unfollowed' }"
            @click="dmFilter = 'unfollowed'"
          >
            <span>{{ $t('viewer.dmFilterUnfollowed') }} ({{ unfollowedDmCount }})</span>
            <span v-if="unfollowedUnreadCount > 0" class="dm-subfilter-dot">{{ unfollowedUnreadCount }}</span>
          </button>
        </div>
        <div v-if="dmFilter === 'unfollowed' && accountId" class="dm-unfollowed-actions">
          <button
            type="button"
            class="dm-bulk-btn dm-bulk-block"
            :class="{ active: publicDmBlocked }"
            :disabled="publicDmBusy"
            @click="emit('toggle-public-block')"
          >
            {{ publicDmBlocked ? $t('viewer.dmPublicUnblockAll') : $t('viewer.dmPublicBlockAll') }}
          </button>
          <button
            type="button"
            class="dm-bulk-btn dm-bulk-destroy danger"
            :disabled="publicDmBusy"
            @click="emit('destroy-all-public-dms')"
          >
            {{ $t('viewer.dmPublicDestroyAll') }}
          </button>
        </div>
        <div v-if="dmError" class="empty-state compact-empty">{{ dmError }}</div>
        <div v-else-if="!dmLoading && !filteredDms.length" class="empty-state compact-empty">
          {{ $t('viewer.noDirectMessages') }}
        </div>
        <div
          v-for="dm in filteredDms"
          :key="dm.uid"
          class="dm-row"
          :class="{ 'is-pinned': isDmPinned(dm) }"
          @contextmenu.prevent="emit('dm-context-menu', $event, dm)"
        >
          <button
            type="button"
            class="group-button dm-button"
            :class="{ active: activeDmUid === dm.uid }"
            @click="emit('select-dm', dm)"
          >
            <img
              class="dm-avatar"
              :src="
                (accountId && dm.avatarUrl ? proxiedAvatarUrl(accountId, dm.avatarUrl) : '') ||
                fallbackAvatar(dm.screenName)
              "
              :alt="dm.screenName"
            />
            <span class="conv-body">
              <span class="group-title">
                <span class="dm-name-wrap">
                  <strong>{{ dm.screenName }}</strong>
                  <span
                    v-if="isDmPinned(dm)"
                    class="conv-flag pinned-badge"
                    :title="$t('viewer.pinnedBadge')"
                    :aria-label="$t('viewer.pinnedBadge')"
                    >📌</span
                  >
                  <span v-if="isDmBlocked(dm)" class="dm-blocked-badge">{{
                    $t('viewer.dmBlockedBadge')
                  }}</span>
                  <span v-if="dm.isUnfollowed" class="dm-unfollowed-badge">{{
                    $t('viewer.dmUnfollowedTag')
                  }}</span>
                </span>
                <span v-if="dm.unreadCount" class="unread-count">{{ dm.unreadCount }}</span>
              </span>
              <span class="dm-preview">
                <span class="dm-snippet">{{ dm.lastMessage || `UID ${dm.uid}` }}</span>
                <span v-if="dm.lastMessageTime" class="dm-time">{{ formatTime(dm.lastMessageTime) }}</span>
              </span>
            </span>
          </button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.group-column {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  padding: 12px 0 6px;
  border-right: 1px solid var(--color-line);
  background: var(--color-wash);
  overflow: hidden;
}

.sidebar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px 0 14px;
  flex-shrink: 0;
}

.panel-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--color-muted);
}

.sidebar-actions {
  display: flex;
  gap: 4px;
}

.sidebar-icon-btn {
  width: 24px;
  height: 24px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 13px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.sidebar-icon-btn:hover {
  color: var(--color-ink);
  border-color: var(--color-muted);
}

.conv-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 3px;
  margin: 0 10px;
  padding: 3px;
  border-radius: 8px;
  background: var(--color-surface-subtle);
  flex-shrink: 0;
}

.conv-tab {
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
  padding: 4px 2px;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 120ms ease,
    color 120ms ease;
}

.conv-tab.active {
  background: var(--color-panel);
  color: var(--color-ink);
  font-weight: 600;
  box-shadow: var(--shadow-card);
}

.group-filter {
  padding: 0 10px;
  flex-shrink: 0;
}

.group-filter-input {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 6px 10px;
  font-size: 12px;
  outline: none;
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}

.group-filter-input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 2px var(--color-accent-soft);
}

.group-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 8px;
  overflow-y: auto;
  flex: 1;
}

.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 6px 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--color-muted);
}

.section-meta {
  font-weight: 400;
}

.group-row,
.dm-row {
  position: relative;
  display: block;
}

.group-row {
  cursor: grab;
}

.group-row.no-drag {
  cursor: default;
}

.group-row.dragging {
  cursor: grabbing;
  opacity: 0.5;
}

.group-row.drop-before::before,
.group-row.drop-after::after {
  content: '';
  position: absolute;
  left: 6px;
  right: 6px;
  z-index: 2;
  height: 2px;
  border-radius: 999px;
  background: var(--color-accent);
}

.group-row.drop-before::before {
  top: -1px;
}

.group-row.drop-after::after {
  bottom: -1px;
}

.group-button {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--color-ink);
  padding: 8px 9px;
  text-align: left;
  cursor: pointer;
  font-size: 13px;
  transition:
    background 140ms ease,
    box-shadow 140ms ease;
}

.group-button:hover:not(.active) {
  background: color-mix(in srgb, var(--color-ink) 5%, transparent);
}

.group-button.active {
  background: var(--color-panel);
  box-shadow:
    var(--shadow-card),
    inset 3px 0 0 var(--color-accent);
}

.conv-badge {
  position: relative;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--color-surface-subtle);
  color: var(--color-ink);
  font-size: 13px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.group-button.active .conv-badge {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.group-avatar {
  width: 100%;
  height: 100%;
  border-radius: inherit;
  object-fit: cover;
  display: block;
}

.tracked-mark {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--color-muted);
  border: 2px solid var(--color-wash);
  opacity: 0.45;
}

.tracked-mark.tracked {
  opacity: 0.85;
}

.tracked-mark.on {
  background: var(--color-ok);
  opacity: 1;
}

.dm-avatar {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  object-fit: cover;
  background: var(--color-surface-subtle);
  flex-shrink: 0;
}

.conv-body {
  min-width: 0;
  flex: 1 1 auto;
  display: grid;
  gap: 2px;
}

.group-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-width: 0;
  gap: 6px;
}

.group-title strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}

.unread-count {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.special-follow-count {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.16);
  color: #d97706;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.group-mark-read-btn {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-accent);
  box-shadow: var(--shadow-card);
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition:
    opacity 120ms ease,
    background 120ms ease,
    border-color 120ms ease;
}

.group-row:hover .group-mark-read-btn,
.group-row:focus-within .group-mark-read-btn {
  opacity: 1;
  pointer-events: auto;
}

.group-mark-read-btn:hover {
  background: var(--color-accent-soft);
  border-color: var(--color-accent);
}

.muted,
.dm-preview {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  color: var(--color-muted);
  font-size: 11.5px;
}

.dm-snippet {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dm-time {
  flex-shrink: 0;
  font-size: 10.5px;
}

.dm-subfilters {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 2px 10px 6px;
}

.dm-subfilter-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.dm-subfilter-btn:hover {
  color: var(--color-ink);
  border-color: var(--color-muted);
}

.dm-subfilter-btn.active {
  background: var(--color-accent-soft);
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  color: var(--color-accent);
  font-weight: 600;
}

.dm-subfilter-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 10px;
  font-weight: 600;
}

.conv-name-wrap,
.dm-name-wrap {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
}

.conv-flag {
  flex-shrink: 0;
  font-size: 11px;
  line-height: 1;
}

.dm-unfollowed-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 2px 10px 8px;
}

.dm-bulk-btn {
  flex: 1 1 auto;
  padding: 4px 8px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.dm-bulk-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.dm-bulk-btn.active {
  background: var(--color-accent-soft);
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  color: var(--color-accent);
}

.dm-bulk-btn.danger {
  border-color: color-mix(in srgb, var(--color-danger) 40%, var(--color-line));
  color: var(--color-danger);
}

.dm-bulk-btn.danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  border-color: var(--color-danger);
}

.dm-bulk-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.dm-blocked-badge {
  flex-shrink: 0;
  padding: 1px 5px;
  border: 1px solid color-mix(in srgb, var(--color-danger) 45%, var(--color-line));
  border-radius: 4px;
  background: color-mix(in srgb, var(--color-danger) 12%, transparent);
  color: var(--color-danger);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.3;
}

.dm-unfollowed-badge {
  flex-shrink: 0;
  padding: 1px 5px;
  border: 1px solid color-mix(in srgb, var(--color-warn) 45%, var(--color-line));
  border-radius: 4px;
  background: color-mix(in srgb, var(--color-warn) 12%, transparent);
  color: var(--color-warn);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.3;
}

.empty-state {
  display: grid;
  min-height: 64px;
  place-items: center;
  padding: 8px;
  text-align: center;
  color: var(--color-muted);
  font-size: 12px;
}
</style>
