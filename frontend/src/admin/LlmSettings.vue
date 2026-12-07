<script setup lang="ts">
import { onMounted, onUnmounted, ref, type Ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import {
  activateLlmSavedProfile,
  createLlmSavedProfile,
  deleteLlmSavedProfile,
  getLlmSettings,
  listLlmModels,
  LLM_PROVIDERS,
  LLM_PROTOCOLS,
  testLlmConnection,
  updateLlmSettings,
  type LlmProvider,
  type LlmTransportProtocol,
  type LlmSavedProfile,
  type LlmSettingsResponse,
  type LlmProfileResponse,
} from '../api/llmSettings';
import { localizedError } from '../utils/api';
import { requestConfirm } from './confirm-dialog';

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const settings: Ref<LlmSettingsResponse | null> = ref<LlmSettingsResponse | null>(null);
const name: Ref<string> = ref<string>('');
const provider: Ref<LlmProvider> = ref<LlmProvider>('openai');
const protocol: Ref<LlmTransportProtocol> = ref<LlmTransportProtocol>('responses');
const enabled: Ref<boolean> = ref<boolean>(false);
const baseUrl: Ref<string> = ref<string>('');
const model: Ref<string> = ref<string>('');
const apiKey: Ref<string> = ref<string>('');
const apiKeyHint: Ref<string | null> = ref<string | null>(null);
const editingProfileId: Ref<string | null> = ref<string | null>(null);
const formVisible: Ref<boolean> = ref<boolean>(false);
const activateAfterSave: Ref<boolean> = ref<boolean>(true);
const modelOptions: Ref<string[]> = ref<string[]>([]);
const loading: Ref<boolean> = ref<boolean>(true);
const saving: Ref<boolean> = ref<boolean>(false);
const testing: Ref<boolean> = ref<boolean>(false);
const loadingModels: Ref<boolean> = ref<boolean>(false);
const errorMessage: Ref<string> = ref<string>('');
const feedback: Ref<string> = ref<string>('');

const providerLabels: Readonly<Record<LlmProvider, string>> = {
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  volcengine: '火山 Ark',
  opencodego: 'OpenCode Go',
  custom: 'Custom',
};
const protocolLabels: Readonly<Record<LlmTransportProtocol, string>> = {
  'chat-completions': 'Chat Completions',
  responses: 'Responses',
  'anthropic-messages': 'Anthropic Messages',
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
  const currentProfile: LlmProfileResponse = activeProfile ?? response.profiles[response.provider];
  editingProfileId.value = null;
  name.value = activeProfile?.name ?? '';
  provider.value = activeProfile?.provider ?? response.provider;
  protocol.value = activeProfile?.protocol ?? response.protocol;
  baseUrl.value = activeProfile?.baseUrl ?? response.baseUrl;
  model.value = activeProfile?.model ?? response.model;
  apiKey.value = '';
  apiKeyHint.value = activeProfile?.apiKeyHint ?? currentProfile.apiKeyHint;
  modelOptions.value = [];
}

function applyProviderPreset(nextProvider: LlmProvider): void {
  const profile: LlmProfileResponse | undefined = settings.value?.profiles[nextProvider];
  if (!profile) return;
  baseUrl.value = profile.baseUrl;
  model.value = profile.model;
  protocol.value = profile.protocol;
  apiKey.value = '';
  const editingProfile: LlmSavedProfile | undefined = settings.value?.savedProfiles.find(
    (savedProfile: LlmSavedProfile): boolean => savedProfile.id === editingProfileId.value,
  );
  apiKeyHint.value =
    editingProfile?.provider === nextProvider && editingProfile.baseUrl === profile.baseUrl
      ? editingProfile.apiKeyHint
      : profile.apiKeyHint;
  modelOptions.value = [];
}

function beginAdd(): void {
  formVisible.value = true;
  editingProfileId.value = null;
  name.value = '';
  provider.value = settings.value?.provider ?? 'openai';
  baseUrl.value = '';
  model.value = '';
  apiKey.value = '';
  apiKeyHint.value = null;
  modelOptions.value = [];
  errorMessage.value = '';
  feedback.value = '';
  applyProviderPreset(provider.value);
}

function beginEdit(profile: LlmSavedProfile): void {
  formVisible.value = true;
  editingProfileId.value = profile.id;
  name.value = profile.name;
  provider.value = profile.provider;
  protocol.value = profile.protocol;
  baseUrl.value = profile.baseUrl;
  model.value = profile.model;
  apiKey.value = '';
  apiKeyHint.value = profile.apiKeyHint;
  modelOptions.value = [];
  errorMessage.value = '';
  feedback.value = profile.apiKeyConfigured ? t('admin.ui.llmSettings.keyConfigured') : '';
}

function cancelForm(): void {
  formVisible.value = false;
  editingProfileId.value = null;
  modelOptions.value = [];
  errorMessage.value = '';
  feedback.value = '';
}

let loadRevision = 0;

async function load(): Promise<void> {
  const revision = ++loadRevision;
  loading.value = true;
  errorMessage.value = '';
  try {
    const response: LlmSettingsResponse = await getLlmSettings();
    if (revision !== loadRevision) return;
    applySettings(response);
  } catch (error: unknown) {
    if (revision !== loadRevision) return;
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.loadFailed');
  } finally {
    if (revision === loadRevision) loading.value = false;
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
    const submittedName: string = name.value.trim();
    const submittedProvider: LlmProvider = provider.value;
    const submittedProtocol: LlmTransportProtocol = protocol.value;
    const submittedModel: string = model.value.trim();
    const savedProfileId: string | null = editingProfileId.value;
    const response: LlmSettingsResponse = await createLlmSavedProfile({
      name: submittedName,
      provider: submittedProvider,
      protocol: submittedProtocol,
      baseUrl: baseUrl.value.trim(),
      model: submittedModel,
      ...(enteredApiKey ? { apiKey: enteredApiKey } : {}),
      ...(savedProfileId ? { profileId: savedProfileId } : {}),
      activate: activateAfterSave.value,
    });
    applySettings(response, false);
    const savedProfile: LlmSavedProfile | undefined = savedProfileId
      ? response.savedProfiles.find((profile: LlmSavedProfile): boolean => profile.id === savedProfileId)
      : response.savedProfiles.find(
          (profile: LlmSavedProfile): boolean =>
            profile.name === submittedName &&
            profile.provider === submittedProvider &&
            profile.model === submittedModel,
        );
    apiKey.value = '';
    apiKeyHint.value =
      savedProfile?.apiKeyHint ?? (enteredApiKey ? maskApiKey(enteredApiKey) : apiKeyHint.value);
    formVisible.value = false;
    editingProfileId.value = null;
    modelOptions.value = [];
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
    applySettings(await activateLlmSavedProfile(id), false);
    feedback.value = t('admin.ui.llmSettings.profileActivated');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

async function removeProfile(id: string, profileName: string): Promise<void> {
  if (!(await requestConfirm(t('admin.ui.llmSettings.confirmDeleteProfile', { name: profileName })))) return;
  saving.value = true;
  errorMessage.value = '';
  try {
    applySettings(await deleteLlmSavedProfile(id), false);
    if (editingProfileId.value === id) cancelForm();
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
      protocol: protocol.value,
      baseUrl: baseUrl.value.trim(),
      ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}),
      ...(editingProfileId.value ? { profileId: editingProfileId.value } : {}),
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
      protocol: protocol.value,
      baseUrl: baseUrl.value.trim(),
      ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}),
      ...(editingProfileId.value ? { profileId: editingProfileId.value } : {}),
      model: model.value.trim(),
    });
    feedback.value = t('admin.ui.llmSettings.connectionSucceeded');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.connectionFailed');
  } finally {
    testing.value = false;
  }
}

onMounted((): void => {
  void load();
});

onUnmounted((): void => {
  loadRevision += 1;
});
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
      <div v-if="feedback" class="llm-feedback" role="status">{{ feedback }}</div>
      <div v-if="errorMessage" class="llm-state error">{{ errorMessage }}</div>

      <div class="llm-layout" :class="{ 'form-open': formVisible }">
        <section class="saved-profiles">
          <div class="profile-list-header">
            <h3>{{ $t('admin.ui.llmSettings.savedProfiles') }}</h3>
            <span>{{ settings?.savedProfiles.length ?? 0 }}</span>
          </div>
          <p v-if="settings?.savedProfiles.length === 0" class="llm-help">
            {{ $t('admin.ui.llmSettings.noSavedProfiles') }}
          </p>
          <article
            v-for="profile in settings?.savedProfiles"
            :key="profile.id"
            class="saved-profile"
            :class="{ active: profile.isActive }"
          >
            <div class="profile-mark" aria-hidden="true">
              {{ providerLabels[profile.provider].slice(0, 1) }}
            </div>
            <div class="profile-main">
              <div class="profile-heading">
                <strong>{{ profile.name }}</strong>
                <span v-if="profile.isActive" class="profile-active">{{
                  $t('admin.ui.llmSettings.active')
                }}</span>
              </div>
              <span class="profile-provider">{{ providerLabels[profile.provider] }}</span>
              <span class="profile-protocol">{{ protocolLabels[profile.protocol] }}</span>
              <span class="profile-model">{{ profile.model }}</span>
              <small class="profile-url">{{ profile.baseUrl }}</small>
            </div>
            <div class="profile-actions">
              <button
                v-if="!profile.isActive"
                type="button"
                class="profile-activate"
                :disabled="saving"
                @click="activateProfile(profile.id)"
              >
                {{ $t('admin.ui.llmSettings.activate') }}
              </button>
              <button type="button" class="profile-edit" :disabled="saving" @click="beginEdit(profile)">
                {{ $t('admin.ui.llmSettings.editProfile') }}
              </button>
              <button
                type="button"
                class="profile-delete"
                :disabled="saving"
                @click="removeProfile(profile.id, profile.name)"
              >
                {{ $t('common.delete') }}
              </button>
            </div>
          </article>
          <button class="profile-add" type="button" :disabled="saving" @click="beginAdd">
            <span class="profile-add-mark" aria-hidden="true">＋</span>
            <span class="profile-add-copy"
              ><strong>{{ $t('admin.ui.llmSettings.addProfile') }}</strong
              ><small>{{ $t('admin.ui.llmSettings.addProfileHint') }}</small></span
            >
            <span class="profile-add-arrow" aria-hidden="true">→</span>
          </button>
        </section>

        <form v-if="formVisible" class="llm-form" @submit.prevent="saveProfile">
          <div class="form-heading">
            <h3>
              {{
                editingProfileId
                  ? $t('admin.ui.llmSettings.editProfile')
                  : $t('admin.ui.llmSettings.newProfile')
              }}
            </h3>
            <button
              type="button"
              class="form-cancel"
              :disabled="saving || testing || loadingModels"
              @click="cancelForm"
            >
              {{ $t('admin.ui.llmSettings.cancel') }}
            </button>
          </div>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.profileName') }}</span>
            <input v-model="name" type="text" maxlength="100" autocomplete="off" />
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.provider') }}</span>
            <select v-model="provider" @change="applyProviderPreset(provider)">
              <option v-for="item in LLM_PROVIDERS" :key="item" :value="item">
                {{ providerLabels[item] }}
              </option>
            </select>
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.protocol') }}</span>
            <select v-model="protocol">
              <option v-for="item in LLM_PROTOCOLS" :key="item" :value="item">
                {{ protocolLabels[item] }}
              </option>
            </select>
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.baseUrl') }}</span>
            <input v-model="baseUrl" type="url" autocomplete="off" spellcheck="false" />
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.model') }}</span>
            <div class="llm-model-control">
              <input
                v-model="model"
                list="llm-model-options"
                type="text"
                autocomplete="off"
                spellcheck="false"
              />
              <select
                v-if="modelOptions.length > 0"
                v-model="model"
                :aria-label="$t('admin.ui.llmSettings.chooseFetchedModel')"
              >
                <option value="">{{ $t('admin.ui.llmSettings.chooseFetchedModel') }}</option>
                <option v-for="option in modelOptions" :key="option" :value="option">{{ option }}</option>
              </select>
            </div>
            <datalist id="llm-model-options">
              <option v-for="option in modelOptions" :key="option" :value="option" />
            </datalist>
          </label>
          <label class="llm-field">
            <span>{{ $t('admin.ui.llmSettings.apiKey') }}</span>
            <input
              v-model="apiKey"
              type="password"
              autocomplete="new-password"
              :placeholder="
                apiKeyHint
                  ? $t('admin.ui.llmSettings.keyStoredPlaceholder', { hint: apiKeyHint })
                  : $t('admin.ui.llmSettings.keyNeededForCheck')
              "
            />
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
              {{
                loadingModels
                  ? $t('admin.ui.llmSettings.modelsLoading')
                  : $t('admin.ui.llmSettings.fetchModels')
              }}
            </button>
            <button type="button" :disabled="testing || loadingModels || saving" @click="testConnection">
              {{
                testing
                  ? $t('admin.ui.llmSettings.connectionTesting')
                  : $t('admin.ui.llmSettings.testConnection')
              }}
            </button>
          </div>
          <button class="llm-save" type="submit" :disabled="saving || testing || loadingModels">
            {{ saving ? $t('admin.ui.llmSettings.saving') : $t('admin.ui.llmSettings.saveProfile') }}
          </button>
        </form>
      </div>
    </template>
  </section>
</template>

<style scoped>
.llm-settings-panel {
  display: grid;
  gap: 22px;
  min-height: 0;
  overflow-y: auto;
  align-content: start;
  padding: clamp(20px, 4vw, 46px);
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
}
.llm-settings-header {
  display: flex;
  justify-content: space-between;
  gap: 20px;
  align-items: flex-start;
}
.llm-settings-header h2,
.llm-layout h3 {
  margin: 4px 0 6px;
  font-size: 22px;
}
.llm-layout h3 {
  font-size: 14px;
}
.llm-settings-header p,
.llm-help {
  max-width: 650px;
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.6;
}
.llm-live-badge {
  padding: 5px 8px;
  border: 1px solid var(--color-accent);
  border-radius: 5px;
  color: var(--color-accent);
  font-size: 10px;
  white-space: nowrap;
}
.llm-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--color-ink);
  font-size: 12px;
}
.llm-layout {
  display: grid;
  grid-template-columns: minmax(260px, 0.8fr) minmax(0, 1.2fr);
  gap: 22px;
  align-items: start;
}
.llm-layout:not(.form-open) {
  grid-template-columns: minmax(0, 1fr);
}
.saved-profiles,
.llm-form {
  display: grid;
  gap: 12px;
  padding: 18px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  max-height: calc(100vh - 280px);
  overflow-y: auto;
}
.saved-profiles {
  align-content: start;
  background: linear-gradient(145deg, var(--color-panel), var(--color-wash));
}
.profile-list-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding-bottom: 4px;
}
.profile-list-header h3 {
  margin: 0;
}
.profile-list-header span {
  min-width: 26px;
  padding: 3px 7px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  color: var(--color-muted);
  text-align: center;
  font-family: var(--font-family-mono);
  font-size: 10px;
}
.saved-profile {
  display: grid;
  grid-template-columns: 40px minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
  padding: 14px;
  border: 1px solid color-mix(in srgb, var(--color-line) 82%, transparent);
  border-radius: 9px;
  background: color-mix(in srgb, var(--color-panel) 86%, transparent);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--color-ink) 4%, transparent);
  transition:
    border-color 0.16s,
    box-shadow 0.16s,
    transform 0.16s;
}
.saved-profile:hover {
  border-color: color-mix(in srgb, var(--color-accent) 48%, var(--color-line));
  box-shadow: 0 7px 18px color-mix(in srgb, var(--color-ink) 7%, transparent);
  transform: translateY(-1px);
}
.saved-profile.active {
  border-color: var(--color-accent);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--color-accent-soft) 64%, var(--color-panel)),
    var(--color-panel)
  );
  box-shadow: 0 7px 20px color-mix(in srgb, var(--color-accent) 10%, transparent);
}
.profile-mark {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
  border-radius: 11px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 15px;
  font-weight: 700;
}
.profile-main {
  display: grid;
  gap: 3px;
  min-width: 0;
  color: var(--color-ink);
  text-align: left;
}
.profile-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.profile-heading strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
}
.profile-provider {
  color: var(--color-muted);
  font-size: 11px;
}
.profile-model {
  overflow: hidden;
  color: var(--color-ink);
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-family-mono);
  font-size: 11px;
}
.profile-url {
  overflow: hidden;
  color: var(--color-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
}
.profile-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.profile-actions button,
.llm-inline-actions button {
  padding: 6px 8px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11px;
  cursor: pointer;
  transition:
    border-color 0.14s,
    background 0.14s,
    color 0.14s;
}
.profile-actions button:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}
.profile-active {
  padding: 3px 7px;
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 10px;
  white-space: nowrap;
}
.profile-actions .profile-delete {
  border-color: transparent;
  background: transparent;
  color: var(--color-danger);
}
.profile-actions .profile-delete:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-danger) 30%, var(--color-line));
  background: color-mix(in srgb, var(--color-danger) 8%, transparent);
  color: var(--color-danger);
}
.profile-add {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  width: 100%;
  padding: 11px 12px;
  border: 1px dashed color-mix(in srgb, var(--color-accent) 62%, var(--color-line));
  border-radius: 9px;
  background: color-mix(in srgb, var(--color-accent-soft) 48%, transparent);
  color: var(--color-accent);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.14s,
    background 0.14s,
    transform 0.14s;
}
.profile-add:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  transform: translateY(-1px);
}
.profile-add-mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 34%, transparent);
  border-radius: 9px;
  font-size: 20px;
  line-height: 1;
}
.profile-add-copy {
  display: grid;
  gap: 2px;
}
.profile-add-copy strong {
  font-size: 12px;
}
.profile-add-copy small {
  color: var(--color-muted);
  font-size: 10px;
}
.profile-add-arrow {
  padding-right: 2px;
  font-size: 18px;
}
.llm-form {
  max-width: 760px;
}
.form-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.form-heading h3 {
  margin: 0;
}
.form-cancel {
  padding: 5px 7px;
  border: 1px solid var(--color-line);
  border-radius: 4px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11px;
  cursor: pointer;
}
.llm-field {
  display: grid;
  gap: 6px;
  color: var(--color-muted);
  font-size: 11px;
}
.llm-field input,
.llm-field select {
  width: 100%;
  padding: 10px 11px;
  border: 1px solid var(--color-line);
  border-radius: 5px;
  background: var(--color-surface);
  color: var(--color-ink);
  font: inherit;
}
.llm-model-control {
  display: grid;
  gap: 6px;
}
.llm-model-control select {
  color: var(--color-ink);
}
.llm-help {
  margin: -5px 0 0;
}
.llm-key-status {
  margin: -5px 0 0;
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 10px;
}
.llm-inline-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.llm-save {
  justify-self: start;
  padding: 10px 18px;
  border: 0;
  border-radius: 5px;
  background: var(--color-accent);
  color: white;
  font-size: 12px;
  cursor: pointer;
}
button:disabled {
  opacity: 0.55;
  cursor: wait;
}
.llm-state {
  color: var(--color-muted);
  font-size: 12px;
}
.llm-state.error {
  color: var(--color-danger);
}
.llm-feedback {
  color: var(--color-accent);
  font-size: 11px;
}
@media (max-width: 960px) {
  .saved-profiles,
  .llm-form {
    max-height: none;
    overflow: visible;
  }
}
@media (max-width: 780px) {
  .llm-layout {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 560px) {
  .saved-profile {
    grid-template-columns: 34px minmax(0, 1fr);
  }
  .profile-mark {
    width: 32px;
    height: 32px;
    border-radius: 9px;
    font-size: 13px;
  }
  .profile-actions {
    grid-column: 2;
    justify-content: flex-start;
    width: 100%;
  }
}
</style>
