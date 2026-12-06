<script setup lang="ts">
import { computed } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group } from '../types';
import { fallbackAvatar, formatNumber } from '../utils/format';
import { proxiedAvatarUrl } from '../utils/assets';

const props = defineProps<{ account: Account; groups?: Group[]; selected: boolean }>();
const emit = defineEmits<{ (e: 'select'): void; (e: 'rescan'): void }>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const displayName = computed<string>(
  () => props.account.screenName ?? props.account.label ?? props.account.accountId,
);

const avatar = computed<string>(
  () =>
    proxiedAvatarUrl(props.account.accountId, props.account.avatarUrl) || fallbackAvatar(displayName.value),
);

const trackedCount = computed<number>(() => props.groups?.filter((g) => Number(g.tracked)).length ?? 0);
const activeCount = computed<number>(
  () => props.groups?.filter((g) => Number(g.tracked) && g.active).length ?? 0,
);

const status = computed<{ cls: string; dot: string; text: string }>(() => {
  if (props.account.archivedAt != null)
    return { cls: 'archived', dot: '◇', text: t('admin.ui.accountArchivedShort') };
  if (Number(props.account.enabled ?? 1) === 0)
    return { cls: 'off', dot: '○', text: t('admin.ui.telegram.disabled') };
  if (props.account.sessionStatus === 'needs-login')
    return { cls: 'off', dot: '○', text: t('admin.ui.onboarding.needsLogin') };
  if (!props.groups) return { cls: 'idle', dot: '◌', text: t('common.unknown') };
  if (activeCount.value > 0)
    return { cls: 'live', dot: '●', text: t('admin.ui.activeCollecting', { count: activeCount.value }) };
  if (trackedCount.value > 0)
    return { cls: 'idle', dot: '◌', text: t('admin.ui.pendingCollecting', { count: trackedCount.value }) };
  return { cls: 'off', dot: '○', text: t('admin.ui.notCollecting') };
});
</script>

<template>
  <div class="account-card-actions" :class="{ selected }">
    <button type="button" class="account-card" @click="emit('select')">
      <img class="card-avatar" :src="avatar" :alt="displayName" />
      <div class="card-body">
        <div class="card-name">{{ displayName }}</div>
        <div class="card-id">{{ account.accountId }}</div>
        <div class="card-stats">
          <span>{{ $t('admin.ui.groupStat', { groups: account.groupCount ?? groups?.length ?? '—' }) }}</span>
          <span class="dot-sep">·</span>
          <span>{{ $t('admin.ui.messageStat', { messages: formatNumber(account.messageCount ?? 0) }) }}</span>
        </div>
      </div>
    </button>
    <div class="card-footer">
      <span class="card-status" :class="status.cls">
        <span class="status-dot">{{ status.dot }}</span>
        {{ status.text }}
      </span>
      <button
        type="button"
        class="rescan"
        :class="{ urgent: account.sessionStatus === 'needs-login' }"
        :aria-label="$t('admin.ui.onboarding.rescanTarget', { account: displayName })"
        @click="emit('rescan')"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <path d="M14 14h3v3h-3zM20 14v7M14 20h3M20 14h1" />
        </svg>
        <span>{{ $t('admin.ui.onboarding.rescan') }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.account-card-actions {
  display: grid;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  overflow: hidden;
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}

.account-card-actions:hover {
  border-color: color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
}

.account-card-actions.selected {
  border-color: var(--color-accent);
  box-shadow:
    inset 3px 0 0 var(--color-accent),
    0 2px 10px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

.account-card {
  display: grid;
  grid-template-columns: auto 1fr;
  grid-template-areas: 'avatar body';
  gap: 4px 12px;
  align-items: center;
  width: 100%;
  text-align: left;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 14px 16px 12px;
  cursor: pointer;
  transition: background 140ms ease;
}

.account-card:hover {
  background: var(--color-wash);
}

.card-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  border-top: 1px solid var(--color-line);
  background: color-mix(in srgb, var(--color-wash) 65%, var(--color-surface));
}

.rescan {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding: 4px 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition:
    background 140ms ease,
    border-color 140ms ease,
    color 140ms ease,
    box-shadow 140ms ease;
}

.rescan:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.rescan.urgent {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-accent-ink);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--color-accent) 30%, transparent);
}

.rescan.urgent:hover {
  background: var(--color-accent-h, var(--color-accent));
  border-color: var(--color-accent-h, var(--color-accent));
  color: var(--color-accent-ink);
}

.card-avatar {
  grid-area: avatar;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  object-fit: cover;
  background: var(--color-wash);
}

.card-body {
  grid-area: body;
  min-width: 0;
  display: grid;
  gap: 2px;
}

.card-name {
  font-weight: 600;
  font-size: 14px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-id {
  font-size: 11px;
  color: var(--color-muted);
  font-family: monospace;
}

.card-stats {
  font-size: 12px;
  color: var(--color-muted);
  display: flex;
  gap: 5px;
}
.dot-sep {
  opacity: 0.6;
}

.card-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  min-width: 0;
}

.status-dot {
  font-size: 9px;
  line-height: 1;
}

.card-status.live {
  color: var(--color-ok);
}
.card-status.idle {
  color: var(--color-muted);
}
.card-status.off {
  color: var(--color-muted);
  opacity: 0.7;
}
.card-status.archived {
  color: var(--color-warn);
}
</style>
