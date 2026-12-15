<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import {
  LLM_PROTOCOLS,
  REASONING_EFFORTS,
  REASONING_WIRE_MODES,
  type LlmModelConfig,
  type LlmProviderTemplate,
  type LlmTransportProtocol,
  type ReasoningEffort,
  type ReasoningWireMode,
} from '../../api/llmSettings';
import {
  PROTOCOL_LABELS,
  inferModelCapabilities,
  inferWireModeForProvider,
  normalizeEffortsOrder,
} from './helpers';

const props = defineProps<{
  open: boolean;
  provider: string;
  providerProtocol: LlmTransportProtocol;
  templates: LlmProviderTemplate[];
  editingModel: LlmModelConfig | null;
  existingModelIds: string[];
  saving: boolean;
}>();

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'save', model: LlmModelConfig, previousId: string | null): void;
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const CONTEXT_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: '32K', value: 32_768 },
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '1M', value: 1_000_000 },
];

const modelId = ref<string>('');
const modelName = ref<string>('');
const protocolOverride = ref<'' | LlmTransportProtocol>('');
const supportsReasoning = ref<boolean>(false);
const supportsVision = ref<boolean>(false);
const reasoningEfforts = ref<ReasoningEffort[]>(['off', 'low', 'medium', 'high']);
const defaultReasoningEffort = ref<ReasoningEffort>('medium');
const reasoningWireMode = ref<ReasoningWireMode>('none');
const contextWindowInput = ref<string>('');
const enabled = ref<boolean>(true);
const formError = ref<string>('');

const isEditMode = computed<boolean>(() => Boolean(props.editingModel));

const modalTitle = computed<string>(() =>
  isEditMode.value
    ? t('admin.ui.llmSettings.modelEditorEditTitle')
    : t('admin.ui.llmSettings.modelEditorAddTitle'),
);

watch(
  () => [props.open, props.editingModel] as const,
  ([isOpen, target]) => {
    if (!isOpen) return;
    formError.value = '';
    if (target) {
      modelId.value = target.id;
      modelName.value = target.name ?? '';
      protocolOverride.value =
        target.protocol && target.protocol !== props.providerProtocol ? target.protocol : '';
      supportsReasoning.value = Boolean(target.supportsReasoning);
      supportsVision.value = Boolean(target.supportsVision);
      const efforts =
        target.reasoningEfforts && target.reasoningEfforts.length > 0
          ? normalizeEffortsOrder(target.reasoningEfforts)
          : (['off', 'low', 'medium', 'high'] as ReasoningEffort[]);
      reasoningEfforts.value = efforts;
      defaultReasoningEffort.value =
        target.defaultReasoningEffort && efforts.includes(target.defaultReasoningEffort)
          ? target.defaultReasoningEffort
          : efforts[0]!;
      reasoningWireMode.value =
        target.reasoningWireMode ??
        (target.supportsReasoning
          ? inferWireModeForProvider(props.provider, target.protocol ?? props.providerProtocol)
          : 'none');
      contextWindowInput.value = target.contextWindow ? String(target.contextWindow) : '';
      enabled.value = target.enabled;
    } else {
      modelId.value = '';
      modelName.value = '';
      protocolOverride.value = '';
      supportsReasoning.value = false;
      supportsVision.value = false;
      reasoningEfforts.value = ['off', 'low', 'medium', 'high'];
      defaultReasoningEffort.value = 'medium';
      reasoningWireMode.value = 'none';
      contextWindowInput.value = '128000';
      enabled.value = true;
    }
  },
  { immediate: true },
);

function onToggleReasoning(): void {
  if (supportsReasoning.value) {
    if (reasoningEfforts.value.length === 0) {
      reasoningEfforts.value = ['off', 'low', 'medium', 'high'];
    }
    if (!reasoningEfforts.value.includes(defaultReasoningEffort.value)) {
      defaultReasoningEffort.value = reasoningEfforts.value.includes('medium')
        ? 'medium'
        : reasoningEfforts.value[0]!;
    }
    if (reasoningWireMode.value === 'none') {
      reasoningWireMode.value = inferWireModeForProvider(
        props.provider,
        protocolOverride.value || props.providerProtocol,
      );
    }
  } else {
    reasoningWireMode.value = 'none';
  }
}

function toggleEffortTier(tier: ReasoningEffort): void {
  const exists = reasoningEfforts.value.includes(tier);
  if (exists) {
    if (reasoningEfforts.value.length <= 1) return;
    reasoningEfforts.value = reasoningEfforts.value.filter((item) => item !== tier);
  } else {
    reasoningEfforts.value = normalizeEffortsOrder([...reasoningEfforts.value, tier]);
  }
  if (!reasoningEfforts.value.includes(defaultReasoningEffort.value)) {
    defaultReasoningEffort.value = reasoningEfforts.value[0]!;
  }
}

function applyAutoDetect(): void {
  const trimmed = modelId.value.trim();
  if (!trimmed) {
    formError.value = t('admin.ui.llmSettings.modelIdRequired');
    return;
  }
  formError.value = '';
  const inferred = inferModelCapabilities(
    props.provider,
    trimmed,
    protocolOverride.value || props.providerProtocol,
    props.templates,
  );
  if (!modelName.value.trim() && inferred.name) {
    modelName.value = inferred.name;
  }
  if (inferred.protocol && inferred.protocol !== props.providerProtocol) {
    protocolOverride.value = inferred.protocol;
  }
  supportsReasoning.value = Boolean(inferred.supportsReasoning);
  supportsVision.value = Boolean(inferred.supportsVision);
  if (inferred.supportsReasoning) {
    const efforts =
      inferred.reasoningEfforts && inferred.reasoningEfforts.length > 0
        ? normalizeEffortsOrder(inferred.reasoningEfforts)
        : (['off', 'low', 'medium', 'high'] as ReasoningEffort[]);
    reasoningEfforts.value = efforts;
    defaultReasoningEffort.value =
      inferred.defaultReasoningEffort && efforts.includes(inferred.defaultReasoningEffort)
        ? inferred.defaultReasoningEffort
        : efforts[0]!;
    reasoningWireMode.value =
      inferred.reasoningWireMode ??
      inferWireModeForProvider(props.provider, protocolOverride.value || props.providerProtocol);
  } else {
    reasoningWireMode.value = 'none';
  }
  if (inferred.contextWindow) {
    contextWindowInput.value = String(inferred.contextWindow);
  }
}

function handleSubmit(): void {
  formError.value = '';
  const trimmedId = modelId.value.trim();
  if (!trimmedId) {
    formError.value = t('admin.ui.llmSettings.modelIdRequired');
    return;
  }

  const prevId = props.editingModel?.id ?? null;
  const duplicate = props.existingModelIds.some(
    (id) =>
      id.toLowerCase() === trimmedId.toLowerCase() &&
      (!prevId || id.toLowerCase() !== prevId.toLowerCase()),
  );
  if (duplicate) {
    formError.value = t('admin.ui.llmSettings.duplicateModelId');
    return;
  }

  const parsedContext = Number.parseInt(contextWindowInput.value.trim(), 10);
  const trimmedName = modelName.value.trim();
  const nextModel: LlmModelConfig = {
    id: trimmedId,
    ...(trimmedName ? { name: trimmedName } : {}),
    enabled: enabled.value,
    ...(protocolOverride.value ? { protocol: protocolOverride.value } : {}),
    supportsReasoning: supportsReasoning.value,
    reasoningWireMode: supportsReasoning.value ? reasoningWireMode.value : 'none',
    ...(supportsReasoning.value
      ? {
          reasoningEfforts: normalizeEffortsOrder(reasoningEfforts.value),
          defaultReasoningEffort: defaultReasoningEffort.value,
        }
      : {}),
    ...(supportsVision.value ? { supportsVision: true } : { supportsVision: false }),
    ...(Number.isFinite(parsedContext) && parsedContext > 0 ? { contextWindow: parsedContext } : {}),
  };

  emit('save', nextModel, prevId);
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="modalTitle"
    width="min(580px, 96vw)"
    form-id="llm-model-editor-form"
    @close="emit('close')"
    @submit="handleSubmit"
  >
    <div v-if="formError" class="editor-alert error" role="alert">{{ formError }}</div>

    <div class="editor-grid">
      <label class="field span-2">
        <div class="field-label-row">
          <span>{{ $t('admin.ui.llmSettings.modelIdLabel') }} *</span>
          <button type="button" class="infer-btn" @click="applyAutoDetect">
            {{ $t('admin.ui.llmSettings.inferDefaultsBtn') }}
          </button>
        </div>
        <input
          v-model="modelId"
          type="text"
          class="mono"
          autocomplete="off"
          spellcheck="false"
          :placeholder="$t('admin.ui.llmSettings.modelIdPlaceholder')"
          required
        />
      </label>

      <label class="field">
        <span>{{ $t('admin.ui.llmSettings.modelNameLabel') }}</span>
        <input
          v-model="modelName"
          type="text"
          autocomplete="off"
          :placeholder="$t('admin.ui.llmSettings.modelNamePlaceholder')"
        />
      </label>

      <label class="field">
        <span>{{ $t('admin.ui.llmSettings.protocolOverrideLabel') }}</span>
        <select v-model="protocolOverride">
          <option value="">
            {{
              $t('admin.ui.llmSettings.protocolInherit', {
                protocol: PROTOCOL_LABELS[providerProtocol],
              })
            }}
          </option>
          <option v-for="proto in LLM_PROTOCOLS" :key="proto" :value="proto">
            {{ PROTOCOL_LABELS[proto] }}
          </option>
        </select>
      </label>

      <div class="field span-2">
        <div class="field-label-row">
          <label for="llm-model-context-input">{{ $t('admin.ui.llmSettings.contextWindowLabel') }}</label>
          <div class="context-presets">
            <button
              v-for="preset in CONTEXT_PRESETS"
              :key="preset.value"
              type="button"
              class="preset-chip"
              :class="{ active: contextWindowInput === String(preset.value) }"
              @click="contextWindowInput = String(preset.value)"
            >
              {{ preset.label }}
            </button>
          </div>
        </div>
        <input
          id="llm-model-context-input"
          v-model="contextWindowInput"
          type="number"
          min="1024"
          step="1024"
          class="mono"
          :placeholder="$t('admin.ui.llmSettings.contextWindowPlaceholder')"
        />
      </div>
    </div>

    <!-- Capabilities -->
    <div class="capabilities-section">
      <div class="section-label">{{ $t('admin.ui.llmSettings.capabilitiesLabel') }}</div>
      <div class="cap-cards">
        <label class="cap-card" :class="{ active: supportsReasoning }">
          <input v-model="supportsReasoning" type="checkbox" @change="onToggleReasoning" />
          <div class="cap-copy">
            <strong>{{ $t('admin.ui.llmSettings.supportsReasoningLabel') }}</strong>
            <small>{{ $t('admin.ui.llmSettings.supportsReasoningDesc') }}</small>
          </div>
        </label>

        <label class="cap-card" :class="{ active: supportsVision }">
          <input v-model="supportsVision" type="checkbox" />
          <div class="cap-copy">
            <strong>{{ $t('admin.ui.llmSettings.supportsVisionLabel') }}</strong>
            <small>{{ $t('admin.ui.llmSettings.supportsVisionDesc') }}</small>
          </div>
        </label>
      </div>
    </div>

    <!-- Reasoning configuration -->
    <div v-if="supportsReasoning" class="reasoning-box">
      <div class="field">
        <span>{{ $t('admin.ui.llmSettings.reasoningEffortsLabel') }}</span>
        <div class="effort-chips" role="group" :aria-label="$t('admin.ui.llmSettings.reasoningEffortsLabel')">
          <button
            v-for="tier in REASONING_EFFORTS"
            :key="tier"
            type="button"
            class="effort-chip"
            :class="{ active: reasoningEfforts.includes(tier) }"
            :aria-pressed="reasoningEfforts.includes(tier)"
            @click="toggleEffortTier(tier)"
          >
            {{ $t(`admin.ui.llmSettings.efforts.${tier}`) }}
          </button>
        </div>
      </div>

      <div class="reasoning-row">
        <label class="field">
          <span>{{ $t('admin.ui.llmSettings.defaultReasoningEffortLabel') }}</span>
          <select v-model="defaultReasoningEffort">
            <option v-for="tier in reasoningEfforts" :key="tier" :value="tier">
              {{ $t(`admin.ui.llmSettings.efforts.${tier}`) }}
            </option>
          </select>
        </label>

        <label class="field">
          <span>{{ $t('admin.ui.llmSettings.reasoningWireModeLabel') }}</span>
          <select v-model="reasoningWireMode">
            <option v-for="mode in REASONING_WIRE_MODES" :key="mode" :value="mode">
              {{ $t(`admin.ui.llmSettings.wireModes.${mode}`) }}
            </option>
          </select>
        </label>
      </div>
    </div>

    <template #footer>
      <button type="button" class="btn secondary" :disabled="saving" @click="emit('close')">
        {{ $t('admin.ui.llmSettings.cancel') }}
      </button>
      <button
        type="submit"
        form="llm-model-editor-form"
        class="btn primary"
        :disabled="saving"
      >
        {{ saving ? $t('admin.ui.llmSettings.saving') : $t('admin.ui.llmSettings.saveModel') }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.editor-alert.error {
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--color-danger) 35%, var(--color-line));
  border-radius: 8px;
  background: color-mix(in srgb, var(--color-danger) 9%, var(--color-surface));
  color: var(--color-danger);
  font-size: 12.5px;
}

.editor-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.field {
  display: grid;
  gap: 5px;
  font-size: 12px;
  color: var(--color-muted);
}

.field.span-2 {
  grid-column: span 2;
}

.field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.field input,
.field select {
  width: 100%;
  padding: 8px 11px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 13px;
}

.field input.mono {
  font-family: var(--font-family-mono);
  font-size: 12.5px;
}

.infer-btn {
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 500;
}

.infer-btn:hover {
  border-color: var(--color-accent);
}

.context-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.preset-chip {
  padding: 2px 7px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
}

.preset-chip.active,
.preset-chip:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.capabilities-section {
  display: grid;
  gap: 8px;
}

.section-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-ink);
}

.cap-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.cap-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-surface);
  cursor: pointer;
  transition:
    border-color 0.14s,
    background 0.14s;
}

.cap-card.active {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent-soft) 50%, var(--color-surface));
}

.cap-card input[type='checkbox'] {
  margin-top: 3px;
  flex-shrink: 0;
}

.cap-copy {
  display: grid;
  gap: 2px;
}

.cap-copy strong {
  font-size: 12.5px;
  color: var(--color-ink);
}

.cap-copy small {
  font-size: 11px;
  color: var(--color-muted);
  line-height: 1.45;
}

.reasoning-box {
  display: grid;
  gap: 12px;
  padding: 13px 14px;
  border: 1px solid color-mix(in srgb, var(--color-semantic) 32%, var(--color-line));
  border-radius: 10px;
  background: color-mix(in srgb, var(--color-semantic-soft) 55%, var(--color-surface));
}

.effort-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.effort-chip {
  padding: 5px 11px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 12px;
  font-weight: 500;
  transition:
    border-color 0.14s,
    background 0.14s,
    color 0.14s;
}

.effort-chip.active {
  border-color: var(--color-semantic);
  background: var(--color-semantic);
  color: #fff;
}

.reasoning-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.btn {
  padding: 8px 14px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
}

.btn.primary {
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.btn.primary:hover:not(:disabled) {
  border-color: var(--color-accent-h);
  background: var(--color-accent-h);
}

.btn.secondary {
  background: var(--color-surface);
  color: var(--color-ink);
}

.btn.secondary:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

@media (max-width: 560px) {
  .editor-grid,
  .cap-cards,
  .reasoning-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .field.span-2 {
    grid-column: auto;
  }
}
</style>
