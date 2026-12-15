<script setup lang="ts">
import { computed } from 'vue';
import type { AiSelectableModel, ReasoningEffort } from '../../api/ai';

const props = withDefaults(
  defineProps<{
    model: AiSelectableModel | null;
    modelValue: ReasoningEffort | null;
    disabled?: boolean;
  }>(),
  {
    disabled: false,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: ReasoningEffort];
}>();

const efforts = computed<ReasoningEffort[]>(() =>
  props.model?.supportsReasoning ? props.model.reasoningEfforts : [],
);

type ControlMode = 'unsupported' | 'locked' | 'binary' | 'multi';

const mode = computed<ControlMode>(() => {
  if (!props.model?.supportsReasoning || efforts.value.length === 0) return 'unsupported';
  if (efforts.value.length === 1) return 'locked';
  if (efforts.value.length === 2 && efforts.value.includes('off')) return 'binary';
  return 'multi';
});

const binaryOnTier = computed<ReasoningEffort>(() => {
  const nonOff = efforts.value.find((tier) => tier !== 'off');
  return nonOff ?? 'high';
});

const binaryEnabled = computed<boolean>(() => props.modelValue !== null && props.modelValue !== 'off');

function toggleBinary(): void {
  if (props.disabled) return;
  emit('update:modelValue', binaryEnabled.value ? 'off' : binaryOnTier.value);
}

function selectTier(tier: ReasoningEffort): void {
  if (props.disabled) return;
  emit('update:modelValue', tier);
}
</script>

<template>
  <!-- Multi-level reasoning model: segmented control displaying ONLY declared tiers -->
  <div
    v-if="mode === 'multi'"
    class="ai-effort-segmented"
    role="radiogroup"
    :aria-label="$t('viewer.ai.reasoningEffortLabel')"
  >
    <span class="ai-effort-icon" :title="$t('viewer.ai.reasoningEffortLabel')" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
        <path
          d="M8 1.75a4.5 4.5 0 0 0-2.6 8.17c.35.25.6.64.6 1.08v.5a.75.75 0 0 0 .75.75h2.5a.75.75 0 0 0 .75-.75V11c0-.44.25-.83.6-1.08A4.5 4.5 0 0 0 8 1.75Z"
          stroke="currentColor"
          stroke-width="1.35"
          stroke-linejoin="round"
        />
      </svg>
    </span>
    <button
      v-for="tier in efforts"
      :key="tier"
      type="button"
      role="radio"
      class="ai-effort-tier"
      :class="[`tier-${tier}`, { active: modelValue === tier }]"
      :aria-checked="modelValue === tier"
      :disabled="disabled"
      :title="`${$t('viewer.ai.reasoningEffortLabel')}：${$t(`viewer.ai.efforts.${tier}`)}`"
      @click="selectTier(tier)"
    >
      {{ $t(`viewer.ai.efforts.${tier}`) }}
    </button>
  </div>

  <!-- Binary reasoning model: crisp Deep Thinking toggle pill -->
  <button
    v-else-if="mode === 'binary'"
    type="button"
    role="switch"
    class="ai-effort-toggle"
    :class="{ active: binaryEnabled }"
    :aria-checked="binaryEnabled"
    :disabled="disabled"
    :title="binaryEnabled ? $t('viewer.ai.deepThinkingOn') : $t('viewer.ai.deepThinkingOff')"
    @click="toggleBinary"
  >
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
      <path
        d="M8 1.5 9.45 5.6 13.5 7 9.45 8.4 8 12.5 6.55 8.4 2.5 7 6.55 5.6 8 1.5Z"
        :fill="binaryEnabled ? 'currentColor' : 'none'"
        stroke="currentColor"
        stroke-width="1.25"
        stroke-linejoin="round"
      />
    </svg>
    <span>{{ $t('viewer.ai.deepThinking') }}</span>
  </button>

  <!-- Single fixed-tier reasoning model -->
  <span
    v-else-if="mode === 'locked' && efforts[0]"
    class="ai-effort-locked"
    :title="$t('viewer.ai.effortLockedHint', { level: $t(`viewer.ai.efforts.${efforts[0]}`) })"
  >
    <svg viewBox="0 0 16 16" width="11" height="11" fill="none" aria-hidden="true">
      <path
        d="M8 1.5 9.45 5.6 13.5 7 9.45 8.4 8 12.5 6.55 8.4 2.5 7 6.55 5.6 8 1.5Z"
        fill="currentColor"
      />
    </svg>
    <span>{{ $t('viewer.ai.deepThinking') }} · {{ $t(`viewer.ai.efforts.${efforts[0]}`) }}</span>
  </span>

  <!-- Non-reasoning model: subtle muted pill to prevent layout jump -->
  <span
    v-else
    class="ai-effort-unsupported"
    :title="$t('viewer.ai.effortUnsupportedHint')"
    aria-disabled="true"
  >
    {{ $t('viewer.ai.effortUnsupported') }}
  </span>
</template>

<style scoped>
.ai-effort-segmented {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 28px;
  padding: 2px 3px 2px 6px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface-subtle);
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}

.ai-effort-segmented::-webkit-scrollbar {
  display: none;
}

.ai-effort-icon {
  display: inline-flex;
  align-items: center;
  color: var(--color-muted);
  flex-shrink: 0;
  margin-right: 2px;
}

.ai-effort-tier {
  height: 22px;
  padding: 0 7px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    background 130ms ease,
    color 130ms ease,
    box-shadow 130ms ease;
}

.ai-effort-tier:hover:not(:disabled):not(.active) {
  color: var(--color-ink);
  background: color-mix(in srgb, var(--color-ink) 5%, transparent);
}

.ai-effort-tier:disabled {
  cursor: default;
  opacity: 0.55;
}

/* Progressive subtle accent colors by reasoning intensity */
.ai-effort-tier.active.tier-off {
  background: var(--color-panel);
  color: var(--color-ink);
  box-shadow: var(--shadow-card);
  font-weight: 600;
}

.ai-effort-tier.active.tier-minimal {
  background: color-mix(in srgb, var(--color-accent) 12%, var(--color-panel));
  color: var(--color-accent);
  font-weight: 600;
}

.ai-effort-tier.active.tier-low {
  background: color-mix(in srgb, var(--color-accent) 16%, var(--color-panel));
  color: var(--color-accent);
  font-weight: 600;
}

.ai-effort-tier.active.tier-medium {
  background: color-mix(in srgb, var(--color-accent) 22%, var(--color-panel));
  color: var(--color-accent);
  font-weight: 600;
}

.ai-effort-tier.active.tier-high {
  background: color-mix(in srgb, var(--color-semantic) 18%, var(--color-panel));
  color: var(--color-semantic);
  font-weight: 600;
}

.ai-effort-tier.active.tier-max {
  background: var(--color-semantic);
  color: #fff;
  font-weight: 600;
}

.ai-effort-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    border-color 140ms ease,
    background 140ms ease,
    color 140ms ease;
}

.ai-effort-toggle:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-semantic) 45%, var(--color-line));
  color: var(--color-ink);
}

.ai-effort-toggle.active {
  border-color: color-mix(in srgb, var(--color-semantic) 52%, transparent);
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
  font-weight: 600;
}

.ai-effort-toggle:disabled {
  cursor: default;
  opacity: 0.55;
}

.ai-effort-locked {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid color-mix(in srgb, var(--color-semantic) 30%, var(--color-line));
  border-radius: 999px;
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.ai-effort-unsupported {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 9px;
  border: 1px dashed var(--color-line);
  border-radius: 999px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  opacity: 0.7;
  white-space: nowrap;
  user-select: none;
}
</style>
