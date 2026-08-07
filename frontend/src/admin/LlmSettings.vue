<script setup lang="ts">
import { onMounted, ref, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  activateLlmSavedProfile,
  createLlmSavedProfile,
  deleteLlmSavedProfile,
  getLlmSettings,
  listLlmModels,
  LLM_PROVIDERS,
  testLlmConnection,
  updateLlmSettings,
  type LlmProvider,
  type LlmSavedProfile,
  type LlmSettingsResponse,
} from '../api/llmSettings';
import { localizedError } from '../utils/api';

const { t } = useI18n({ useScope: 'global' });
const settings: Ref<LlmSettingsResponse | null> = ref<LlmSettingsResponse | null>(null);
const name: Ref<string> = ref<string>('');
const provider: Ref<LlmProvider> = ref<LlmProvider>('openai');
const enabled: Ref<boolean> = ref<boolean>(false);
const baseUrl: Ref<string> = ref<string>('');
const model: Ref<string> = ref<string>('');
const apiKey: Ref<string> = ref<string>('');
const apiKeyHint: Ref<string | null> = ref<string | null>(null);
const selectedProfileId: Ref<string | null> = ref<string | null>(null);
const activateAfterSave: Ref<boolean> = ref<boolean>(true);
const modelOptions: Ref<string[]> = ref<string[]>([]);
const loading: Ref<boolean> = ref<boolean>(true);
const saving: Ref<boolean> = ref<boolean>(false);
const testing: Ref<boolean> = ref<boolean>(false);
const loadingModels: Ref<boolean> = ref<boolean>(false);
const errorMessage: Ref<string> = ref<string>('');
const feedback: Ref<string> = ref<string>('');

const providerLabels: Readonly<Record<LlmProvider, string>> = {
  openai: 'OpenAI', deepseek: 'DeepSeek', volcengine: '火山 Ark', opencodego: 'OpenCode Go', custom: 'Custom',
};

function maskApiKey(value: string): string {
  if (value.length <= 8) return `${value.slice(0, 2)}…${value.slice(-2)}`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function applySettings(response: LlmSettingsResponse, syncForm = true): void {
  settings.value = response;
  enabled.value = response.enabled;
  if (!syncForm) return;
  const activeProfile: LlmSavedProfile | undefined = response.savedProfiles.find(
    (profile: LlmSavedProfile): boolean => profile.isActive,
  );
  const currentProfile = activeProfile ?? response.profiles[response.provider];
  selectedProfileId.value = activeProfile?.id ?? null;
  name.value = activeProfile?.name ?? '';
  provider.value = activeProfile?.provider ?? response.provider;
  baseUrl.value = activeProfile?.baseUrl ?? response.baseUrl;
  model.value = activeProfile?.model ?? response.model;
  apiKey.value = '';
  apiKeyHint.value = activeProfile?.apiKeyHint ?? currentProfile.apiKeyHint;
  modelOptions.value = [];
}

function applyProviderPreset(nextProvider: LlmProvider): void {
  const profile = settings.value?.profiles[nextProvider];
  if (!profile) return;
  const editingProfileId: string | null = selectedProfileId.value;
  baseUrl.value = profile.baseUrl;
  model.value = profile.model;
  apiKey.value = '';
  if (!editingProfileId) {
    selectedProfileId.value = settings.value?.savedProfiles.find(
      (savedProfile: LlmSavedProfile): boolean => savedProfile.provider === nextProvider && savedProfile.isActive,
    )?.id ?? null;
  }
  const selectedProfile: LlmSavedProfile | undefined = settings.value?.savedProfiles.find(
    (savedProfile: LlmSavedProfile): boolean => savedProfile.id === selectedProfileId.value,
  );
  apiKeyHint.value = selectedProfile?.baseUrl === profile.baseUrl
    ? selectedProfile.apiKeyHint
    : profile.apiKeyHint;
  modelOptions.value = [];
}

function selectSavedProfile(profile: LlmSavedProfile): void {
  name.value = profile.name;
  provider.value = profile.provider;
  baseUrl.value = profile.baseUrl;
  model.value = profile.model;
  apiKey.value = '';
  selectedProfileId.value = profile.id;
  apiKeyHint.value = profile.apiKeyHint;
  modelOptions.value = [];
  feedback.value = profile.apiKeyConfigured
    ? t('admin.ui.llmSettings.keyConfigured')
    : '';
}

async function load(): Promise<void> {
  loading.value = true;
  errorMessage.value = '';
  try {
    const response: LlmSettingsResponse = await getLlmSettings();
    applySettings(response);
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.loadFailed');
  } finally {
    loading.value = false;
  }
}

async function saveEnabled(): Promise<void> {
  errorMessage.value = '';
  try {
    applySettings(await updateLlmSettings({ enabled: enabled.value }), false);
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  }
}

async function saveProfile(): Promise<void> {
  saving.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const enteredApiKey: string = apiKey.value.trim();
    const response: LlmSettingsResponse = await createLlmSavedProfile({
      name: name.value.trim(),
      provider: provider.value,
      baseUrl: baseUrl.value.trim(),
      model: model.value.trim(),
      ...(enteredApiKey ? { apiKey: enteredApiKey } : {}),
      ...(selectedProfileId.value ? { profileId: selectedProfileId.value } : {}),
      activate: activateAfterSave.value,
    });
    applySettings(response, false);
    apiKey.value = '';
    const savedProfile: LlmSavedProfile | undefined = response.savedProfiles.find(
      (profile: LlmSavedProfile): boolean => profile.name === name.value.trim()
        && profile.provider === provider.value
        && profile.model === model.value.trim(),
    );
    apiKeyHint.value = savedProfile?.apiKeyHint ?? (enteredApiKey ? maskApiKey(enteredApiKey) : apiKeyHint.value);
    if (savedProfile) selectedProfileId.value = savedProfile.id;
    feedback.value = t('admin.ui.llmSettings.profileSaved');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

async function activateProfile(id: string): Promise<void> {
  saving.value = true;
  errorMessage.value = '';
  try {
    applySettings(await activateLlmSavedProfile(id));
    feedback.value = t('admin.ui.llmSettings.profileActivated');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

async function removeProfile(id: string): Promise<void> {
  saving.value = true;
  errorMessage.value = '';
  try {
    applySettings(await deleteLlmSavedProfile(id));
    feedback.value = t('admin.ui.llmSettings.profileDeleted');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

async function fetchModels(): Promise<void> {
  loadingModels.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    modelOptions.value = await listLlmModels({
      provider: provider.value,
      baseUrl: baseUrl.value.trim(),
      ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}),
      ...(selectedProfileId.value ? { profileId: selectedProfileId.value } : {}),
    });
    if (modelOptions.value.length === 1) model.value = modelOptions.value[0]!;
    feedback.value = t('admin.ui.llmSettings.modelsLoaded', { count: modelOptions.value.length });
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.modelsFailed');
  } finally {
    loadingModels.value = false;
  }
}

async function testConnection(): Promise<void> {
  testing.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    await testLlmConnection({
      provider: provider.value,
      baseUrl: baseUrl.value.trim(),
      ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}),
      ...(selectedProfileId.value ? { profileId: selectedProfileId.value } : {}),
      model: model.value.trim(),
    });
    feedback.value = t('admin.ui.llmSettings.connectionSucceeded');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.connectionFailed');
  } finally {
    testing.value = false;
  }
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
    <div v-else-if="errorMessage && !settings" class="llm-state error">{{ errorMessage }}</div>
    <template v-else>
      <label class="llm-toggle">
        <input v-model="enabled" type="checkbox" :disabled="saving" @change="saveEnabled" />
        <span>{{ enabled ? $t('admin.ui.llmSettings.enabled') : $t('admin.ui.llmSettings.disabled') }}</span>
      </label>

      <div class="llm-layout">
        <section class="saved-profiles">
          <div class="profile-list-header">
            <h3>{{ $t('admin.ui.llmSettings.savedProfiles') }}</h3>
            <span>{{ settings?.savedProfiles.length ?? 0 }}</span>
          </div>
          <p v-if="settings?.savedProfiles.length === 0" class="llm-help">{{ $t('admin.ui.llmSettings.noSavedProfiles') }}</p>
          <article v-for="profile in settings?.savedProfiles" :key="profile.id" class="saved-profile" :class="{ active: profile.isActive }">
            <button class="profile-main" type="button" :disabled="saving" @click="selectSavedProfile(profile)">
              <strong>{{ profile.name }}</strong>
              <span>{{ providerLabels[profile.provider] }} · {{ profile.model }}</span>
              <small>{{ profile.baseUrl }}</small>
            </button>
            <div class="profile-actions">
              <span v-if="profile.isActive" class="profile-active">{{ $t('admin.ui.llmSettings.active') }}</span>
              <button v-else type="button" :disabled="saving" @click="activateProfile(profile.id)">{{ $t('admin.ui.llmSettings.activate') }}</button>
              <button type="button" class="profile-delete" :disabled="saving" @click="removeProfile(profile.id)">{{ $t('common.delete') }}</button>
            </div>
          </article>
        </section>

        <form class="llm-form" @submit.prevent="saveProfile">
          <h3>{{ $t('admin.ui.llmSettings.newProfile') }}</h3>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.profileName') }}</span>
            <input v-model="name" type="text" maxlength="100" autocomplete="off" />
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.provider') }}</span>
            <select v-model="provider" @change="applyProviderPreset(provider)">
              <option v-for="item in LLM_PROVIDERS" :key="item" :value="item">{{ providerLabels[item] }}</option>
            </select>
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.baseUrl') }}</span>
            <input v-model="baseUrl" type="url" autocomplete="off" spellcheck="false" />
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.model') }}</span>
            <div class="llm-model-control">
              <input v-model="model" list="llm-model-options" type="text" autocomplete="off" spellcheck="false" />
              <select v-if="modelOptions.length > 0" v-model="model" :aria-label="$t('admin.ui.llmSettings.chooseFetchedModel')">
                <option value="">{{ $t('admin.ui.llmSettings.chooseFetchedModel') }}</option>
                <option v-for="option in modelOptions" :key="option" :value="option">{{ option }}</option>
              </select>
            </div>
            <datalist id="llm-model-options"><option v-for="option in modelOptions" :key="option" :value="option" /></datalist>
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.apiKey') }}</span>
            <input v-model="apiKey" type="password" autocomplete="new-password" :placeholder="apiKeyHint ? $t('admin.ui.llmSettings.keyStoredPlaceholder', { hint: apiKeyHint }) : $t('admin.ui.llmSettings.keyNeededForCheck')" />
          </label>
          <p v-if="apiKeyHint" class="llm-key-status" role="status">
            {{ $t('admin.ui.llmSettings.keyStored', { hint: apiKeyHint }) }}
          </p>
          <p class="llm-help">{{ $t('admin.ui.llmSettings.keyHelp') }}</p>
          <label class="llm-toggle">
            <input v-model="activateAfterSave" type="checkbox" />
            <span>{{ $t('admin.ui.llmSettings.activateAfterSave') }}</span>
          </label>
          <div class="llm-inline-actions">
            <button type="button" :disabled="loadingModels || testing || saving" @click="fetchModels">
              {{ loadingModels ? $t('admin.ui.llmSettings.modelsLoading') : $t('admin.ui.llmSettings.fetchModels') }}
            </button>
            <button type="button" :disabled="testing || loadingModels || saving" @click="testConnection">
              {{ testing ? $t('admin.ui.llmSettings.connectionTesting') : $t('admin.ui.llmSettings.testConnection') }}
            </button>
          </div>
          <div v-if="feedback" class="llm-feedback">{{ feedback }}</div>
          <div v-if="errorMessage" class="llm-state error">{{ errorMessage }}</div>
          <button class="llm-save" type="submit" :disabled="saving || testing || loadingModels">
            {{ saving ? $t('admin.ui.llmSettings.saving') : $t('admin.ui.llmSettings.saveProfile') }}
          </button>
        </form>
      </div>
    </template>
  </section>
</template>

<style scoped>
.llm-settings-panel { display: grid; gap: 22px; min-height: 100%; padding: clamp(20px, 4vw, 46px); border: 1px solid var(--color-line); border-radius: var(--radius-md); background: var(--color-panel); }
.llm-settings-header { display: flex; justify-content: space-between; gap: 20px; align-items: flex-start; }
.llm-settings-header h2, .llm-layout h3 { margin: 4px 0 6px; font-size: 22px; }
.llm-layout h3 { font-size: 14px; }
.llm-settings-header p, .llm-help { max-width: 650px; color: var(--color-muted); font-size: 12px; line-height: 1.6; }
.llm-live-badge { padding: 5px 8px; border: 1px solid var(--color-accent); border-radius: 5px; color: var(--color-accent); font-size: 10px; white-space: nowrap; }
.llm-toggle { display: flex; align-items: center; gap: 8px; color: var(--color-ink); font-size: 12px; }
.llm-layout { display: grid; grid-template-columns: minmax(260px, .8fr) minmax(0, 1.2fr); gap: 22px; align-items: start; }
.saved-profiles, .llm-form { display: grid; gap: 12px; padding: 16px; border: 1px solid var(--color-line); border-radius: 7px; }
.profile-list-header { display: flex; justify-content: space-between; align-items: center; }
.profile-list-header h3 { margin: 0; }
.profile-list-header span { color: var(--color-muted); font-size: 12px; }
.saved-profile { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; padding: 10px; border: 1px solid var(--color-line); border-radius: 5px; }
.saved-profile.active { border-color: var(--color-accent); }
.profile-main { display: grid; gap: 2px; min-width: 0; padding: 0; border: 0; background: transparent; color: var(--color-ink); text-align: left; cursor: pointer; }
.profile-main span, .profile-main small { overflow: hidden; color: var(--color-muted); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.profile-actions { display: grid; align-content: start; gap: 6px; }
.profile-actions button, .llm-inline-actions button { padding: 5px 7px; border: 1px solid var(--color-line); border-radius: 4px; background: var(--color-surface); color: var(--color-ink); font-size: 11px; cursor: pointer; }
.profile-active { color: var(--color-accent); font-size: 11px; }
.profile-actions .profile-delete { color: var(--color-danger); }
.llm-form { max-width: 760px; }
.llm-field { display: grid; gap: 6px; color: var(--color-muted); font-size: 11px; }
.llm-field input, .llm-field select { width: 100%; padding: 10px 11px; border: 1px solid var(--color-line); border-radius: 5px; background: var(--color-surface); color: var(--color-ink); font: inherit; }
.llm-model-control { display: grid; gap: 6px; }
.llm-model-control select { color: var(--color-ink); }
.llm-help { margin: -5px 0 0; }
.llm-key-status { margin: -5px 0 0; color: var(--color-accent); font-family: var(--font-family-mono); font-size: 10px; }
.llm-inline-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.llm-save { justify-self: start; padding: 10px 18px; border: 0; border-radius: 5px; background: var(--color-accent); color: white; font-size: 12px; cursor: pointer; }
button:disabled { opacity: .55; cursor: wait; }
.llm-state { color: var(--color-muted); font-size: 12px; }
.llm-state.error { color: var(--color-danger); }
.llm-feedback { color: var(--color-accent); font-size: 11px; }
@media (max-width: 780px) { .llm-layout { grid-template-columns: 1fr; } }
</style>
