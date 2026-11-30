<script setup lang="ts">
// Built on the native <dialog> element: showModal() gives us top-layer
// stacking, focus trapping, ESC handling and ::backdrop from the platform —
// the previous hand-rolled overlay had a window-level key listener and no
// focus trap at all. The dialog stays fully controlled: native close attempts
// (ESC) are cancelled and surfaced as a `close` emit for the parent to act on.
import { onMounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    width?: string;
    formId?: string;
  }>(),
  {
    width: 'min(520px, 100%)',
    formId: undefined,
  },
);
const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'submit'): void;
}>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const dialogRef = ref<HTMLDialogElement | null>(null);

function close(): void {
  emit('close');
}

function syncOpenState(open: boolean): void {
  const dialog: HTMLDialogElement | null = dialogRef.value;
  if (!dialog) return;
  if (open && !dialog.open) dialog.showModal();
  else if (!open && dialog.open) dialog.close();
}

watch(() => props.open, syncOpenState, { flush: 'post' });
onMounted(() => syncOpenState(props.open));
</script>

<template>
  <dialog
    ref="dialogRef"
    class="modal"
    :aria-label="title"
    :style="{ width }"
    @cancel.prevent="close"
    @click.self="close"
  >
    <header class="modal-head">
      <h2>{{ title }}</h2>
      <button class="icon-btn" type="button" :aria-label="t('common.close')" @click="close">&times;</button>
    </header>
    <form v-if="formId" :id="formId" class="modal-body" @submit.prevent="emit('submit')">
      <slot />
    </form>
    <section v-else class="modal-body">
      <slot />
    </section>
    <footer v-if="$slots.footer" class="modal-foot">
      <slot name="footer" />
    </footer>
  </dialog>
</template>

<style scoped>
.modal {
  /* padding 0 so a click that reaches the <dialog> itself can only be the
     backdrop — header/body/footer cover the entire content box. */
  padding: 0;
  margin: auto;
  max-height: min(84vh, 780px);
  overflow: hidden;
  background: var(--color-panel, #fff);
  border: 1px solid var(--color-line);
  border-radius: 18px;
  box-shadow: 0 20px 60px rgb(0 0 0 / 25%);
  color: inherit;
}

.modal[open] {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
}

.modal::backdrop {
  background: rgb(15 32 25 / 45%);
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
