<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import {
  LLM_PROTOCOLS,
  testLlmConnection,
  type CreateLlmSavedProfileInput,
  type LlmModelConfig,
  type LlmProviderTemplate,
  type LlmTransportProtocol,
  type ProviderTemplateCategory,
} from '../../api/llmSettings';
import { localizedError } from '../../utils/api';
import {
  PROTOCOL_LABELS,
  TEMPLATE_CATEGORY_ORDER,
  cloneModelConfig,
  formatContextWindow,
  getProviderMonogram,
  getTemplateDescription,
  getTemplateName,
  inferModelCapabilities,
} from './helpers';

const props = defineProps<{
  open: boolean;
  templates: LlmProviderTemplate[];
  saving: boolean;
}>();

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'save', payload: CreateLlmSavedProfileInput): void;
}>();

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

type CategoryFilter = 'all' | ProviderTemplateCategory;

const activeCategory = ref<CategoryFilter>('all');
const searchQuery = ref<string>('');
const selectedTemplate = ref<LlmProviderTemplate | null>(null);

// Quick setup form state
const formName = ref<string>('');
const formProtocol = ref<LlmTransportProtocol>('chat-completions');
const formBaseUrl = ref<string>('');
const formApiKey = ref<string>('');
const showApiKey = ref<boolean>(false);
const selectedModelIds = ref<string[]>([]);
const customModelId = ref<string>('');
const formError = ref<string>('');

// Inline test state
const testing = ref<boolean>(false);
const testResult = ref<{ ok: boolean; latencyMs?: number; message?: string } | null>(null);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      activeCategory.value = 'all';
      searchQuery.value = '';
      selectedTemplate.value = null;
      resetSetupForm();
    }
  },
);

function resetSetupForm(): void {
  formName.value = '';
  formProtocol.value = 'chat-completions';
  formBaseUrl.value = '';
  formApiKey.value = '';
  showApiKey.value = false;
  selectedModelIds.value = [];
  customModelId.value = '';
  formError.value = '';
  testing.value = false;
  testResult.value = null;
}

const modalTitle = computed<string>(() => {
  if (!selectedTemplate.value) return t('admin.ui.llmSettings.templateGalleryTitle');
  return t('admin.ui.llmSettings.quickSetupTitle', {
    name: getTemplateName(selectedTemplate.value, locale.value),
  });
});

const categoryTabs = computed<Array<{ id: CategoryFilter; label: string; count: number }>>(() => {
  const counts: Record<ProviderTemplateCategory, number> = {
    china: 0,
    global: 0,
    router: 0,
    local: 0,
  };
  for (const tpl of props.templates) {
    counts[tpl.category] = (counts[tpl.category] ?? 0) + 1;
  }
  const labelMap: Record<ProviderTemplateCategory, string> = {
    china: t('admin.ui.llmSettings.categoryChina'),
    global: t('admin.ui.llmSettings.categoryGlobal'),
    router: t('admin.ui.llmSettings.categoryRouter'),
    local: t('admin.ui.llmSettings.categoryLocal'),
  };
  return [
    { id: 'all', label: t('admin.ui.llmSettings.categoryAll'), count: props.templates.length },
    ...TEMPLATE_CATEGORY_ORDER.map((category) => ({
      id: category,
      label: labelMap[category],
      count: counts[category],
    })),
  ];
});

const filteredTemplates = computed<LlmProviderTemplate[]>(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.templates.filter((tpl) => {
    if (activeCategory.value !== 'all' && tpl.category !== activeCategory.value) return false;
    if (!q) return true;
    const hay = [
      tpl.name,
      tpl.nameEn,
      tpl.provider,
      tpl.id,
      tpl.description,
      tpl.descriptionEn,
      ...tpl.defaultModels.map((m) => `${m.id} ${m.name ?? ''}`),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
});

function pickTemplate(tpl: LlmProviderTemplate): void {
  selectedTemplate.value = tpl;
  formName.value = getTemplateName(tpl, locale.value);
  formProtocol.value = tpl.protocol;
  formBaseUrl.value = tpl.baseUrl;
  formApiKey.value = '';
  showApiKey.value = false;
  const enabledDefaults = tpl.defaultModels.filter((m) => m.enabled).map((m) => m.id);
  selectedModelIds.value =
    enabledDefaults.length > 0 ? enabledDefaults : tpl.defaultModels.slice(0, 1).map((m) => m.id);
  customModelId.value = '';
  formError.value = '';
  testResult.value = null;
}

function goBackToGallery(): void {
  selectedTemplate.value = null;
  resetSetupForm();
}

function togglePresetModel(id: string): void {
  const idx = selectedModelIds.value.indexOf(id);
  if (idx >= 0) {
    selectedModelIds.value = selectedModelIds.value.filter((item) => item !== id);
  } else {
    selectedModelIds.value = [...selectedModelIds.value, id];
  }
}

function buildModelsList(): LlmModelConfig[] {
  const tpl = selectedTemplate.value;
  if (!tpl) return [];
  const chosenSet = new Set<string>(selectedModelIds.value);
  const models: LlmModelConfig[] = tpl.defaultModels
    .filter((m) => chosenSet.has(m.id))
    .map((m) => cloneModelConfig({ ...m, enabled: true }));

  const extraId = customModelId.value.trim();
  if (extraId && !models.some((m) => m.id.toLowerCase() === extraId.toLowerCase())) {
    models.push(inferModelCapabilities(tpl.provider, extraId, formProtocol.value, props.templates));
  }
  return models;
}

async function runQuickTest(): Promise<void> {
  const tpl = selectedTemplate.value;
  if (!tpl) return;
  formError.value = '';
  testResult.value = null;
  const baseUrl = formBaseUrl.value.trim();
  if (!baseUrl) {
    formError.value = t('admin.ui.llmSettings.baseUrlRequired');
    return;
  }
  const models = buildModelsList();
  const primaryModel = models[0]?.id ?? tpl.defaultModels[0]?.id ?? '';
  if (!primaryModel) {
    formError.value = t('admin.ui.llmSettings.modelSelectionRequired');
    return;
  }
  testing.value = true;
  try {
    const res = await testLlmConnection({
      provider: tpl.provider,
      protocol: models[0]?.protocol ?? formProtocol.value,
      baseUrl,
      ...(formApiKey.value.trim() ? { apiKey: formApiKey.value.trim() } : {}),
      model: primaryModel,
    });
    testResult.value = { ok: res.ok, latencyMs: res.latencyMs };
  } catch (error: unknown) {
    testResult.value = {
      ok: false,
      message: localizedError(error, 'admin.ui.llmSettings.connectionFailed'),
    };
  } finally {
    testing.value = false;
  }
}

function submitSetup(activate: boolean): void {
  const tpl = selectedTemplate.value;
  if (!tpl) return;
  formError.value = '';
  const trimmedName = formName.value.trim();
  const trimmedBaseUrl = formBaseUrl.value.trim();
  if (!trimmedName) {
    formError.value = t('admin.ui.llmSettings.nameRequired');
    return;
  }
  if (!trimmedBaseUrl) {
    formError.value = t('admin.ui.llmSettings.baseUrlRequired');
    return;
  }
  const models = buildModelsList();
  if (models.length === 0) {
    formError.value = t('admin.ui.llmSettings.modelSelectionRequired');
    return;
  }
  const enteredKey = formApiKey.value.trim();
  emit('save', {
    name: trimmedName,
    provider: tpl.provider,
    templateId: tpl.id,
    protocol: formProtocol.value,
    baseUrl: trimmedBaseUrl,
    model: models[0]!.id,
    enabled: true,
    models,
    ...(enteredKey ? { apiKey: enteredKey } : {}),
    activate,
  });
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="modalTitle"
    width="min(880px, 96vw)"
    @close="emit('close')"
  >
    <!-- Step 1: Template Gallery -->
    <div v-if="!selectedTemplate" class="tpl-gallery">
      <div class="tpl-toolbar">
        <div class="tpl-tabs" role="tablist">
          <button
            v-for="tab in categoryTabs"
            :key="tab.id"
            type="button"
            role="tab"
            class="tpl-tab"
            :class="{ active: activeCategory === tab.id }"
            :aria-selected="activeCategory === tab.id"
            @click="activeCategory = tab.id"
          >
            <span>{{ tab.label }}</span>
            <span class="tpl-tab-count">{{ tab.count }}</span>
          </button>
        </div>
        <div class="tpl-search-wrap">
          <svg class="tpl-search-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <circle cx="9" cy="9" r="6" stroke="currentColor" stroke-width="1.6" />
            <path d="M13.5 13.5L17 17" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
          </svg>
          <input
            v-model="searchQuery"
            type="search"
            class="tpl-search-input"
            :placeholder="$t('admin.ui.llmSettings.searchTemplates')"
          />
        </div>
      </div>

      <div v-if="filteredTemplates.length === 0" class="tpl-empty">
        {{ $t('admin.ui.llmSettings.noMatchingTemplates') }}
      </div>

      <div v-else class="tpl-grid">
        <button
          v-for="tpl in filteredTemplates"
          :key="tpl.id"
          type="button"
          class="tpl-card"
          @click="pickTemplate(tpl)"
        >
          <div class="tpl-card-head">
            <span
              class="tpl-avatar"
              :style="{ backgroundColor: tpl.badgeColor || '#4f46e5' }"
              aria-hidden="true"
            >
              {{ getProviderMonogram(getTemplateName(tpl, locale), tpl.provider) }}
            </span>
            <div class="tpl-card-titles">
              <strong>{{ getTemplateName(tpl, locale) }}</strong>
              <div class="tpl-card-badges">
                <span class="pill subtle">{{ PROTOCOL_LABELS[tpl.protocol] }}</span>
                <span v-if="!tpl.apiKeyRequired" class="pill ok">{{
                  $t('admin.ui.llmSettings.localNoKeyBadge')
                }}</span>
              </div>
            </div>
          </div>
          <p class="tpl-card-desc">{{ getTemplateDescription(tpl, locale) }}</p>
          <div class="tpl-card-foot">
            <span class="tpl-model-count">{{
              $t('admin.ui.llmSettings.presetModelsCount', { count: tpl.defaultModels.length })
            }}</span>
            <span class="tpl-card-arrow" aria-hidden="true">→</span>
          </div>
        </button>
      </div>
    </div>

    <!-- Step 2: Quick Setup -->
    <div v-else class="tpl-setup">
      <div class="setup-header">
        <button type="button" class="back-btn" @click="goBackToGallery">
          ← {{ $t('admin.ui.llmSettings.backToGallery') }}
        </button>
        <a
          v-if="selectedTemplate.docsUrl"
          :href="selectedTemplate.docsUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="docs-link"
        >
          {{ $t('admin.ui.llmSettings.docsLink') }} ↗
        </a>
      </div>

      <div class="setup-banner">
        <span
          class="tpl-avatar lg"
          :style="{ backgroundColor: selectedTemplate.badgeColor || '#4f46e5' }"
          aria-hidden="true"
        >
          {{ getProviderMonogram(getTemplateName(selectedTemplate, locale), selectedTemplate.provider) }}
        </span>
        <div class="setup-banner-copy">
          <strong>{{ getTemplateName(selectedTemplate, locale) }}</strong>
          <p>{{ getTemplateDescription(selectedTemplate, locale) }}</p>
        </div>
      </div>

      <div v-if="formError" class="setup-alert error" role="alert">{{ formError }}</div>

      <div class="setup-grid">
        <label class="field">
          <span>{{ $t('admin.ui.llmSettings.providerName') }}</span>
          <input
            v-model="formName"
            type="text"
            maxlength="100"
            autocomplete="off"
            :placeholder="$t('admin.ui.llmSettings.providerNamePlaceholder')"
          />
        </label>

        <label class="field">
          <span>{{ $t('admin.ui.llmSettings.protocolType') }}</span>
          <select v-model="formProtocol">
            <option v-for="proto in LLM_PROTOCOLS" :key="proto" :value="proto">
              {{ PROTOCOL_LABELS[proto] }}
            </option>
          </select>
        </label>

        <label class="field span-2">
          <div class="field-label-row">
            <span>{{ $t('admin.ui.llmSettings.baseUrl') }}</span>
            <button
              v-if="formBaseUrl.trim() !== selectedTemplate.baseUrl"
              type="button"
              class="inline-reset"
              @click="formBaseUrl = selectedTemplate.baseUrl"
            >
              {{ $t('admin.ui.llmSettings.resetBaseUrl') }}
            </button>
          </div>
          <input
            v-model="formBaseUrl"
            type="url"
            autocomplete="off"
            spellcheck="false"
            :placeholder="$t('admin.ui.llmSettings.baseUrlPlaceholder')"
          />
          <small class="field-hint">{{ $t('admin.ui.llmSettings.baseUrlMirrorHint') }}</small>
        </label>

        <label class="field span-2">
          <div class="field-label-row">
            <span>{{ $t('admin.ui.llmSettings.apiKey') }}</span>
            <span v-if="!selectedTemplate.apiKeyRequired" class="pill ok">
              {{ $t('admin.ui.llmSettings.localNoKeyBadge') }}
            </span>
          </div>
          <div class="secret-input-wrap">
            <input
              v-model="formApiKey"
              :type="showApiKey ? 'text' : 'password'"
              autocomplete="new-password"
              spellcheck="false"
              :placeholder="
                selectedTemplate.apiKeyPlaceholder || $t('admin.ui.llmSettings.keyNeededForCheck')
              "
            />
            <button
              type="button"
              class="eye-btn"
              :aria-label="
                showApiKey
                  ? $t('admin.ui.llmSettings.hideApiKey')
                  : $t('admin.ui.llmSettings.showApiKey')
              "
              @click="showApiKey = !showApiKey"
            >
              <svg v-if="!showApiKey" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path
                  d="M2.5 10C4.2 6.8 6.9 5 10 5s5.8 1.8 7.5 5c-1.7 3.2-4.4 5-7.5 5s-5.8-1.8-7.5-5Z"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
                <circle cx="10" cy="10" r="2.2" stroke="currentColor" stroke-width="1.5" />
              </svg>
              <svg v-else viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path
                  d="M3 3l14 14M6.5 6.8C4.8 7.7 3.5 8.8 2.5 10c1.7 3.2 4.4 5 7.5 5 1.3 0 2.6-.3 3.7-.9M9.3 5.1c.2 0 .5-.1.7-.1 3.1 0 5.8 1.8 7.5 5-.7 1.3-1.6 2.4-2.7 3.2"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </div>
          <small v-if="!selectedTemplate.apiKeyRequired" class="field-hint">
            {{ $t('admin.ui.llmSettings.localNoKeyHint') }}
          </small>
        </label>
      </div>

      <!-- Recommended models selector -->
      <div class="setup-models">
        <div class="setup-models-head">
          <span>{{ $t('admin.ui.llmSettings.recommendedModelsSelect') }}</span>
          <span class="pill subtle">
            {{ $t('admin.ui.llmSettings.selectedModelsCount', { count: selectedModelIds.length }) }}
          </span>
        </div>

        <div class="setup-model-list">
          <label
            v-for="item in selectedTemplate.defaultModels"
            :key="item.id"
            class="setup-model-row"
            :class="{ checked: selectedModelIds.includes(item.id) }"
          >
            <input
              type="checkbox"
              :checked="selectedModelIds.includes(item.id)"
              @change="togglePresetModel(item.id)"
            />
            <div class="setup-model-info">
              <div class="setup-model-title">
                <strong>{{ item.name || item.id }}</strong>
                <code>{{ item.id }}</code>
              </div>
              <div class="setup-model-tags">
                <span v-if="item.supportsReasoning" class="pill semantic">
                  {{ $t('admin.ui.llmSettings.capabilityReasoning') }}
                </span>
                <span v-if="item.supportsVision" class="pill accent">
                  {{ $t('admin.ui.llmSettings.capabilityVision') }}
                </span>
                <span v-if="item.contextWindow" class="pill subtle">
                  {{ formatContextWindow(item.contextWindow) }}
                </span>
                <span v-if="item.protocol && item.protocol !== formProtocol" class="pill warn">
                  {{ PROTOCOL_LABELS[item.protocol] }}
                </span>
              </div>
            </div>
          </label>
        </div>

        <label class="field custom-model-field">
          <span>{{ $t('admin.ui.llmSettings.customModelQuickAdd') }}</span>
          <input
            v-model="customModelId"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="$t('admin.ui.llmSettings.customModelQuickPlaceholder')"
          />
        </label>
      </div>

      <!-- Inline test connection row -->
      <div class="setup-test-bar">
        <button
          type="button"
          class="btn secondary"
          :disabled="testing || saving"
          @click="runQuickTest"
        >
          {{
            testing
              ? $t('admin.ui.llmSettings.connectionTesting')
              : $t('admin.ui.llmSettings.testConnection')
          }}
        </button>
        <span v-if="testResult?.ok" class="test-pill ok" role="status">
          {{
            testResult.latencyMs
              ? $t('admin.ui.llmSettings.connectionLatencyOk', { ms: testResult.latencyMs })
              : $t('admin.ui.llmSettings.connectionOkSimple')
          }}
        </span>
        <span v-else-if="testResult && !testResult.ok" class="test-pill err" role="alert">
          {{ testResult.message }}
        </span>
      </div>
    </div>

    <template #footer>
      <button type="button" class="btn secondary" :disabled="saving" @click="emit('close')">
        {{ $t('admin.ui.llmSettings.cancel') }}
      </button>
      <template v-if="selectedTemplate">
        <button
          type="button"
          class="btn secondary"
          :disabled="saving || testing"
          @click="submitSetup(false)"
        >
          {{ $t('admin.ui.llmSettings.saveProviderOnly') }}
        </button>
        <button
          type="button"
          class="btn primary"
          :disabled="saving || testing"
          @click="submitSetup(true)"
        >
          {{
            saving
              ? $t('admin.ui.llmSettings.saving')
              : $t('admin.ui.llmSettings.saveAndSetDefault')
          }}
        </button>
      </template>
    </template>
  </ModalDialog>
</template>

<style scoped>
.tpl-gallery,
.tpl-setup {
  display: grid;
  gap: 16px;
}

.tpl-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.tpl-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tpl-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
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

.tpl-tab:hover {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  color: var(--color-ink);
}

.tpl-tab.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.tpl-tab-count {
  font-family: var(--font-family-mono);
  font-size: 10px;
  opacity: 0.78;
}

.tpl-search-wrap {
  position: relative;
  min-width: 210px;
  flex: 1 1 220px;
  max-width: 300px;
}

.tpl-search-icon {
  position: absolute;
  left: 10px;
  top: 50%;
  width: 15px;
  height: 15px;
  transform: translateY(-50%);
  color: var(--color-muted);
  pointer-events: none;
}

.tpl-search-input {
  width: 100%;
  padding: 7px 10px 7px 32px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12.5px;
}

.tpl-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.tpl-card {
  display: grid;
  grid-template-rows: auto 1fr auto;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-surface);
  color: var(--color-ink);
  text-align: left;
  transition:
    border-color 0.15s,
    box-shadow 0.15s,
    transform 0.15s;
}

.tpl-card:hover {
  border-color: var(--color-accent);
  box-shadow: var(--shadow-card);
  transform: translateY(-1px);
}

.tpl-card-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.tpl-avatar {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  border-radius: 10px;
  color: #fff;
  font-family: var(--font-family-mono);
  font-size: 13px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.tpl-avatar.lg {
  width: 42px;
  height: 42px;
  border-radius: 12px;
  font-size: 15px;
}

.tpl-card-titles {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.tpl-card-titles strong {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tpl-card-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.tpl-card-desc {
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.tpl-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--color-line) 70%, transparent);
  font-size: 11px;
  color: var(--color-muted);
}

.tpl-card-arrow {
  color: var(--color-accent);
  font-size: 14px;
}

.tpl-empty {
  padding: 36px 16px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
  border: 1px dashed var(--color-line);
  border-radius: 10px;
}

.setup-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.back-btn {
  padding: 5px 10px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
}

.back-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.docs-link {
  color: var(--color-accent);
  font-size: 12px;
  text-decoration: none;
}

.docs-link:hover {
  text-decoration: underline;
}

.setup-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--color-line);
  border-radius: 11px;
  background: var(--color-wash);
}

.setup-banner-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.setup-banner-copy strong {
  font-size: 14px;
}

.setup-banner-copy p {
  font-size: 12px;
  color: var(--color-muted);
  line-height: 1.5;
}

.setup-alert {
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12.5px;
}

.setup-alert.error {
  border: 1px solid color-mix(in srgb, var(--color-danger) 35%, var(--color-line));
  background: color-mix(in srgb, var(--color-danger) 9%, var(--color-surface));
  color: var(--color-danger);
}

.setup-grid {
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

.field-hint {
  font-size: 11px;
  color: var(--color-muted);
}

.inline-reset {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--color-accent);
  font-size: 11px;
}

.inline-reset:hover {
  text-decoration: underline;
}

.secret-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.secret-input-wrap input {
  padding-right: 38px;
}

.eye-btn {
  position: absolute;
  right: 6px;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
}

.eye-btn:hover {
  background: var(--color-surface-subtle);
  color: var(--color-ink);
}

.eye-btn svg {
  width: 16px;
  height: 16px;
}

.setup-models {
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-wash);
}

.setup-models-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--color-ink);
}

.setup-model-list {
  display: grid;
  gap: 6px;
  max-height: 210px;
  overflow-y: auto;
}

.setup-model-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  cursor: pointer;
}

.setup-model-row.checked {
  border-color: color-mix(in srgb, var(--color-accent) 48%, var(--color-line));
  background: color-mix(in srgb, var(--color-accent-soft) 45%, var(--color-surface));
}

.setup-model-row input[type='checkbox'] {
  margin-top: 3px;
  flex-shrink: 0;
}

.setup-model-info {
  display: grid;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.setup-model-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
}

.setup-model-title strong {
  font-size: 12.5px;
  color: var(--color-ink);
}

.setup-model-title code {
  font-family: var(--font-family-mono);
  font-size: 11px;
  color: var(--color-muted);
}

.setup-model-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.custom-model-field {
  margin-top: 4px;
}

.setup-test-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.test-pill {
  padding: 5px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
}

.test-pill.ok {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.test-pill.err {
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  color: var(--color-danger);
}

.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
}

.pill.subtle {
  background: var(--color-surface-subtle);
  color: var(--color-muted);
}

.pill.ok {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.pill.accent {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.pill.semantic {
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
}

.pill.warn {
  background: var(--color-warn-soft);
  color: var(--color-warn);
}

.btn {
  padding: 8px 14px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  transition:
    background 0.14s,
    border-color 0.14s,
    color 0.14s;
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

@media (max-width: 780px) {
  .tpl-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 560px) {
  .tpl-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .setup-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .field.span-2 {
    grid-column: auto;
  }
}
</style>
