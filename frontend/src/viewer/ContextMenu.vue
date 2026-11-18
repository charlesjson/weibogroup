<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

interface ContextMenuItem {
  id: string;
  label: string;
  disabled?: boolean;
}

const props = defineProps<{ x: number; y: number; items: ContextMenuItem[] }>();
const emit = defineEmits<{
  (e: 'select', id: string): void;
  (e: 'close'): void;
}>();

const menuRef = ref<HTMLElement | null>(null);
const position = ref({ left: props.x, top: props.y });

function updatePosition(): void {
  const el = menuRef.value;
  if (!el) {
    position.value = { left: props.x, top: props.y };
    return;
  }
  const margin = 8;
  const rect = el.getBoundingClientRect();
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

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close');
}

function onSelect(item: ContextMenuItem): void {
  if (item.disabled) return;
  emit('select', item.id);
}

watch(
  () => [props.x, props.y, props.items.length],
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
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        role="menuitem"
        class="context-menu-item"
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
</style>
