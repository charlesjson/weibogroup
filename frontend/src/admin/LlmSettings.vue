<script setup lang="ts">
import { onMounted, ref, watch, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  getLlmSettings,
  updateLlmSettings,
  LLM_PROVIDERS,
  type LlmProvider,
  type LlmSettingsResponse,
} from '../api/llmSettings';
import { localizedError } from '../utils/api';

const { t } = useI18n({ useScope: 'global' });
const settings: Ref<LlmSettingsResponse | null> = ref<LlmSettingsResponse | null>(null);
const provider: Ref<LlmProvider> = ref<LlmProvider>('openai');
const enabled: Ref<boolean> = ref<boolean>(false);
const baseUrl: Ref<string> = ref<string>('');
const model: Ref<string> = ref<string>('');
const apiKey: Ref<string> = ref<string>('');
const loading: Ref<boolean> = ref<boolean>(true);
const saving: Ref<boolean> = ref<boolean>(false);
const errorMessage: Ref<string> = ref<string>('');
const feedback: Ref<string> = ref<string>('');

const providerLabels: Readonly<Record<LlmProvider, string>> = {
  openai: 'OpenAI', deepseek: 'DeepSeek', volcengine: '火山 Ark', custom: 'Custom',
};

function applyProviderProfile(nextProvider: LlmProvider): void {
  const profile = settings.value?.profiles[nextProvider];
  if (!profile) return;
  baseUrl.value = profile.baseUrl;
  model.value = profile.model;
  apiKey.value = '';
}

watch(provider, (nextProvider: LlmProvider): void => { applyProviderProfile(nextProvider); });

async function load(): Promise<void> {
  loading.value = true;
  errorMessage.value = '';
  try {
    const response: LlmSettingsResponse = await getLlmSettings();
    settings.value = response;
    enabled.value = response.enabled;
    provider.value = response.provider;
    baseUrl.value = response.baseUrl;
    model.value = response.model;
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.loadFailed');
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  saving.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const response: LlmSettingsResponse = await updateLlmSettings({
      enabled: enabled.value,
      provider: provider.value,
      baseUrl: baseUrl.value.trim(),
      model: model.value.trim(),
      ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}),
    });
    settings.value = response;
    enabled.value = response.enabled;
    provider.value = response.provider;
    baseUrl.value = response.baseUrl;
    model.value = response.model;
    apiKey.value = '';
    feedback.value = t('admin.ui.llmSettings.saved');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

function currentKeyConfigured(): boolean {
  return settings.value?.profiles[provider.value].apiKeyConfigured === true;
}

onMounted((): void => { void load(); });
</script>

<template>
  <section class="llm-settings-panel">
    <header class="llm-settings-header">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.llmSettings.kicker') }}</div>
        <h2>{{ $t('admin.ui.llmSettings.title') }}</h2>
        <p>{{ $t('admin.ui.llmSettings.description') }}</p>
      </div>
      <span class="llm-live-badge">{{ $t('admin.ui.llmSettings.liveBadge') }}</span>
    </header>

    <div v-if="loading" class="llm-state">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMessage" class="llm-state error">{{ errorMessage }}</div>
    <form v-else class="llm-form" @submit.prevent="save">
      <label class="llm-toggle">
        <input v-model="enabled" type="checkbox" />
        <span>{{ enabled ? $t('admin.ui.llmSettings.enabled') : $t('admin.ui.llmSettings.disabled') }}</span>
      </label>

      <label class="llm-field">
        <span>{{ $t('admin.ui.llmSettings.provider') }}</span>
        <select v-model="provider">
          <option v-for="item in LLM_PROVIDERS" :key="item" :value="item">{{ providerLabels[item] }}</option>
        </select>
      </label>
      <label class="llm-field">
        <span>{{ $t('admin.ui.llmSettings.baseUrl') }}</span>
        <input v-model="baseUrl" type="url" autocomplete="off" spellcheck="false" />
      </label>
      <label class="llm-field">
        <span>{{ $t('admin.ui.llmSettings.model') }}</span>
        <input v-model="model" type="text" autocomplete="off" spellcheck="false" />
      </label>
      <label class="llm-field">
        <span>{{ $t('admin.ui.llmSettings.apiKey') }}</span>
        <input v-model="apiKey" type="password" autocomplete="new-password" :placeholder="currentKeyConfigured() ? $t('admin.ui.llmSettings.keyConfigured') : ''" />
      </label>
      <p class="llm-help">{{ $t('admin.ui.llmSettings.keyHelp') }}</p>
      <div v-if="feedback" class="llm-feedback">{{ feedback }}</div>
      <button class="llm-save" type="submit" :disabled="saving">
        {{ saving ? $t('admin.ui.llmSettings.saving') : $t('admin.ui.llmSettings.save') }}
      </button>
    </form>
  </section>
</template>

<style scoped>
.llm-settings-panel {
  display: grid;
  gap: 22px;
  min-height: 100%;
  padding: clamp(20px, 4vw, 46px);
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
}
.llm-settings-header { display: flex; justify-content: space-between; gap: 20px; align-items: flex-start; }
.llm-settings-header h2 { margin: 4px 0 6px; font-size: 22px; }
.llm-settings-header p, .llm-help { max-width: 650px; color: var(--color-muted); font-size: 12px; line-height: 1.6; }
.llm-live-badge { padding: 5px 8px; border: 1px solid var(--color-accent); border-radius: 5px; color: var(--color-accent); font-size: 10px; white-space: nowrap; }
.llm-form { display: grid; gap: 15px; max-width: 760px; }
.llm-field { display: grid; gap: 6px; color: var(--color-muted); font-size: 11px; }
.llm-field input, .llm-field select { width: 100%; padding: 10px 11px; border: 1px solid var(--color-line); border-radius: 5px; background: var(--color-surface); color: var(--color-ink); font: inherit; }
.llm-toggle { display: flex; align-items: center; gap: 8px; color: var(--color-ink); font-size: 12px; }
.llm-help { margin: -5px 0 0; }
.llm-save { justify-self: start; padding: 10px 18px; border: 0; border-radius: 5px; background: var(--color-accent); color: white; font-size: 12px; cursor: pointer; }
.llm-save:disabled { opacity: .55; cursor: wait; }
.llm-state { color: var(--color-muted); font-size: 12px; }
.llm-state.error { color: var(--color-danger); }
.llm-feedback { color: var(--color-accent); font-size: 11px; }
</style>
