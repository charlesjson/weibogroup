<script setup lang="ts">
import { computed } from 'vue';
import type { Account, Group } from '../types';
import { fallbackAvatar } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';

const props = defineProps<{ account: Account; groups: Group[]; selected: boolean }>();
const emit = defineEmits<{ (e: 'select'): void }>();

const displayName = computed(
  () => props.account.screenName ?? props.account.label ?? props.account.accountId,
);

const avatar = computed(
  () => proxiedAvatarUrl(props.account.accountId, props.account.avatarUrl) || fallbackAvatar(displayName.value),
);

const trackedCount = computed(() => props.groups.filter((g) => Number(g.tracked)).length);
const activeCount = computed(() => props.groups.filter((g) => Number(g.tracked) && g.active).length);

const status = computed(() => {
  if (activeCount.value > 0) return { cls: 'live', dot: '●', text: `采集中 · ${activeCount.value}` };
  if (trackedCount.value > 0) return { cls: 'idle', dot: '◌', text: `待采集 · ${trackedCount.value}` };
  return { cls: 'off', dot: '○', text: '未采集' };
});
</script>

<template>
  <button
    type="button"
    class="account-card"
    :class="{ selected }"
    @click="emit('select')"
  >
    <img class="card-avatar" :src="avatar" :alt="displayName" />
    <div class="card-body">
      <div class="card-name">{{ displayName }}</div>
      <div class="card-id">{{ account.accountId }}</div>
      <div class="card-stats">
        <span>{{ account.groupCount ?? groups.length }} 群组</span>
        <span class="dot-sep">·</span>
        <span>{{ (account.messageCount ?? 0).toLocaleString() }} 条</span>
      </div>
    </div>
    <span class="card-status" :class="status.cls">
      <span class="status-dot">{{ status.dot }}</span>{{ status.text }}
    </span>
  </button>
</template>

<style scoped>
.account-card {
  display: grid;
  grid-template-columns: auto 1fr;
  grid-template-areas:
    "avatar body"
    "status status";
  gap: 4px 12px;
  align-items: center;
  width: 100%;
  text-align: left;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  padding: 14px 16px;
  transition: border-color 140ms ease, box-shadow 140ms ease, transform 140ms ease;
}

.account-card:hover {
  border-color: var(--color-accent);
  box-shadow: var(--shadow-card);
  transform: translateY(-1px);
}

.account-card.selected {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  box-shadow: 0 0 0 1px var(--color-accent);
}

.card-avatar {
  grid-area: avatar;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  object-fit: cover;
  background: var(--color-wash);
}

.card-body { grid-area: body; min-width: 0; display: grid; gap: 2px; }

.card-name {
  font-weight: 600;
  font-size: 14px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-id { font-size: 11px; color: var(--color-muted); font-family: monospace; }

.card-stats { font-size: 12px; color: var(--color-muted); display: flex; gap: 5px; }
.dot-sep { opacity: 0.6; }

.card-status {
  grid-area: status;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  margin-top: 4px;
}

.status-dot { font-size: 9px; line-height: 1; }

.card-status.live { color: var(--color-accent); }
.card-status.idle { color: var(--color-muted); }
.card-status.off { color: var(--color-muted); opacity: 0.7; }
</style>
