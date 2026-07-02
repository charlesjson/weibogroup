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
          <span class="tracked-mark" :class="{ on: group.active }">{{ group.active ? '●' : Number(group.tracked) ? '◌' : '○' }}</span>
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
  display: grid;
  grid-template-columns: 1fr 30px;
  gap: 4px;
  align-items: center;
  padding-right: 8px;
  border-top: 1px solid color-mix(in srgb, var(--color-line) 62%, transparent);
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
  transition: background 140ms ease, box-shadow 140ms ease;
}

.group-button strong {
  display: block;
  font-weight: 600;
  margin-bottom: 1px;
}

.group-button:hover:not(.active) { background: color-mix(in srgb, var(--color-ink) 5%, transparent); }
.group-button.active {
  background: var(--color-panel);
  box-shadow: inset 3px 0 0 var(--color-accent);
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
