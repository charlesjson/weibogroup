<script setup lang="ts">
import { ref, watch } from 'vue';
import { useComposer } from '../composables/useComposer';
import { useI18n } from 'vue-i18n';

const props = defineProps<{
  accountId: string | null;
  groupId: string | null;
  groupName: string;
}>();

const emit = defineEmits<{ (e: 'sent'): void }>();

const { value, sending, status, send } = useComposer();
const { t, locale } = useI18n({ useScope: 'global' });
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const enabled = () => Boolean(props.accountId && props.groupId);

watch([() => props.accountId, () => props.groupId, () => props.groupName, locale], () => {
  status.value = enabled() ? t('viewer.sendTo', { group: props.groupName }) : t('viewer.textOnly');
}, { immediate: true });

async function submit(): Promise<void> {
  if (!enabled() || !value.value.trim()) return;
  await send(props.accountId!, props.groupId!, props.groupName);
  emit('sent');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void submit();
  }
}
</script>

<template>
  <form class="composer" @submit.prevent="submit">
    <textarea
      ref="textareaRef"
      v-model="value"
      :disabled="!enabled() || sending"
      :placeholder="enabled() ? $t('viewer.sendTo', { group: groupName }) : $t('viewer.selectGroupToSend')"
      @keydown="onKeydown"
    />
    <div class="composer-actions">
      <span class="composer-status">{{ status }}</span>
      <button type="submit" :disabled="!enabled() || sending || !value.trim()">{{ $t('viewer.send') }}</button>
    </div>
  </form>
</template>

<style scoped>
.composer {
  display: grid;
  gap: 8px;
  padding: 12px 20px 14px;
  border-top: 1px solid var(--color-line);
  background: var(--color-wash);
}

textarea {
  width: 100%;
  min-height: 70px;
  resize: vertical;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  padding: 8px 12px;
  outline: none;
  background: var(--color-surface);
  color: var(--color-ink);
  line-height: 1.6;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

textarea:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

textarea:disabled {
  background: var(--color-wash);
  cursor: not-allowed;
}

.composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.composer-status {
  color: var(--color-muted);
  font-size: 11.5px;
}

/* Ink send button — the accent stays reserved for attention, not actions. */
button {
  border: none;
  border-radius: 7px;
  background: var(--color-ink);
  color: var(--color-panel);
  padding: 7px 22px;
  font-weight: 500;
  font-size: 13px;
  transition: opacity 140ms ease;
}

button:hover:not(:disabled) { opacity: 0.85; }
button:disabled { opacity: 0.35; cursor: not-allowed; }
</style>
