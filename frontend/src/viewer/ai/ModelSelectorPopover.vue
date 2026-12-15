<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { AiSelectableModel } from '../../api/ai';
import { formatContextWindow, providerBadgeMeta } from './storage';

const props = withDefaults(
  defineProps<{
    models: AiSelectableModel[];
    selectedModel: AiSelectableModel | null;
    reasoningActive?: boolean;
    disabled?: boolean;
    open: boolean;
  }>(),
  {
    reasoningActive: false,
    disabled: false,
  },
);

const emit = defineEmits<{
  'update:open': [value: boolean];
  select: [model: AiSelectableModel];
}>();

const searchQuery = ref<string>('');
const activeProviderKey = ref<string>('all');
const searchInputRef = ref<HTMLInputElement | null>(null);

interface ProviderTab {
  key: string;
  label: string;
  color: string;
  count: number;
}

interface ModelGroup {
  key: string;
  label: string;
  color: string;
  models: AiSelectableModel[];
}

function groupKeyFor(model: AiSelectableModel): string {
  return model.profileId || model.provider;
}

const providerTabs = computed<ProviderTab[]>(() => {
  const map = new Map<string, ProviderTab>();
  for (const model of props.models) {
    const key = groupKeyFor(model);
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      const meta = providerBadgeMeta(model.provider, model.templateId);
      map.set(key, {
        key,
        label: model.profileName || meta.label,
        color: meta.color,
        count: 1,
      });
    }
  }
  return [...map.values()];
});

const filteredModels = computed<AiSelectableModel[]>(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.models.filter((model) => {
    if (activeProviderKey.value !== 'all' && groupKeyFor(model) !== activeProviderKey.value) {
      return false;
    }
    if (!q) return true;
    const meta = providerBadgeMeta(model.provider, model.templateId);
    return (
      model.modelName.toLowerCase().includes(q) ||
      model.modelId.toLowerCase().includes(q) ||
      model.profileName.toLowerCase().includes(q) ||
      model.provider.toLowerCase().includes(q) ||
      meta.label.toLowerCase().includes(q)
    );
  });
});

const groupedModels = computed<ModelGroup[]>(() => {
  const groups = new Map<string, ModelGroup>();
  for (const model of filteredModels.value) {
    const key = groupKeyFor(model);
    let group = groups.get(key);
    if (!group) {
      const meta = providerBadgeMeta(model.provider, model.templateId);
      group = {
        key,
        label: model.profileName || meta.label,
        color: meta.color,
        models: [],
      };
      groups.set(key, group);
    }
    group.models.push(model);
  }
  return [...groups.values()];
});

const selectedBadge = computed(() =>
  props.selectedModel
    ? providerBadgeMeta(props.selectedModel.provider, props.selectedModel.templateId)
    : null,
);

function isSelected(model: AiSelectableModel): boolean {
  return Boolean(
    props.selectedModel &&
      props.selectedModel.profileId === model.profileId &&
      props.selectedModel.modelId === model.modelId,
  );
}

function toggleOpen(): void {
  if (props.disabled) return;
  emit('update:open', !props.open);
}

function selectModel(model: AiSelectableModel): void {
  emit('select', model);
  emit('update:open', false);
}

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      searchQuery.value = '';
      if (
        activeProviderKey.value !== 'all' &&
        !providerTabs.value.some((tab) => tab.key === activeProviderKey.value)
      ) {
        activeProviderKey.value = 'all';
      }
      await nextTick();
      searchInputRef.value?.focus();
    }
  },
);
</script>

<template>
  <div class="ai-model-selector">
    <button
      type="button"
      class="ai-model-trigger"
      :class="{ 'is-open': open, 'has-reasoning': reasoningActive, 'is-empty': !selectedModel }"
      :disabled="disabled"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-label="$t('viewer.ai.modelPickerLabel')"
      :title="
        selectedModel
          ? `${selectedModel.profileName} · ${selectedModel.modelName} (${selectedModel.modelId})`
          : $t('viewer.ai.noModelConfigured')
      "
      @click="toggleOpen"
    >
      <span
        v-if="selectedBadge"
        class="ai-provider-dot"
        :style="{ backgroundColor: selectedBadge.color }"
        aria-hidden="true"
      />
      <span v-if="selectedModel" class="ai-provider-pill">{{ selectedBadge?.label }}</span>
      <span class="ai-model-trigger-name">
        {{ selectedModel ? selectedModel.modelName : $t('viewer.ai.noModelConfigured') }}
      </span>
      <span
        v-if="reasoningActive"
        class="ai-reasoning-sparkle"
        :title="$t('viewer.ai.deepThinkingOn')"
        aria-hidden="true"
      >
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
          <path
            d="M8 1.5 9.45 5.6 13.5 7 9.45 8.4 8 12.5 6.55 8.4 2.5 7 6.55 5.6 8 1.5Z"
            fill="currentColor"
          />
        </svg>
      </span>
      <span class="ai-trigger-chevron" :class="{ open }" aria-hidden="true">
        <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
          <path
            d="M3 4.5 6 7.5 9 4.5"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </span>
    </button>

    <div
      v-if="open"
      class="ai-model-popover"
      role="dialog"
      :aria-label="$t('viewer.ai.modelPickerLabel')"
    >
      <template v-if="models.length > 0">
        <div class="ai-popover-search">
          <svg class="ai-search-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
            <circle cx="7" cy="7" r="4.75" stroke="currentColor" stroke-width="1.4" />
            <path d="m10.75 10.75 3 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
          </svg>
          <input
            ref="searchInputRef"
            v-model="searchQuery"
            type="text"
            class="ai-search-input"
            :placeholder="$t('viewer.ai.searchModelPlaceholder')"
            :aria-label="$t('viewer.ai.searchModelPlaceholder')"
          />
          <button
            v-if="searchQuery"
            type="button"
            class="ai-search-clear"
            :aria-label="$t('viewer.ai.clearSearch')"
            @click="searchQuery = ''"
          >
            ✕
          </button>
        </div>

        <div v-if="providerTabs.length > 1" class="ai-provider-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="ai-provider-tab"
            :class="{ active: activeProviderKey === 'all' }"
            :aria-selected="activeProviderKey === 'all'"
            @click="activeProviderKey = 'all'"
          >
            {{ $t('viewer.ai.allProviders') }}
            <span class="ai-provider-tab-count">{{ models.length }}</span>
          </button>
          <button
            v-for="tab in providerTabs"
            :key="tab.key"
            type="button"
            role="tab"
            class="ai-provider-tab"
            :class="{ active: activeProviderKey === tab.key }"
            :aria-selected="activeProviderKey === tab.key"
            @click="activeProviderKey = tab.key"
          >
            <span class="ai-provider-dot" :style="{ backgroundColor: tab.color }" aria-hidden="true" />
            <span>{{ tab.label }}</span>
          </button>
        </div>

        <div v-if="groupedModels.length > 0" class="ai-model-list" role="listbox">
          <div v-for="group in groupedModels" :key="group.key" class="ai-model-group">
            <div v-if="activeProviderKey === 'all' && providerTabs.length > 1" class="ai-model-group-header">
              <span class="ai-provider-dot" :style="{ backgroundColor: group.color }" aria-hidden="true" />
              <span>{{ group.label }}</span>
            </div>
            <button
              v-for="item in group.models"
              :key="`${item.profileId}:${item.modelId}`"
              type="button"
              role="option"
              class="ai-model-option"
              :class="{ selected: isSelected(item) }"
              :aria-selected="isSelected(item)"
              @click="selectModel(item)"
            >
              <div class="ai-model-option-main">
                <div class="ai-model-option-top">
                  <span class="ai-model-option-name">{{ item.modelName }}</span>
                  <span v-if="item.isDefault" class="ai-tag ai-tag-default">
                    {{ $t('viewer.ai.defaultTag') }}
                  </span>
                </div>
                <div class="ai-model-option-sub">
                  <span v-if="item.modelId !== item.modelName" class="ai-model-option-id">
                    {{ item.modelId }}
                  </span>
                  <span v-if="item.supportsReasoning" class="ai-tag ai-tag-reasoning">
                    {{ $t('viewer.ai.reasoningTag') }}
                  </span>
                  <span v-if="item.supportsVision" class="ai-tag ai-tag-vision">
                    {{ $t('viewer.ai.visionTag') }}
                  </span>
                  <span v-if="formatContextWindow(item.contextWindow)" class="ai-tag ai-tag-ctx">
                    {{ formatContextWindow(item.contextWindow) }}
                  </span>
                </div>
              </div>
              <span v-if="isSelected(item)" class="ai-model-check" aria-hidden="true">✓</span>
            </button>
          </div>
        </div>

        <div v-else class="ai-popover-empty">
          <p>{{ $t('viewer.ai.noMatchingModels') }}</p>
          <button type="button" class="ai-popover-clear-btn" @click="searchQuery = ''; activeProviderKey = 'all'">
            {{ $t('viewer.ai.clearSearch') }}
          </button>
        </div>
      </template>

      <div v-else class="ai-popover-empty">
        <strong>{{ $t('viewer.ai.noModelsTitle') }}</strong>
        <p>{{ $t('viewer.ai.noModelsHint') }}</p>
        <a href="/admin/llm-settings" class="ai-config-link">
          {{ $t('viewer.ai.configureModelsLink') }} →
        </a>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ai-model-selector {
  position: static;
  min-width: 0;
}

.ai-model-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 230px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
  font-weight: 500;
  transition:
    border-color 140ms ease,
    background 140ms ease,
    box-shadow 140ms ease;
}

.ai-model-trigger:hover:not(:disabled),
.ai-model-trigger.is-open {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 6%, var(--color-surface));
}

.ai-model-trigger.has-reasoning {
  border-color: color-mix(in srgb, var(--color-semantic) 42%, var(--color-line));
}

.ai-model-trigger.is-empty {
  color: var(--color-muted);
}

.ai-model-trigger:disabled {
  cursor: default;
  opacity: 0.55;
}

.ai-provider-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex-shrink: 0;
}

.ai-provider-pill {
  flex-shrink: 0;
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 500;
}

.ai-model-trigger-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-reasoning-sparkle {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  color: var(--color-semantic);
}

.ai-trigger-chevron {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  color: var(--color-muted);
  transition: transform 150ms ease;
}

.ai-trigger-chevron.open {
  transform: rotate(180deg);
}

.ai-model-popover {
  position: absolute;
  bottom: calc(100% + 10px);
  left: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  width: min(390px, 100%);
  max-height: min(350px, 48vh);
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.ai-popover-search {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-surface);
}

.ai-search-icon {
  flex-shrink: 0;
  color: var(--color-muted);
}

.ai-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  font-size: 12px;
  outline: none;
}

.ai-search-input::placeholder {
  color: var(--color-muted);
}

.ai-search-clear {
  border: 0;
  padding: 2px 4px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1;
}

.ai-search-clear:hover {
  color: var(--color-ink);
}

.ai-provider-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-wash);
  overflow-x: auto;
  scrollbar-width: none;
}

.ai-provider-tabs::-webkit-scrollbar {
  display: none;
}

.ai-provider-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  height: 24px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    background 130ms ease,
    color 130ms ease,
    border-color 130ms ease;
}

.ai-provider-tab:hover {
  background: var(--color-surface);
  color: var(--color-ink);
}

.ai-provider-tab.active {
  border-color: color-mix(in srgb, var(--color-accent) 30%, var(--color-line));
  background: var(--color-surface);
  color: var(--color-accent);
  font-weight: 600;
}

.ai-provider-tab-count {
  font-family: var(--font-family-mono);
  font-size: 10px;
  opacity: 0.75;
}

.ai-model-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}

.ai-model-group + .ai-model-group {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--color-line);
}

.ai-model-group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.ai-model-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--color-ink);
  text-align: left;
  transition:
    background 120ms ease,
    border-color 120ms ease;
}

.ai-model-option:hover {
  background: var(--color-surface-subtle);
}

.ai-model-option.selected {
  border-color: color-mix(in srgb, var(--color-accent) 35%, transparent);
  background: var(--color-accent-soft);
}

.ai-model-option-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.ai-model-option-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ai-model-option-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
}

.ai-model-option-sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.ai-model-option-id {
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
}

.ai-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  line-height: 1.35;
}

.ai-tag-default {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}

.ai-tag-reasoning {
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
}

.ai-tag-vision {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.ai-tag-ctx {
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
}

.ai-model-check {
  flex-shrink: 0;
  color: var(--color-accent);
  font-size: 13px;
  font-weight: 700;
}

.ai-popover-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 20px 16px;
  text-align: center;
  color: var(--color-muted);
  font-size: 11.5px;
}

.ai-popover-empty strong {
  color: var(--color-ink);
  font-size: 12.5px;
}

.ai-config-link {
  margin-top: 4px;
  display: inline-flex;
  align-items: center;
  padding: 5px 11px;
  border-radius: 7px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 11.5px;
  font-weight: 600;
  text-decoration: none;
}

.ai-config-link:hover {
  background: var(--color-accent-h);
}

.ai-popover-clear-btn {
  margin-top: 2px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  padding: 4px 10px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11px;
}

@media (max-width: 520px) {
  .ai-model-trigger {
    max-width: 170px;
  }
  .ai-provider-pill {
    display: none;
  }
}
</style>
