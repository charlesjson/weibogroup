<script setup lang="ts">
import { useI18n, type Composer } from 'vue-i18n';
import { setLocale, type AppLocale } from '../i18n';

const { locale, t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

function changeLocale(event: Event): void {
  setLocale((event.target as HTMLSelectElement).value as AppLocale);
}
</script>

<template>
  <label class="locale-switcher">
    <span class="sr-only">{{ t('common.language') }}</span>
    <select :value="locale" :aria-label="t('common.language')" @change="changeLocale">
      <option value="zh-CN">{{ t('common.chinese') }}</option>
      <option value="en">{{ t('common.english') }}</option>
    </select>
  </label>
</template>

<style scoped>
.locale-switcher select {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 6px 8px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
