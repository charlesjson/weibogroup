<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import type { LlmModelConfig } from '../../api/llmSettings';
import { formatContextWindow } from './helpers';

const props = defineProps<{
  open: boolean;
  providerName: string;
  loading: boolean;
  error: string;
  models: LlmModelConfig[];
  existingModelIds: string[];
  saving: boolean;
}>();

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'refetch'): void;
  (event: 'add', selected: LlmModelConfig[]): void;
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const searchQuery = ref<string>('');
const hideAdded = ref<boolean>(false);
const selectedIds = ref<Set<string>>(new Set<string>());

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      searchQuery.value = '';
      hideAdded.value = false;
      selectedIds.value = new Set<string>();
    }
  },
);

const existingSet = computed<Set<string>>(
  () => new Set<string>(props.existingModelIds.map((id) => id.toLowerCase())),
);

function isAlreadyAdded(id: string): boolean {
  return existingSet.value.has(id.toLowerCase());
}

const filteredModels = computed<LlmModelConfig[]>(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.models.filter((item) => {
    if (hideAdded.value && isAlreadyAdded(item.id)) return false;
    if (!q) return true;
    return `${item.id} ${item.name ?? ''}`.toLowerCase().includes(q);
  });
});

const selectableVisible = computed<LlmModelConfig[]>(() =>
  filteredModels.value.filter((item) => !isAlreadyAdded(item.id)),
);

const selectedCount = computed<number>(() => selectedIds.value.size);

function toggleModel(id: string): void {
  if (isAlreadyAdded(id)) return;
  const next = new Set<string>(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

function selectAllVisible(): void {
  const next = new Set<string>(selectedIds.value);
  for (const item of selectableVisible.value) {
    next.add(item.id);
  }
  selectedIds.value = next;
}

function clearSelection(): void {
  selectedIds.value = new Set<string>();
}

function confirmAdd(): void {
  const chosen = props.models.filter((item) => selectedIds.value.has(item.id));
  if (chosen.length === 0) return;
  emit('add', chosen);
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="$t('admin.ui.llmSettings.modelFetchTitle', { name: providerName })"
    width="min(680px, 96vw)"
    @close="emit('close')"
  >
    <div class="fetch-body">
      <div class="fetch-toolbar">
        <div class="fetch-search-wrap">
          <svg class="fetch-search-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <circle cx="9" cy="9" r="6" stroke="currentColor" stroke-width="1.6" />
            <path d="M13.5 13.5L17 17" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
          </svg>
          <input
            v-model="searchQuery"
            type="search"
            class="fetch-search-input"
            :placeholder="$t('admin.ui.llmSettings.searchFetchedModels')"
          />
        </div>

        <label class="fetch-check-inline">
          <input v-model="hideAdded" type="checkbox" />
          <span>{{ $t('admin.ui.llmSettings.hideAddedModels') }}</span>
        </label>

        <div class="fetch-toolbar-actions">
          <button
            type="button"
            class="mini-btn"
            :disabled="loading || selectableVisible.length === 0"
            @click="selectAllVisible"
          >
            {{ $t('admin.ui.llmSettings.selectAllVisible') }}
          </button>
          <button
            type="button"
            class="mini-btn"
            :disabled="loading || selectedCount === 0"
            @click="clearSelection"
          >
            {{ $t('admin.ui.llmSettings.clearSelection') }}
          </button>
          <button type="button" class="mini-btn" :disabled="loading" @click="emit('refetch')">
            {{ $t('admin.ui.llmSettings.refetchModels') }}
          </button>
        </div>
      </div>

      <div v-if="loading" class="fetch-state">
        <div class="fetch-skeleton-list">
          <div v-for="idx in 5" :key="idx" class="wg-skeleton fetch-skeleton-row" />
        </div>
        <p>{{ $t('admin.ui.llmSettings.fetchingRemoteModels') }}</p>
      </div>

      <div v-else-if="error" class="fetch-alert error" role="alert">{{ error }}</div>

      <div v-else-if="models.length === 0" class="fetch-empty">
        {{ $t('admin.ui.llmSettings.noFetchedModels') }}
      </div>

      <div v-else-if="filteredModels.length === 0" class="fetch-empty">
        {{ $t('admin.ui.llmSettings.noMatchingFetchedModels') }}
      </div>

      <div v-else class="fetch-list">
        <label
          v-for="item in filteredModels"
          :key="item.id"
          class="fetch-row"
          :class="{
            selected: selectedIds.has(item.id),
            added: isAlreadyAdded(item.id),
          }"
        >
          <input
            type="checkbox"
            :checked="selectedIds.has(item.id) || isAlreadyAdded(item.id)"
            :disabled="isAlreadyAdded(item.id)"
            @change="toggleModel(item.id)"
          />
          <div class="fetch-row-main">
            <div class="fetch-row-title">
              <strong v-if="item.name && item.name !== item.id">{{ item.name }}</strong>
              <code>{{ item.id }}</code>
            </div>
            <div class="fetch-row-badges">
              <span v-if="isAlreadyAdded(item.id)" class="pill ok">
                {{ $t('admin.ui.llmSettings.alreadyAdded') }}
              </span>
              <span v-if="item.supportsReasoning" class="pill semantic">
                {{ $t('admin.ui.llmSettings.capabilityReasoning') }}
              </span>
              <span v-if="item.supportsVision" class="pill accent">
                {{ $t('admin.ui.llmSettings.capabilityVision') }}
              </span>
              <span v-if="item.contextWindow" class="pill subtle">
                {{ formatContextWindow(item.contextWindow) }}
              </span>
            </div>
          </div>
        </label>
      </div>
    </div>

    <template #footer>
      <span v-if="!loading && models.length > 0" class="fetch-summary">
        {{
          $t('admin.ui.llmSettings.fetchedSummary', {
            total: models.length,
            selected: selectedCount,
          })
        }}
      </span>
      <div class="fetch-footer-btns">
        <button type="button" class="btn secondary" :disabled="saving" @click="emit('close')">
          {{ $t('admin.ui.llmSettings.cancel') }}
        </button>
        <button
          type="button"
          class="btn primary"
          :disabled="saving || loading || selectedCount === 0"
          @click="confirmAdd"
        >
          {{
            saving
              ? $t('admin.ui.llmSettings.saving')
              : $t('admin.ui.llmSettings.addSelectedModels', { count: selectedCount })
          }}
        </button>
      </div>
    </template>
  </ModalDialog>
</template>

<style scoped>
.fetch-body {
  display: grid;
  gap: 12px;
}

.fetch-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.fetch-search-wrap {
  position: relative;
  flex: 1 1 200px;
  min-width: 180px;
}

.fetch-search-icon {
  position: absolute;
  left: 10px;
  top: 50%;
  width: 15px;
  height: 15px;
  transform: translateY(-50%);
  color: var(--color-muted);
  pointer-events: none;
}

.fetch-search-input {
  width: 100%;
  padding: 7px 10px 7px 32px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12.5px;
}

.fetch-check-inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--color-muted);
  white-space: nowrap;
  cursor: pointer;
}

.fetch-toolbar-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.mini-btn {
  padding: 5px 9px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
}

.mini-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.mini-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.fetch-state {
  display: grid;
  gap: 12px;
  padding: 8px 0;
  color: var(--color-muted);
  font-size: 12.5px;
  text-align: center;
}

.fetch-skeleton-list {
  display: grid;
  gap: 8px;
}

.fetch-skeleton-row {
  height: 40px;
  border-radius: 8px;
}

.fetch-alert.error {
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--color-danger) 35%, var(--color-line));
  border-radius: 9px;
  background: color-mix(in srgb, var(--color-danger) 9%, var(--color-surface));
  color: var(--color-danger);
  font-size: 12.5px;
}

.fetch-empty {
  padding: 36px 16px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
  border: 1px dashed var(--color-line);
  border-radius: 10px;
}

.fetch-list {
  display: grid;
  gap: 6px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 2px;
}

.fetch-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border: 1px solid var(--color-line);
  border-radius: 9px;
  background: var(--color-surface);
  cursor: pointer;
  transition:
    border-color 0.14s,
    background 0.14s;
}

.fetch-row:hover:not(.added) {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
}

.fetch-row.selected {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent-soft) 50%, var(--color-surface));
}

.fetch-row.added {
  opacity: 0.65;
  cursor: default;
  background: var(--color-wash);
}

.fetch-row-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.fetch-row-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.fetch-row-title strong {
  font-size: 13px;
  color: var(--color-ink);
}

.fetch-row-title code {
  font-family: var(--font-family-mono);
  font-size: 12px;
  color: var(--color-ink);
  word-break: break-all;
}

.fetch-row-title strong + code {
  color: var(--color-muted);
  font-size: 11px;
}

.fetch-row-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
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

.fetch-summary {
  margin-right: auto;
  font-size: 12px;
  color: var(--color-muted);
}

.fetch-footer-btns {
  display: flex;
  gap: 8px;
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
</style>
