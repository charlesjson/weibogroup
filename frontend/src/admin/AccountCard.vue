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
  <section class="admin-card">
    <div class="admin-card-head">
      <div>
        <div class="account-name">{{ account.screenName ?? account.label ?? account.accountId }}</div>
        <div class="account-meta">{{ account.accountId }} · {{ account.groupCount ?? 0 }} 个群组 · {{ account.messageCount ?? 0 }} 条消息</div>
        <div class="account-meta">Profile: {{ account.profileDir ?? '-' }}</div>
      </div>
      <button type="button" class="danger-button" @click="emit('delete-messages', account.accountId, null)">
        删除账号消息
      </button>
    </div>

    <div class="admin-groups">
      <div v-if="!groups.length" class="empty-state compact-empty">该账号还没有同步到群组</div>
      <div v-for="group in groups" :key="group.groupId" class="admin-group-wrap">
        <div class="admin-group-row">
          <div class="group-info">
            <strong>{{ group.name }}</strong>
            <div class="muted">{{ group.messageCount ?? 0 }} 条 · 最新 {{ formatTime(group.lastMessageTime) }}</div>
          </div>
          <div class="admin-actions">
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
  </section>
</template>

<style scoped>
.admin-card {
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: rgb(255 255 255 / 92%);
  box-shadow: var(--shadow-card);
  padding: 18px 22px;
  display: grid;
  gap: 12px;
}

.admin-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.account-name { font-weight: 600; font-size: 13px; }
.account-meta { color: var(--color-muted); font-size: 12px; }

.admin-groups { display: grid; gap: 8px; }

.admin-group-wrap { display: grid; gap: 0; }

.admin-group-row {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 10px 14px;
  background: var(--color-wash);
}

.group-info { display: grid; gap: 2px; min-width: 0; }
.muted { color: var(--color-muted); font-size: 12px; }

.admin-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-shrink: 0;
}

button {
  border: none;
  border-radius: 7px;
  background: var(--color-accent);
  color: white;
  padding: 8px 14px;
  font-weight: 600;
  font-size: 13px;
  transition: background 140ms ease;
}

button:hover { background: var(--color-accent-h); }

.ghost-button {
  background: white;
  color: var(--color-accent);
  border: 1px solid var(--color-accent);
}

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
  .admin-card-head, .admin-group-row, .admin-actions {
    flex-direction: column;
    align-items: flex-start;
  }
  .admin-actions { align-items: stretch; }
}
</style>
