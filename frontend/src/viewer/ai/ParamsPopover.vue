<script setup lang="ts">
import { computed, ref, watch } from 'vue';

const props = withDefaults(
  defineProps<{
    temperature: number | null;
    maxTokens: number | null;
    temperatureLocked?: boolean;
    disabled?: boolean;
    open: boolean;
  }>(),
  {
    temperatureLocked: false,
    disabled: false,
  },
);

const emit = defineEmits<{
  'update:open': [value: boolean];
  'update:temperature': [value: number | null];
  'update:maxTokens': [value: number | null];
  reset: [];
}>();

const TEMP_PRESETS = [
  { key: 'tempPrecise', value: 0.2 },
  { key: 'tempBalanced', value: 0.7 },
  { key: 'tempCreative', value: 1.2 },
] as const;

const TOKEN_PRESETS = [
  { label: null, value: null },
  { label: '2K', value: 2048 },
  { label: '4K', value: 4096 },
  { label: '8K', value: 8192 },
  { label: '16K', value: 16384 },
] as const;

const customMaxTokens = ref<string>(props.maxTokens !== null ? String(props.maxTokens) : '');

watch(
  () => props.maxTokens,
  (next) => {
    customMaxTokens.value = next !== null ? String(next) : '';
  },
);

const hasCustomParams = computed<boolean>(
  () => (!props.temperatureLocked && props.temperature !== null) || props.maxTokens !== null,
);

const sliderValue = computed<number>(() => props.temperature ?? 0.7);

function toggleOpen(): void {
  if (props.disabled) return;
  emit('update:open', !props.open);
}

function onSliderInput(event: Event): void {
  if (props.temperatureLocked) return;
  const raw = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(raw)) {
    emit('update:temperature', Math.min(2, Math.max(0, Math.round(raw * 10) / 10)));
  }
}

function selectTempPreset(value: number): void {
  if (props.temperatureLocked) return;
  emit('update:temperature', props.temperature === value ? null : value);
}

function selectTokenPreset(value: number | null): void {
  emit('update:maxTokens', value);
}

function onCustomTokensBlur(): void {
  const trimmed = customMaxTokens.value.trim();
  if (!trimmed) {
    emit('update:maxTokens', null);
    return;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    customMaxTokens.value = props.maxTokens !== null ? String(props.maxTokens) : '';
    return;
  }
  const clamped = Math.min(384000, Math.max(128, Math.round(parsed)));
  customMaxTokens.value = String(clamped);
  emit('update:maxTokens', clamped);
}
</script>

<template>
  <div class="ai-params-wrapper">
    <button
      type="button"
      class="ai-params-trigger"
      :class="{ 'is-open': open, 'has-custom': hasCustomParams }"
      :disabled="disabled"
      aria-haspopup="dialog"
      :aria-expanded="open"
      :aria-label="$t('viewer.ai.paramsButton')"
      :title="$t('viewer.ai.paramsButton')"
      @click="toggleOpen"
    >
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
        <path
          d="M2.5 4.5h3m3 0h5M2.5 8h7m3 0h1M2.5 11.5h2m3 0h6"
          stroke="currentColor"
          stroke-width="1.35"
          stroke-linecap="round"
        />
        <circle cx="7" cy="4.5" r="1.4" stroke="currentColor" stroke-width="1.3" />
        <circle cx="11" cy="8" r="1.4" stroke="currentColor" stroke-width="1.3" />
        <circle cx="6" cy="11.5" r="1.4" stroke="currentColor" stroke-width="1.3" />
      </svg>
      <span v-if="hasCustomParams" class="ai-params-dot" aria-hidden="true" />
    </button>

    <div
      v-if="open"
      class="ai-params-popover"
      role="dialog"
      :aria-label="$t('viewer.ai.paramsTitle')"
    >
      <div class="ai-params-header">
        <strong>{{ $t('viewer.ai.paramsTitle') }}</strong>
        <button
          type="button"
          class="ai-params-reset"
          :disabled="temperature === null && maxTokens === null"
          @click="emit('reset')"
        >
          {{ $t('viewer.ai.resetDefaults') }}
        </button>
      </div>

      <div class="ai-param-section" :class="{ 'is-locked': temperatureLocked }">
        <div class="ai-param-row">
          <label for="ai-temp-slider">{{ $t('viewer.ai.temperature') }}</label>
          <span class="ai-param-val">
            {{
              temperatureLocked
                ? $t('viewer.ai.temperatureAuto')
                : temperature !== null
                  ? temperature.toFixed(1)
                  : $t('viewer.ai.temperatureAuto')
            }}
          </span>
        </div>
        <input
          id="ai-temp-slider"
          type="range"
          min="0"
          max="2"
          step="0.1"
          class="ai-temp-slider"
          :value="sliderValue"
          :disabled="temperatureLocked"
          @input="onSliderInput"
        />
        <div class="ai-param-chips">
          <button
            v-for="preset in TEMP_PRESETS"
            :key="preset.key"
            type="button"
            class="ai-param-chip"
            :class="{ active: !temperatureLocked && temperature === preset.value }"
            :disabled="temperatureLocked"
            @click="selectTempPreset(preset.value)"
          >
            {{ $t(`viewer.ai.${preset.key}`) }}
          </button>
        </div>
        <p v-if="temperatureLocked" class="ai-param-note">
          {{ $t('viewer.ai.temperatureLockedNote') }}
        </p>
      </div>

      <div class="ai-param-section">
        <div class="ai-param-row">
          <label for="ai-max-tokens-input">{{ $t('viewer.ai.maxTokens') }}</label>
          <span class="ai-param-val">
            {{ maxTokens !== null ? maxTokens : $t('viewer.ai.maxTokensAuto') }}
          </span>
        </div>
        <div class="ai-param-chips">
          <button
            v-for="preset in TOKEN_PRESETS"
            :key="preset.label ?? 'auto'"
            type="button"
            class="ai-param-chip"
            :class="{ active: maxTokens === preset.value }"
            @click="selectTokenPreset(preset.value)"
          >
            {{ preset.label ?? $t('viewer.ai.maxTokensAuto') }}
          </button>
        </div>
        <input
          id="ai-max-tokens-input"
          v-model="customMaxTokens"
          type="number"
          min="128"
          max="384000"
          step="256"
          class="ai-tokens-input"
          :placeholder="$t('viewer.ai.maxTokensCustomPlaceholder')"
          @blur="onCustomTokensBlur"
          @keydown.enter.prevent="onCustomTokensBlur"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.ai-params-wrapper {
  position: static;
  flex-shrink: 0;
}

.ai-params-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  transition:
    border-color 140ms ease,
    color 140ms ease,
    background 140ms ease;
}

.ai-params-trigger:hover:not(:disabled),
.ai-params-trigger.is-open {
  border-color: var(--color-accent);
  color: var(--color-accent);
  background: var(--color-accent-soft);
}

.ai-params-trigger.has-custom {
  color: var(--color-accent);
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
}

.ai-params-trigger:disabled {
  cursor: default;
  opacity: 0.55;
}

.ai-params-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--color-accent);
}

.ai-params-popover {
  position: absolute;
  bottom: calc(100% + 10px);
  right: 0;
  z-index: 40;
  width: min(296px, 100%);
  padding: 12px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  box-shadow: var(--shadow-float);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ai-params-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.ai-params-reset {
  border: 0;
  padding: 2px 6px;
  border-radius: 5px;
  background: transparent;
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 500;
}

.ai-params-reset:hover:not(:disabled) {
  background: var(--color-accent-soft);
}

.ai-params-reset:disabled {
  color: var(--color-muted);
  opacity: 0.5;
  cursor: default;
}

.ai-param-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ai-param-section.is-locked {
  opacity: 0.72;
}

.ai-param-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--color-ink);
  font-weight: 500;
}

.ai-param-val {
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 600;
}

.ai-temp-slider {
  width: 100%;
  accent-color: var(--color-accent);
  cursor: pointer;
}

.ai-temp-slider:disabled {
  cursor: not-allowed;
}

.ai-param-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.ai-param-chip {
  flex: 1;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    border-color 120ms ease,
    background 120ms ease,
    color 120ms ease;
}

.ai-param-chip:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-ink);
}

.ai-param-chip.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}

.ai-param-chip:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.ai-param-note {
  margin: 0;
  padding: 5px 7px;
  border-radius: 6px;
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
  font-size: 10.5px;
  line-height: 1.45;
}

.ai-tokens-input {
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-family: var(--font-family-mono);
  font-size: 11px;
}

.ai-tokens-input:focus {
  border-color: var(--color-accent);
  outline: 2px solid var(--color-accent-soft);
}
</style>
