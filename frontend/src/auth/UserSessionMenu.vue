<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { useAuthSession } from './useAuthSession';

const props = withDefaults(
  defineProps<{
    compact?: boolean;
    inverted?: boolean;
    inAdmin?: boolean;
  }>(),
  {
    compact: false,
    inverted: false,
    inAdmin: false,
  },
);

const emit = defineEmits<{
  (e: 'open-security'): void;
}>();

const session: ReturnType<typeof useAuthSession> = useAuthSession();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const triggerRef = ref<HTMLButtonElement | null>(null);
const menuRef = ref<HTMLDivElement | null>(null);
const open = ref<boolean>(false);
const menuStyle = ref<Record<string, string>>({});

const user = computed(() => session.user.value);
const initial = computed<string>(() => {
  const name = user.value?.username?.trim() || '?';
  return name.charAt(0).toUpperCase();
});
const roleLabel = computed<string>(() => (user.value?.role === 'admin' ? t('auth.admin') : t('auth.user')));

function updatePosition(): void {
  const trigger = triggerRef.value;
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const menuWidth = 212;
  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - menuWidth - 8));
  if (rect.top >= 150) {
    menuStyle.value = {
      left: `${left}px`,
      bottom: `${Math.max(8, window.innerHeight - rect.top + 8)}px`,
      width: `${menuWidth}px`,
    };
  } else {
    menuStyle.value = {
      left: `${left}px`,
      top: `${Math.min(window.innerHeight - 140, rect.bottom + 8)}px`,
      width: `${menuWidth}px`,
    };
  }
}

async function toggleMenu(): Promise<void> {
  if (open.value) {
    open.value = false;
    return;
  }
  updatePosition();
  open.value = true;
  await nextTick();
  updatePosition();
}

function closeMenu(returnFocus = false): void {
  if (!open.value) return;
  open.value = false;
  if (returnFocus) triggerRef.value?.focus();
}

function onOpenSecurity(): void {
  closeMenu();
  emit('open-security');
}

async function onLogout(): Promise<void> {
  closeMenu();
  await session.logout();
}

function onPointerDown(event: PointerEvent): void {
  if (!open.value) return;
  const target = event.target as Node | null;
  if (!target) return;
  if (triggerRef.value?.contains(target) || menuRef.value?.contains(target)) return;
  closeMenu();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value) {
    event.preventDefault();
    closeMenu(true);
  }
}

function onViewportChange(event: Event): void {
  if (!open.value) return;
  const target = event.target as Node | null;
  if (target && menuRef.value?.contains(target)) return;
  closeMenu();
}

function attachListeners(): void {
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
}

function detachListeners(): void {
  window.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('resize', onViewportChange);
  window.removeEventListener('scroll', onViewportChange, true);
}

watch(open, (isOpen) => {
  if (isOpen) attachListeners();
  else detachListeners();
});

onBeforeUnmount(detachListeners);
</script>

<template>
  <div v-if="user" class="user-session-menu" :class="{ compact, inverted }">
    <button
      ref="triggerRef"
      type="button"
      class="user-session-trigger"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-label="`${user.username} (${roleLabel}) - ${t('auth.userMenu')}`"
      :title="`${user.username} (${roleLabel})`"
      @click="toggleMenu"
    >
      <span class="user-avatar" aria-hidden="true">{{ initial }}</span>
      <span v-if="!compact" class="user-meta">
        <span class="user-name">{{ user.username }}</span>
        <span class="user-role">{{ roleLabel }}</span>
      </span>
      <svg
        v-if="!compact"
        class="chevron"
        :class="{ open }"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m18 15-6-6-6 6" />
      </svg>
    </button>

    <Teleport to="body">
      <div
        v-if="open"
        ref="menuRef"
        class="user-session-popover"
        role="menu"
        :style="menuStyle"
        :aria-label="t('auth.userMenu')"
      >
        <div class="popover-header">
          <span class="popover-avatar" aria-hidden="true">{{ initial }}</span>
          <div class="popover-identity">
            <div class="popover-username">{{ user.username }}</div>
            <span class="popover-role-pill">{{ roleLabel }}</span>
          </div>
        </div>
        <div class="popover-divider" role="separator"></div>
        <button v-if="inAdmin" type="button" class="popover-item" role="menuitem" @click="onOpenSecurity">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          </svg>
          <span>{{ t('auth.accountSecurity') }}</span>
        </button>
        <a v-else href="/admin/security" class="popover-item" role="menuitem" @click="closeMenu()">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          </svg>
          <span>{{ t('auth.accountSecurity') }}</span>
        </a>
        <button type="button" class="popover-item danger" role="menuitem" @click="onLogout">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
            <polyline points="16 17 21 12 16 7" />
            <line x1="21" y1="12" x2="9" y2="12" />
          </svg>
          <span>{{ t('auth.logout') }}</span>
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.user-session-menu {
  width: 100%;
}

.user-session-menu.compact {
  display: flex;
  justify-content: center;
}

.user-session-trigger {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
  transition:
    background 140ms ease,
    border-color 140ms ease;
}

.user-session-menu.inverted .user-session-trigger {
  color: var(--rail-text);
}

.user-session-trigger:hover,
.user-session-trigger[aria-expanded='true'] {
  background: var(--color-wash);
  border-color: var(--color-line);
}

.user-session-menu.inverted .user-session-trigger:hover,
.user-session-menu.inverted .user-session-trigger[aria-expanded='true'] {
  background: var(--rail-hover);
  border-color: var(--rail-border);
}

.user-session-menu.compact .user-session-trigger {
  width: 34px;
  height: 34px;
  padding: 0;
  justify-content: center;
  border-radius: 999px;
}

.user-avatar {
  width: 28px;
  height: 28px;
  border-radius: 999px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.user-meta {
  min-width: 0;
  flex: 1 1 auto;
  display: grid;
  gap: 1px;
}

.user-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.25;
}

.user-role {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  line-height: 1.2;
  color: var(--color-muted);
}

.user-session-menu.inverted .user-role {
  color: var(--rail-muted);
}

.chevron {
  flex-shrink: 0;
  color: var(--color-muted);
  transition: transform 150ms ease;
}

.user-session-menu.inverted .chevron {
  color: var(--rail-muted);
}

.chevron.open {
  transform: rotate(180deg);
}
</style>

<style>
.user-session-popover {
  position: fixed;
  z-index: 1200;
  display: grid;
  gap: 4px;
  padding: 6px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  color: var(--color-ink);
  box-shadow: 0 14px 36px rgb(0 0 0 / 18%);
}

.user-session-popover .popover-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
}

.user-session-popover .popover-avatar {
  width: 32px;
  height: 32px;
  border-radius: 999px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 13px;
  font-weight: 700;
}

.user-session-popover .popover-identity {
  min-width: 0;
  display: grid;
  gap: 3px;
}

.user-session-popover .popover-username {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}

.user-session-popover .popover-role-pill {
  justify-self: start;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
}

.user-session-popover .popover-divider {
  height: 1px;
  margin: 2px 4px;
  background: var(--color-line);
}

.user-session-popover .popover-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--color-ink);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  text-decoration: none;
  text-align: left;
  cursor: pointer;
  transition:
    background 120ms ease,
    color 120ms ease;
}

.user-session-popover .popover-item:hover {
  background: var(--color-wash);
}

.user-session-popover .popover-item.danger {
  color: var(--color-danger);
}

.user-session-popover .popover-item.danger:hover {
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
}
</style>
