<script setup lang="ts">
import type { MsgTypeOption } from '../utils/search-syntax';

withDefaults(
  defineProps<{
    options: readonly MsgTypeOption[];
    activeIndex: number;
    title?: string;
    hint?: string;
    emptyText?: string;
    showPrefix?: boolean;
    inline?: boolean;
  }>(),
  {
    title: '',
    hint: '',
    emptyText: '',
    showPrefix: true,
    inline: false,
  },
);

const emit = defineEmits<{
  select: [option: MsgTypeOption];
  hover: [index: number];
}>();
</script>

<template>
  <div
    class="msgtype-suggest-popover"
    :class="{ 'is-inline': inline }"
    role="listbox"
    :aria-label="title || $t('viewer.searchMediaLabel')"
  >
    <div class="msgtype-suggest-head">
      <span class="msgtype-suggest-title">{{ title || $t('viewer.searchSyntaxMsgTypeTitle') }}</span>
      <span class="msgtype-kbd-hints" aria-hidden="true">
        <kbd>↑↓</kbd> <kbd>Enter</kbd> <kbd>Esc</kbd>
      </span>
    </div>
    <div v-if="!options.length" class="msgtype-suggest-empty">
      {{ emptyText || $t('viewer.searchSyntaxMsgTypeEmpty') }}
    </div>
    <div v-else class="msgtype-suggest-list">
      <button
        v-for="(opt, idx) in options"
        :key="opt.value"
        type="button"
        role="option"
        :aria-selected="idx === activeIndex"
        class="msgtype-suggest-item"
        :class="{ active: idx === activeIndex }"
        @mouseenter="emit('hover', idx)"
        @mousedown.prevent
        @click="emit('select', opt)"
      >
        <span class="msgtype-suggest-label">{{ $t(opt.labelKey) }}</span>
        <code class="msgtype-suggest-code">{{ showPrefix ? `msgtype:${opt.value}` : opt.value }}</code>
      </button>
    </div>
    <div v-if="hint" class="msgtype-suggest-foot">
      {{ hint }}
    </div>
  </div>
</template>

<style scoped>
.msgtype-suggest-popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  min-width: 240px;
  max-width: 460px;
  z-index: 60;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  box-shadow: var(--shadow-float, 0 12px 30px rgba(0, 0, 0, 0.14));
  padding: 6px;
  display: grid;
  gap: 4px;
}

.msgtype-suggest-popover.is-inline {
  position: static;
  min-width: 0;
  max-width: none;
  z-index: auto;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  padding: 4px 6px 6px;
}

.msgtype-suggest-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px 5px;
  border-bottom: 1px solid var(--color-line);
}

.msgtype-suggest-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--color-muted);
}

.msgtype-kbd-hints {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  color: var(--color-muted);
}

.msgtype-kbd-hints kbd {
  padding: 1px 4px;
  border: 1px solid var(--color-line);
  border-radius: 4px;
  background: var(--color-wash);
  font-family: var(--font-family-mono);
  font-size: 9.5px;
}

.msgtype-suggest-list {
  display: grid;
  gap: 2px;
  max-height: 256px;
  overflow-y: auto;
}

.msgtype-suggest-item {
  width: 100%;
  border: 0;
  border-radius: 7px;
  padding: 6px 8px;
  background: transparent;
  color: var(--color-ink);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  text-align: left;
  cursor: pointer;
  font-size: 12.5px;
}

.msgtype-suggest-item:hover,
.msgtype-suggest-item.active {
  background: var(--color-accent-soft);
}

.msgtype-suggest-label {
  font-weight: 600;
}

.msgtype-suggest-code {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 11px;
}

.msgtype-suggest-item.active .msgtype-suggest-code {
  color: var(--color-accent);
}

.msgtype-suggest-empty {
  padding: 10px 8px;
  font-size: 12px;
  color: var(--color-muted);
  text-align: center;
}

.msgtype-suggest-foot {
  padding: 4px 6px 2px;
  border-top: 1px solid var(--color-line);
  font-size: 11px;
  color: var(--color-muted);
}
</style>
