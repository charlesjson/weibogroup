<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { localizedError } from '../utils/api';
import { refreshWeiboEmojiManifest, weiboEmojiList } from '../utils/weibo-emoji';

const props = withDefaults(
  defineProps<{
    open: boolean;
    accountId: string | null | undefined;
    overlayClass?: string;
  }>(),
  { overlayClass: 'emoji-picker-overlay' },
);

const emit = defineEmits<{
  (e: 'select', code: string): void;
  (e: 'close'): void;
  (e: 'sync-status', message: string): void;
}>();

const { t } = useI18n({ useScope: 'global' });

const loaded = ref<boolean>(false);
const syncing = ref<boolean>(false);
const syncMessage = ref<string>('');
const emojiList = computed<ReturnType<typeof weiboEmojiList>>(() => (loaded.value ? weiboEmojiList() : []));

function isExternalImg(url: string): boolean {
  return /^https?:\/\//iu.test(url);
}

function onEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.open) {
    event.preventDefault();
    event.stopPropagation();
    emit('close');
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      loaded.value = true;
      window.addEventListener('keydown', onEscape, true);
    } else {
      window.removeEventListener('keydown', onEscape, true);
    }
  },
  { immediate: true },
);

watch(
  () => props.accountId,
  () => {
    syncMessage.value = '';
  },
);

onUnmounted(() => {
  window.removeEventListener('keydown', onEscape, true);
});

async function onSync(): Promise<void> {
  if (!props.accountId || syncing.value) return;
  syncing.value = true;
  syncMessage.value = '';
  try {
    const res = await refreshWeiboEmojiManifest(props.accountId);
    const msg: string = t('viewer.syncOfficialEmojisSuccess', { total: res.total, added: res.added });
    syncMessage.value = msg;
    emit('sync-status', msg);
  } catch (err: unknown) {
    const msg: string = t('viewer.syncOfficialEmojisFailed', { error: localizedError(err) });
    syncMessage.value = msg;
    emit('sync-status', msg);
  } finally {
    syncing.value = false;
  }
}
</script>

<template>
  <div v-if="open" :class="overlayClass" @click.self="emit('close')">
    <div class="emoji-picker-panel" role="dialog" :aria-label="$t('viewer.insertEmoji')">
      <div class="emoji-picker-header">
        <span class="emoji-picker-title">{{ $t('viewer.insertEmoji') }}</span>
        <span v-if="syncMessage" class="emoji-sync-status" role="status">{{ syncMessage }}</span>
        <button type="button" class="emoji-sync-btn" :disabled="!accountId || syncing" @click="onSync">
          {{ syncing ? $t('viewer.syncingOfficialEmojis') : $t('viewer.syncOfficialEmojis') }}
        </button>
      </div>
      <div class="emoji-picker">
        <button
          v-for="item in emojiList"
          :key="item.code"
          type="button"
          class="emoji-item"
          :title="`[${item.code}]`"
          @click="emit('select', item.code)"
        >
          <img
            v-if="item.img"
            class="emoji-item-img"
            :src="item.img"
            :alt="`[${item.code}]`"
            :referrerpolicy="isExternalImg(item.img) ? 'no-referrer' : undefined"
            loading="lazy"
          />
          <template v-else>{{ item.emoji }}</template>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.emoji-picker-overlay,
.dm-emoji-picker-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding-bottom: 80px;
  background: rgb(0 0 0 / 20%);
}

.emoji-picker-panel {
  display: flex;
  flex-direction: column;
  width: min(440px, 92vw);
  max-height: 320px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  box-shadow: 0 -4px 24px rgb(0 0 0 / 12%);
  overflow: hidden;
}

.emoji-picker-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-wash);
}

.emoji-picker-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-ink);
  flex-shrink: 0;
}

.emoji-sync-status {
  font-size: 11px;
  color: var(--color-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 auto;
}

.emoji-sync-btn {
  flex-shrink: 0;
  padding: 3px 9px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
  cursor: pointer;
}

.emoji-sync-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.emoji-sync-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.emoji-picker {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(36px, 1fr));
  gap: 2px;
  max-height: 268px;
  overflow-y: auto;
  padding: 10px;
}

.emoji-item {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font-size: 18px;
  cursor: pointer;
  transition: background 100ms ease;
}

.emoji-item-img {
  width: 28px;
  height: 28px;
  object-fit: contain;
}

.emoji-item:hover {
  background: var(--color-accent-soft);
}
</style>
