<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

export interface ContextMenuItem {
  id: string;
  label: string;
  disabled?: boolean;
  danger?: boolean;
}

export interface ContextMenuReaction {
  emoji: string;
  label: string;
  value: string;
}

const props = defineProps<{
  x: number;
  y: number;
  items: ContextMenuItem[];
  reactions?: ContextMenuReaction[];
}>();
const emit = defineEmits<{
  (e: 'select', id: string): void;
  (e: 'react', value: string, cancel: boolean): void;
  (e: 'close'): void;
}>();

const menuRef = ref<HTMLElement | null>(null);
const position = ref<{ left: number; top: number }>({ left: props.x, top: props.y });

function updatePosition(): void {
  const el: HTMLElement | null = menuRef.value;
  if (!el) {
    position.value = { left: props.x, top: props.y };
    return;
  }
  const margin = 8 satisfies number;
  const rect: DOMRect = el.getBoundingClientRect();
  position.value = {
    left: Math.min(Math.max(margin, props.x), Math.max(margin, window.innerWidth - rect.width - margin)),
    top: Math.min(Math.max(margin, props.y), Math.max(margin, window.innerHeight - rect.height - margin)),
  };
}

function onPointerDown(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (target && menuRef.value?.contains(target)) return;
  emit('close');
}

function focusMenuItem(target: 'first' | 'last' | 'next' | 'prev'): void {
  const buttons: HTMLButtonElement[] = Array.from(
    menuRef.value?.querySelectorAll<HTMLButtonElement>('.context-menu-item:not(:disabled)') ?? [],
  );
  if (!buttons.length) return;
  const active = document.activeElement as HTMLButtonElement | null;
  const index: number = active ? buttons.indexOf(active) : -1;
  if (target === 'first') buttons[0].focus();
  else if (target === 'last') buttons[buttons.length - 1].focus();
  else if (target === 'next') buttons[(index + 1 + buttons.length) % buttons.length].focus();
  else buttons[(index - 1 + buttons.length) % buttons.length].focus();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    emit('close');
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    focusMenuItem('next');
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    focusMenuItem('prev');
  } else if (event.key === 'Home') {
    event.preventDefault();
    focusMenuItem('first');
  } else if (event.key === 'End') {
    event.preventDefault();
    focusMenuItem('last');
  }
}

function onSelect(item: ContextMenuItem): void {
  if (item.disabled) return;
  emit('select', item.id);
}

watch(
  () => [props.x, props.y, props.items.length, props.reactions?.length ?? 0],
  () => {
    void nextTick(updatePosition);
  },
);

onMounted(() => {
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('resize', updatePosition);
  void nextTick(updatePosition);
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onPointerDown);
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('resize', updatePosition);
});
</script>

<template>
  <Teleport to="body">
    <div
      ref="menuRef"
      class="context-menu"
      role="menu"
      :style="{ left: `${position.left}px`, top: `${position.top}px` }"
      @contextmenu.prevent
    >
      <div v-if="reactions?.length" class="context-menu-reactions" role="group">
        <button
          v-for="reaction in reactions"
          :key="reaction.value"
          type="button"
          class="context-menu-reaction-btn"
          :title="reaction.label"
          :aria-label="reaction.label"
          @click="emit('react', reaction.value, $event.shiftKey)"
        >
          {{ reaction.emoji }}
        </button>
      </div>
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        role="menuitem"
        class="context-menu-item"
        :class="{ danger: item.danger }"
        :disabled="item.disabled"
        @click="onSelect(item)"
      >
        {{ item.label }}
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.context-menu {
  position: fixed;
  z-index: 10020;
  min-width: 168px;
  max-width: min(260px, calc(100vw - 16px));
  padding: 5px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
}

.context-menu-item {
  width: 100%;
  min-height: 30px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-ink);
  cursor: pointer;
  display: flex;
  align-items: center;
  padding: 0 9px;
  text-align: left;
  font-size: 13px;
}

.context-menu-item:hover:not(:disabled),
.context-menu-item:focus-visible:not(:disabled) {
  outline: none;
  background: color-mix(in srgb, var(--color-ink) 8%, transparent);
}

.context-menu-item:disabled {
  cursor: default;
  color: var(--color-muted);
  opacity: 0.58;
}

.context-menu-item.danger {
  color: var(--color-danger);
}

.context-menu-item.danger:hover:not(:disabled),
.context-menu-item.danger:focus-visible:not(:disabled) {
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
}

.context-menu-reactions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 2px;
  padding: 2px 2px 6px;
  margin-bottom: 4px;
  border-bottom: 1px solid var(--color-line);
}

.context-menu-reaction-btn {
  flex: 1 1 0;
  min-width: 28px;
  height: 28px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  line-height: 1;
}

.context-menu-reaction-btn:hover,
.context-menu-reaction-btn:focus-visible {
  outline: none;
  background: color-mix(in srgb, var(--color-ink) 8%, transparent);
}
</style>
