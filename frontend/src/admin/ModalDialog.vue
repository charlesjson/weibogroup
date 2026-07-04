<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';

const props = withDefaults(defineProps<{
  open: boolean;
  title: string;
  width?: string;
}>(), {
  width: 'min(520px, 100%)',
});
const emit = defineEmits<{ (event: 'close'): void }>();
const { t } = useI18n({ useScope: 'global' });

function close(): void {
  emit('close');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.open) close();
}

watch(() => props.open, (open) => {
  if (typeof window === 'undefined') return;
  if (open) window.addEventListener('keydown', onKeydown);
  else window.removeEventListener('keydown', onKeydown);
}, { immediate: true });

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div v-if="open" class="modal-overlay" @click.self="close">
    <div class="modal" role="dialog" aria-modal="true" :aria-label="title" :style="{ width }">
      <header class="modal-head">
        <h2>{{ title }}</h2>
        <button class="icon-btn" type="button" :aria-label="t('common.close')" @click="close">&times;</button>
      </header>
      <section class="modal-body">
        <slot />
      </section>
      <footer v-if="$slots.footer" class="modal-foot">
        <slot name="footer" />
      </footer>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgb(15 32 25 / 45%);
}

.modal {
  max-height: min(84vh, 780px);
  overflow: hidden;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  background: var(--color-panel, #fff);
  border: 1px solid var(--color-line);
  border-radius: 18px;
  box-shadow: 0 20px 60px rgb(0 0 0 / 25%);
}

.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--color-line);
}

.modal-head h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}

.icon-btn {
  border: none;
  background: transparent;
  color: var(--color-muted);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 4px;
}

.modal-body {
  display: grid;
  gap: 16px;
  min-height: 0;
  overflow: auto;
  padding: 20px;
}

.modal-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
  padding: 14px 20px 18px;
  border-top: 1px solid var(--color-line);
}
</style>
