<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useTheme } from '../composables/useTheme';

const props = withDefaults(
  defineProps<{
    compact?: boolean;
    inverted?: boolean;
  }>(),
  { compact: false, inverted: false },
);

const { t } = useI18n({ useScope: 'global' });
const { theme, cycleTheme } = useTheme();

const label = computed<string>(() => {
  if (theme.value === 'light') return t('common.themeLight');
  if (theme.value === 'dark') return t('common.themeDark');
  return t('common.themeSystem');
});
</script>

<template>
  <button
    type="button"
    class="theme-switcher"
    :class="{ compact: props.compact, inverted: props.inverted }"
    :title="`${$t('common.themeToggle')}: ${label}`"
    :aria-label="`${$t('common.themeToggle')}: ${label}`"
    @click="cycleTheme"
  >
    <svg
      v-if="theme === 'light'"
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
      <circle cx="12" cy="12" r="4" />
      <path
        d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
      />
    </svg>
    <svg
      v-else-if="theme === 'dark'"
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
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
    <svg
      v-else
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
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </svg>
    <span v-if="!props.compact" class="theme-switcher-label">{{ label }}</span>
  </button>
</template>

<style scoped>
.theme-switcher {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 9px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    background-color 140ms ease,
    border-color 140ms ease,
    color 140ms ease;
}

.theme-switcher:hover {
  background: var(--color-wash);
  color: var(--color-ink);
  border-color: color-mix(in srgb, var(--color-muted) 40%, transparent);
}

.theme-switcher.compact {
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: 8px;
}

.theme-switcher.inverted {
  background: transparent;
  border-color: transparent;
  color: var(--rail-muted);
}

.theme-switcher.inverted:hover {
  background: var(--rail-hover);
  color: var(--rail-text);
  border-color: transparent;
}
</style>
