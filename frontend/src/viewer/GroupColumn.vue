<script setup lang="ts">
import { formatTime } from '../utils/format';
import type { Group } from '../types';

defineProps<{ groups: Group[]; activeGroupId: string | null }>();
const emit = defineEmits<{
  (e: 'select', groupId: string): void;
  (e: 'set-tracked', groupId: string, tracked: boolean): void;
}>();
</script>

<template>
  <div class="group-column">
    <div class="panel-title">{{ $t('viewer.groups') }}</div>
    <div class="group-list">
      <div v-if="!groups.length" class="empty-state compact-empty">{{ $t('viewer.noSyncedGroups') }}</div>
      <div v-for="group in groups" :key="group.groupId" class="group-row">
        <button
          type="button"
          class="group-button"
          :class="{ active: group.groupId === activeGroupId }"
          @click="emit('select', group.groupId)"
        >
          <span class="tracked-mark">{{ group.active ? '✅' : Number(group.tracked) ? '◌' : '□' }}</span>
          <strong>{{ group.name }}</strong>
          <div class="muted">{{ $t('viewer.groupStats', { count: group.messageCount ?? 0, time: group.lastMessageTime ? formatTime(group.lastMessageTime) : $t('viewer.noMessages') }) }}</div>
        </button>
        <button
          type="button"
          class="icon-button"
          :title="Number(group.tracked) ? $t('viewer.stopTracking') : $t('viewer.startTracking')"
          @click="emit('set-tracked', group.groupId, !Number(group.tracked))"
        >{{ Number(group.tracked) ? $t('viewer.stopShort') : $t('viewer.startShort') }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.group-column {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  padding: 12px 10px;
  border-right: 1px solid var(--color-line);
  background: var(--color-wash);
  overflow: hidden;
}

.panel-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--color-muted);
  padding: 2px 6px;
  flex-shrink: 0;
}

.group-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  flex: 1;
}

.group-row {
  display: grid;
  grid-template-columns: 1fr 30px;
  gap: 4px;
}

.group-button {
  width: 100%;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  padding: 8px 10px;
  text-align: left;
  cursor: pointer;
  font-size: 13px;
  transition: background 140ms ease, border-color 140ms ease;
}

.group-button strong {
  display: block;
  font-weight: 600;
  margin-bottom: 1px;
}

.group-button:hover:not(.active) { background: rgb(255 255 255 / 75%); }
.group-button.active { border-color: var(--color-accent); background: var(--color-panel); }

.tracked-mark {
  float: right;
  font-size: 11px;
  opacity: 0.7;
}

.muted {
  color: var(--color-muted);
  font-size: 12px;
}

.icon-button {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: transparent;
  color: var(--color-muted);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  align-self: center;
}

.icon-button:hover {
  background: var(--color-wash);
  border-color: var(--color-line);
  color: var(--color-ink);
}

.empty-state {
  display: grid;
  min-height: 80px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}
</style>
