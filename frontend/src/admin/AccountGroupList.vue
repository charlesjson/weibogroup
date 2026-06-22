<script setup lang="ts">
import { ref } from 'vue';
import { formatTime } from '../utils/format';
import type { Account, Group } from '../types';
import GroupMembersPanel from './GroupMembersPanel.vue';

const props = defineProps<{ account: Account; groups: Group[] }>();
const emit = defineEmits<{
  (e: 'set-tracked', groupId: string, tracked: boolean): void;
  (e: 'delete-messages', accountId: string, groupId: string | null): void;
}>();

const expandedGroup = ref<string | null>(null);

function toggleMembers(groupId: string): void {
  expandedGroup.value = expandedGroup.value === groupId ? null : groupId;
}
</script>

<template>
  <div class="group-list">
    <div v-if="!groups.length" class="empty-state">该账号还没有同步到群组</div>

    <div v-for="group in groups" :key="group.groupId" class="group-wrap">
      <div class="group-row">
        <div class="group-info">
          <div class="group-name-line">
            <strong class="group-name">{{ group.name }}</strong>
            <span
              v-if="Number(group.tracked)"
              class="fetch-badge"
              :class="{ live: group.active }"
            >{{ group.active ? '● 采集中' : '◌ 待采集' }}</span>
            <span v-else class="fetch-badge off">○ 未采集</span>
          </div>
          <div class="muted">{{ group.messageCount ?? 0 }} 条 · 最新 {{ formatTime(group.lastMessageTime) }}</div>
        </div>
        <div class="group-actions">
          <button
            v-if="Number(group.tracked)"
            type="button"
            class="ghost-button"
            @click="toggleMembers(group.groupId)"
          >{{ expandedGroup === group.groupId ? '收起成员' : '查看成员' }}</button>
          <button
            type="button"
            @click="emit('set-tracked', group.groupId, !Number(group.tracked))"
          >{{ Number(group.tracked) ? '停止抓取' : '开始抓取' }}</button>
          <button
            type="button"
            class="danger-button"
            @click="emit('delete-messages', account.accountId, group.groupId)"
          >删除消息</button>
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
.group-list { display: grid; gap: 8px; }

.group-wrap { display: grid; gap: 0; }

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

.group-info { display: grid; gap: 3px; min-width: 0; }

.group-name-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.group-name { font-size: 13px; }

.fetch-badge {
  font-size: 11px;
  font-weight: 600;
  border-radius: 999px;
  padding: 1px 8px;
  color: var(--color-muted);
  background: var(--color-panel);
  border: 1px solid var(--color-line);
}

.fetch-badge.live { color: var(--color-accent); background: var(--color-accent-soft); border-color: transparent; }
.fetch-badge.off { opacity: 0.7; }

.muted { color: var(--color-muted); font-size: 12px; }

.group-actions { display: flex; gap: 8px; align-items: center; flex-shrink: 0; }

button {
  border: none;
  border-radius: 7px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  padding: 8px 14px;
  font-weight: 600;
  font-size: 13px;
  transition: background 140ms ease;
}

button:hover { background: var(--color-accent-h); }

.ghost-button { background: var(--color-panel); color: var(--color-accent); border: 1px solid var(--color-accent); }
.ghost-button:hover { background: var(--color-accent-soft); }

.danger-button { background: var(--color-danger); }
.danger-button:hover { background: var(--color-danger-h); }

.empty-state {
  display: grid;
  min-height: 80px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}

@media (max-width: 980px) {
  .group-row, .group-actions { flex-direction: column; align-items: flex-start; }
  .group-actions { align-items: stretch; width: 100%; }
}
</style>
