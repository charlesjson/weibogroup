<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { formatTime } from '../utils/format';
import type { Group } from '../types';

const props = defineProps<{ groups: Group[]; activeGroupId: string | null }>();
const emit = defineEmits<{
  (e: 'select', groupId: string): void;
  (e: 'reorder', groupIds: string[]): void;
  (e: 'context-menu', event: MouseEvent, group: Group): void;
}>();

const draggedGroupId = ref<string | null>(null);
const dropTarget = ref<{ groupId: string; position: 'before' | 'after' } | null>(null);
const filterText = ref<string>('');
const showFilter = computed<boolean>(() => props.groups.length >= 6);
const isFiltering = computed<boolean>(() => Boolean(filterText.value.trim()));
const filteredGroups = computed<Group[]>(() => {
  const q: string = filterText.value.trim().toLowerCase();
  if (!q) return props.groups;
  return props.groups.filter((g) => g.name.toLowerCase().includes(q) || g.groupId.toLowerCase().includes(q));
});

watch(
  () => props.groups.length,
  (len) => {
    if (len < 6 && filterText.value) filterText.value = '';
  },
);

function groupStatusKey(group: Group): string {
  if (group.active) return 'viewer.groupStatusActive';
  if (Number(group.tracked)) return 'viewer.groupStatusTracked';
  return 'viewer.groupStatusUntracked';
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
    <div class="panel-title">{{ $t('viewer.groups') }}</div>
    <div v-if="showFilter" class="group-filter">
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
          :class="{ active: group.groupId === activeGroupId }"
          @click="emit('select', group.groupId)"
        >
          <span
            class="tracked-mark"
            :class="{ on: group.active }"
            :title="$t(groupStatusKey(group))"
            :aria-label="$t(groupStatusKey(group))"
            >{{ group.active ? '●' : Number(group.tracked) ? '◌' : '○' }}</span
          >
          <span class="group-title">
            <strong>{{ group.name }}</strong>
            <span
              v-if="group.unreadCount"
              class="unread-count"
              :aria-label="$t('viewer.unreadCount', { count: group.unreadCount })"
              >{{ group.unreadCount }}</span
            >
          </span>
          <div class="muted">
            {{
              $t('viewer.groupStats', {
                count: group.messageCount ?? 0,
                time: group.lastMessageTime ? formatTime(group.lastMessageTime) : $t('viewer.noMessages'),
              })
            }}
          </div>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.group-column {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  padding: 14px 0 0;
  border-right: 1px solid var(--color-line);
  background: var(--color-wash);
  overflow: hidden;
}

.panel-title {
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.16em;
  color: var(--color-muted);
  padding: 0 16px 4px;
  flex-shrink: 0;
}

.group-filter {
  padding: 0 12px 4px;
  flex-shrink: 0;
}

.group-filter-input {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  padding: 5px 8px;
  font-size: 12px;
  outline: none;
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}

.group-filter-input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

.group-row.no-drag {
  cursor: default;
}

.group-list {
  display: flex;
  flex-direction: column;
  gap: 0;
  overflow-y: auto;
  flex: 1;
}

/* Hairline-separated rows; the active row is marked with a cinnabar inset bar
   and lifts to the panel color — no rounded pills. */
.group-row {
  position: relative;
  display: block;
  border-top: 1px solid color-mix(in srgb, var(--color-line) 62%, transparent);
  cursor: grab;
}

.group-row.dragging {
  cursor: grabbing;
  opacity: 0.52;
}

.group-row.drop-before::before,
.group-row.drop-after::after {
  content: '';
  position: absolute;
  left: 10px;
  right: 8px;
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
  width: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 10px 10px 11px 16px;
  text-align: left;
  cursor: pointer;
  font-size: 13px;
  transition:
    background 140ms ease,
    box-shadow 140ms ease;
}

.group-button strong {
  display: block;
  font-weight: 600;
  margin-bottom: 1px;
}

.group-button:hover:not(.active) {
  background: color-mix(in srgb, var(--color-ink) 5%, transparent);
}
.group-button.active {
  background: var(--color-panel);
  box-shadow: inset 3px 0 0 var(--color-accent);
}

.group-title {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
}
.group-title strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.unread-count {
  flex-shrink: 0;
  display: inline-block;
  padding: 1px 6px;
  border-radius: 10px;
  background: var(--color-accent);
  color: white;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.tracked-mark {
  float: right;
  font-size: 10px;
  color: var(--color-muted);
  opacity: 0.8;
}

.tracked-mark.on {
  color: var(--color-ok);
  opacity: 1;
}

.muted {
  color: var(--color-muted);
  font-size: 11px;
}

.empty-state {
  display: grid;
  min-height: 80px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}
</style>
