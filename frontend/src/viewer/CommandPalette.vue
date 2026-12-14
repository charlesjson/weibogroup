<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { DirectMessageContact, Group } from '../types';

export interface PaletteItem {
  id: string;
  kind: 'group' | 'dm' | 'action' | 'search';
  label: string;
  subtitle?: string;
  badge?: string;
  run: () => void;
}

const props = defineProps<{
  open: boolean;
  groups: Group[];
  dmContacts: DirectMessageContact[];
  canExportGroup?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'select-group', groupId: string): void;
  (e: 'select-dm', contact: DirectMessageContact): void;
  (e: 'open-new-dm', presetUid?: string): void;
  (e: 'toggle-theme'): void;
  (e: 'toggle-ai'): void;
  (e: 'search-messages', query: string): void;
  (e: 'export-group'): void;
}>();

const { t } = useI18n({ useScope: 'global' });
const query = ref<string>('');
const activeIndex = ref<number>(0);
const inputRef = ref<HTMLInputElement | null>(null);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      query.value = '';
      activeIndex.value = 0;
      void nextTick(() => inputRef.value?.focus());
    }
  },
  { immediate: true },
);

const items = computed<PaletteItem[]>(() => {
  const q: string = query.value.trim().toLowerCase();
  const list: PaletteItem[] = [];

  for (const g of props.groups) {
    if (q && !g.name.toLowerCase().includes(q) && !g.groupId.toLowerCase().includes(q)) continue;
    list.push({
      id: `group:${g.groupId}`,
      kind: 'group',
      label: g.name,
      subtitle: `#${g.groupId}`,
      badge: g.unreadCount ? String(g.unreadCount) : undefined,
      run: () => emit('select-group', g.groupId),
    });
  }

  for (const dm of props.dmContacts) {
    if (
      q &&
      !dm.screenName.toLowerCase().includes(q) &&
      !dm.uid.toLowerCase().includes(q) &&
      !dm.lastMessage.toLowerCase().includes(q)
    ) {
      continue;
    }
    list.push({
      id: `dm:${dm.uid}`,
      kind: 'dm',
      label: dm.screenName,
      subtitle: dm.lastMessage || `UID ${dm.uid}`,
      badge: dm.unreadCount ? String(dm.unreadCount) : undefined,
      run: () => emit('select-dm', dm),
    });
  }

  if (/^\d{4,}$/u.test(query.value.trim())) {
    const uid = query.value.trim();
    list.push({
      id: `action:dm-uid:${uid}`,
      kind: 'action',
      label: t('viewer.commandOpenDmUid', { uid }),
      run: () => emit('open-new-dm', uid),
    });
  }

  const trimmedRaw = query.value.trim();
  if (trimmedRaw) {
    list.push({
      id: `search:${trimmedRaw}`,
      kind: 'search',
      label: t('viewer.commandSearchMessages', { query: trimmedRaw }),
      subtitle: t('viewer.commandSearchMessagesSub'),
      run: () => emit('search-messages', trimmedRaw),
    });
  }

  const actions: PaletteItem[] = [
    ...(props.canExportGroup
      ? [
          {
            id: 'action:export-group',
            kind: 'action' as const,
            label: t('viewer.commandExportGroup'),
            subtitle: t('viewer.commandExportGroupSub'),
            run: () => emit('export-group'),
          },
        ]
      : []),
    {
      id: 'action:new-dm',
      kind: 'action',
      label: t('viewer.newDirectMessage'),
      run: () => emit('open-new-dm'),
    },
    {
      id: 'action:toggle-ai',
      kind: 'action',
      label: t('viewer.commandToggleAi'),
      run: () => emit('toggle-ai'),
    },
    {
      id: 'action:toggle-theme',
      kind: 'action',
      label: t('common.themeToggle'),
      run: () => emit('toggle-theme'),
    },
  ];
  for (const action of actions) {
    if (!q || action.label.toLowerCase().includes(q)) list.push(action);
  }
  return list.slice(0, 30);
});

watch(items, (nextItems) => {
  if (activeIndex.value >= nextItems.length) activeIndex.value = Math.max(0, nextItems.length - 1);
});

function execute(item: PaletteItem | undefined): void {
  if (!item) return;
  emit('close');
  item.run();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
    return;
  }
  if (!items.value.length) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % items.value.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + items.value.length) % items.value.length;
  } else if (event.key === 'Enter') {
    event.preventDefault();
    execute(items.value[activeIndex.value]);
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="cmdk-backdrop" role="presentation" @click.self="emit('close')">
      <div
        class="cmdk-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="$t('viewer.commandPaletteTitle')"
        @keydown="onKeydown"
      >
        <div class="cmdk-input-row">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            ref="inputRef"
            v-model="query"
            type="search"
            class="cmdk-input"
            :placeholder="$t('viewer.commandPalettePlaceholder')"
            :aria-label="$t('viewer.commandPalettePlaceholder')"
          />
          <kbd class="cmdk-kbd">Esc</kbd>
        </div>
        <ul v-if="items.length" class="cmdk-list" role="listbox">
          <li v-for="(item, idx) in items" :key="item.id">
            <button
              type="button"
              class="cmdk-item"
              :class="{ active: idx === activeIndex }"
              @mouseenter="activeIndex = idx"
              @click="execute(item)"
            >
              <span class="cmdk-kind">{{
                item.kind === 'group' ? '#' : item.kind === 'dm' ? '@' : item.kind === 'search' ? '⌕' : '⌘'
              }}</span>
              <span class="cmdk-copy">
                <span class="cmdk-label">{{ item.label }}</span>
                <span v-if="item.subtitle" class="cmdk-sub">{{ item.subtitle }}</span>
              </span>
              <span v-if="item.badge" class="cmdk-badge">{{ item.badge }}</span>
            </button>
          </li>
        </ul>
        <div v-else class="cmdk-empty">{{ $t('viewer.noMatchingGroups') }}</div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.cmdk-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10040;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: min(14vh, 96px) 16px 16px;
  background: rgb(0 0 0 / 42%);
  backdrop-filter: blur(4px);
}

.cmdk-dialog {
  width: min(100%, 540px);
  overflow: hidden;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  color: var(--color-ink);
  box-shadow: var(--shadow-float);
}

.cmdk-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--color-line);
  color: var(--color-muted);
}

.cmdk-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  font-size: 14px;
  outline: none;
}

.cmdk-kbd {
  padding: 2px 6px;
  border: 1px solid var(--color-line);
  border-radius: 5px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
}

.cmdk-list {
  list-style: none;
  margin: 0;
  padding: 6px;
  max-height: min(55vh, 380px);
  overflow-y: auto;
}

.cmdk-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
}

.cmdk-item.active {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.cmdk-kind {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: var(--font-family-mono);
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
}

.cmdk-item.active .cmdk-kind {
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.cmdk-copy {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.cmdk-label {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}

.cmdk-sub {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--color-muted);
}

.cmdk-badge {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 11px;
  font-weight: 600;
}

.cmdk-empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
}
</style>
