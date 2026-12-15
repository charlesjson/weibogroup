<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import {
  LLM_PROTOCOLS,
  activateLlmProfile,
  deleteLlmSavedProfile,
  fetchLlmModels,
  getLlmSettings,
  saveLlmProfile,
  testLlmConnection,
  updateLlmSettings,
  type CreateLlmSavedProfileInput,
  type LlmModelConfig,
  type LlmProviderTemplate,
  type LlmSavedProfile,
  type LlmSettingsResponse,
  type LlmTransportProtocol,
} from '../api/llmSettings';
import { localizedError } from '../utils/api';
import { requestConfirm } from './confirm-dialog';
import ProviderTemplateModal from './llm/ProviderTemplateModal.vue';
import ModelEditorModal from './llm/ModelEditorModal.vue';
import ModelFetchModal from './llm/ModelFetchModal.vue';
import {
  PROTOCOL_LABELS,
  cloneModelConfig,
  findProviderTemplate,
  formatContextWindow,
  getProviderMonogram,
  getTemplateName,
  maskApiKey,
} from './llm/helpers';

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const settings = ref<LlmSettingsResponse | null>(null);
const loading = ref<boolean>(true);
const saving = ref<boolean>(false);
const globalEnabled = ref<boolean>(false);
const errorMessage = ref<string>('');
const feedback = ref<string>('');

// Master-detail selection & filters
const selectedProfileId = ref<string | null>(null);
const providerSearch = ref<string>('');
const modelSearch = ref<string>('');

// Connection form state for selected profile
const editName = ref<string>('');
const editProtocol = ref<LlmTransportProtocol>('chat-completions');
const editBaseUrl = ref<string>('');
const editApiKey = ref<string>('');
const showEditApiKey = ref<boolean>(false);

// Connection test state (provider-level & per-model)
const testingProvider = ref<boolean>(false);
const providerTestResult = ref<{ ok: boolean; latencyMs?: number; message?: string } | null>(null);
const testingModelId = ref<string | null>(null);
const modelTestResults = ref<Record<string, { ok: boolean; latencyMs?: number; message?: string }>>({});

// Modals
const templateModalOpen = ref<boolean>(false);
const modelEditorOpen = ref<boolean>(false);
const editingModel = ref<LlmModelConfig | null>(null);

const fetchModalOpen = ref<boolean>(false);
const fetchingModels = ref<boolean>(false);
const fetchModelsError = ref<string>('');
const fetchedModels = ref<LlmModelConfig[]>([]);

let loadRevision = 0;

const templates = computed<LlmProviderTemplate[]>(() => settings.value?.providerTemplates ?? []);
const savedProfiles = computed<LlmSavedProfile[]>(() => settings.value?.savedProfiles ?? []);

const filteredProfiles = computed<LlmSavedProfile[]>(() => {
  const q = providerSearch.value.trim().toLowerCase();
  if (!q) return savedProfiles.value;
  return savedProfiles.value.filter((profile) => {
    const tpl = templateForProfile(profile);
    const hay = [
      profile.name,
      profile.provider,
      profile.baseUrl,
      tpl?.name ?? '',
      tpl?.nameEn ?? '',
      ...profile.models.map((m) => `${m.id} ${m.name ?? ''}`),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
});

const selectedProfile = computed<LlmSavedProfile | null>(() => {
  if (!selectedProfileId.value) return null;
  return savedProfiles.value.find((p) => p.id === selectedProfileId.value) ?? null;
});

const selectedTemplate = computed<LlmProviderTemplate | undefined>(() =>
  selectedProfile.value ? templateForProfile(selectedProfile.value) : undefined,
);

const activeDefaultSummary = computed<{
  profileName: string;
  modelId: string;
  badgeColor: string;
} | null>(() => {
  const activeProfile = savedProfiles.value.find((p) => p.isActive);
  if (activeProfile) {
    const tpl = templateForProfile(activeProfile);
    const activeModelObj = activeProfile.models.find((m) => m.id === activeProfile.model);
    return {
      profileName: activeProfile.name,
      modelId: activeModelObj?.name || activeProfile.model,
      badgeColor: tpl?.badgeColor || '#4f46e5',
    };
  }
  if (settings.value?.model) {
    const tpl = findProviderTemplate(templates.value, null, settings.value.provider);
    return {
      profileName: tpl ? getTemplateName(tpl, locale.value) : settings.value.provider,
      modelId: settings.value.model,
      badgeColor: tpl?.badgeColor || '#4f46e5',
    };
  }
  return null;
});

const hasUnsavedConnectionChanges = computed<boolean>(() => {
  const profile = selectedProfile.value;
  if (!profile) return false;
  return (
    editName.value.trim() !== profile.name ||
    editProtocol.value !== profile.protocol ||
    editBaseUrl.value.trim() !== profile.baseUrl ||
    editApiKey.value.trim().length > 0
  );
});

const filteredModels = computed<LlmModelConfig[]>(() => {
  const profile = selectedProfile.value;
  if (!profile) return [];
  const q = modelSearch.value.trim().toLowerCase();
  if (!q) return profile.models;
  return profile.models.filter((m) => `${m.id} ${m.name ?? ''}`.toLowerCase().includes(q));
});

const unaddedTemplateModels = computed<LlmModelConfig[]>(() => {
  const profile = selectedProfile.value;
  const tpl = selectedTemplate.value;
  if (!profile || !tpl) return [];
  const existing = new Set<string>(profile.models.map((m) => m.id.toLowerCase()));
  return tpl.defaultModels.filter((m) => !existing.has(m.id.toLowerCase()));
});

function templateForProfile(profile: LlmSavedProfile): LlmProviderTemplate | undefined {
  return findProviderTemplate(templates.value, profile.templateId, profile.provider);
}

function profileBadgeColor(profile: LlmSavedProfile): string {
  return templateForProfile(profile)?.badgeColor || '#4f46e5';
}

function profileRequiresKey(profile: LlmSavedProfile): boolean {
  const tpl = templateForProfile(profile);
  return tpl ? tpl.apiKeyRequired : true;
}

function syncConnectionForm(profile: LlmSavedProfile | null): void {
  if (!profile) {
    editName.value = '';
    editProtocol.value = 'chat-completions';
    editBaseUrl.value = '';
    editApiKey.value = '';
    showEditApiKey.value = false;
    providerTestResult.value = null;
    modelTestResults.value = {};
    return;
  }
  editName.value = profile.name;
  editProtocol.value = profile.protocol;
  editBaseUrl.value = profile.baseUrl;
  editApiKey.value = '';
  showEditApiKey.value = false;
  providerTestResult.value = null;
  modelTestResults.value = {};
  modelSearch.value = '';
}

watch(selectedProfileId, () => {
  syncConnectionForm(selectedProfile.value);
});

function applySettings(response: LlmSettingsResponse, preferProfileId?: string | null): void {
  settings.value = response;
  globalEnabled.value = response.enabled;

  const list = response.savedProfiles;
  if (list.length === 0) {
    selectedProfileId.value = null;
    syncConnectionForm(null);
    return;
  }

  let nextId: string | null = null;
  if (preferProfileId && list.some((p) => p.id === preferProfileId)) {
    nextId = preferProfileId;
  } else if (selectedProfileId.value && list.some((p) => p.id === selectedProfileId.value)) {
    nextId = selectedProfileId.value;
  } else {
    nextId = list.find((p) => p.isActive)?.id ?? list[0]!.id;
  }

  const changed = nextId !== selectedProfileId.value;
  selectedProfileId.value = nextId;
  if (!changed) {
    // Refresh editable fields from authoritative server state (clearing typed API key).
    const current = list.find((p) => p.id === nextId) ?? null;
    if (current) {
      editName.value = current.name;
      editProtocol.value = current.protocol;
      editBaseUrl.value = current.baseUrl;
      editApiKey.value = '';
      showEditApiKey.value = false;
    }
  }
}

async function load(): Promise<void> {
  const revision = ++loadRevision;
  loading.value = true;
  errorMessage.value = '';
  try {
    const response = await getLlmSettings();
    if (revision !== loadRevision) return;
    applySettings(response);
  } catch (error: unknown) {
    if (revision !== loadRevision) return;
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.loadFailed');
  } finally {
    if (revision === loadRevision) loading.value = false;
  }
}

async function toggleGlobalEnabled(): Promise<void> {
  const next = !globalEnabled.value;
  globalEnabled.value = next;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const response = await updateLlmSettings({ enabled: next });
    applySettings(response);
    feedback.value = t('admin.ui.llmSettings.saved');
  } catch (error: unknown) {
    globalEnabled.value = !next;
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  }
}

function selectProfile(id: string): void {
  errorMessage.value = '';
  feedback.value = '';
  selectedProfileId.value = id;
}

async function persistProfileUpdate(
  profile: LlmSavedProfile,
  overrides: Partial<CreateLlmSavedProfileInput>,
  successMessage: string,
): Promise<boolean> {
  saving.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const nextModels = overrides.models ?? profile.models;
    const primaryModel =
      overrides.model ??
      (nextModels.some((m) => m.id === profile.model)
        ? profile.model
        : (nextModels.find((m) => m.enabled)?.id ?? nextModels[0]?.id ?? profile.model));

    const payload: CreateLlmSavedProfileInput = {
      profileId: profile.id,
      name: overrides.name ?? profile.name,
      provider: overrides.provider ?? profile.provider,
      templateId: overrides.templateId !== undefined ? overrides.templateId : profile.templateId,
      protocol: overrides.protocol ?? profile.protocol,
      baseUrl: overrides.baseUrl ?? profile.baseUrl,
      model: primaryModel,
      enabled: overrides.enabled !== undefined ? overrides.enabled : profile.enabled,
      models: nextModels.map((m) => cloneModelConfig(m)),
      ...(overrides.apiKey ? { apiKey: overrides.apiKey } : {}),
      ...(overrides.activate !== undefined ? { activate: overrides.activate } : {}),
    };

    const response = await saveLlmProfile(payload);
    // Keep masked hint locally if mock omitted apiKeyHint update after entering a new key
    if (overrides.apiKey) {
      const updated = response.savedProfiles.find((p) => p.id === profile.id);
      if (updated && !updated.apiKeyHint) {
        updated.apiKeyConfigured = true;
        updated.apiKeyHint = maskApiKey(overrides.apiKey);
      }
    }
    applySettings(response, profile.id);
    feedback.value = successMessage;
    return true;
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
    return false;
  } finally {
    saving.value = false;
  }
}

async function toggleProviderEnabled(profile: LlmSavedProfile): Promise<void> {
  const next = !profile.enabled;
  await persistProfileUpdate(
    profile,
    { enabled: next },
    next ? t('admin.ui.llmSettings.providerEnabled') : t('admin.ui.llmSettings.providerDisabled'),
  );
}

async function saveConnectionConfig(): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  const trimmedName = editName.value.trim();
  const trimmedBaseUrl = editBaseUrl.value.trim();
  if (!trimmedName) {
    errorMessage.value = t('admin.ui.llmSettings.nameRequired');
    return;
  }
  if (!trimmedBaseUrl) {
    errorMessage.value = t('admin.ui.llmSettings.baseUrlRequired');
    return;
  }
  const enteredKey = editApiKey.value.trim();
  await persistProfileUpdate(
    profile,
    {
      name: trimmedName,
      protocol: editProtocol.value,
      baseUrl: trimmedBaseUrl,
      ...(enteredKey ? { apiKey: enteredKey } : {}),
    },
    t('admin.ui.llmSettings.profileSaved'),
  );
}

async function handleAddProviderFromModal(payload: CreateLlmSavedProfileInput): Promise<void> {
  saving.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const previousIds = new Set<string>(savedProfiles.value.map((p) => p.id));
    const response = await saveLlmProfile(payload);
    const created =
      response.savedProfiles.find((p) => !previousIds.has(p.id)) ??
      response.savedProfiles.find(
        (p) => p.name === payload.name && p.provider === payload.provider,
      );
    templateModalOpen.value = false;
    applySettings(response, created?.id ?? null);
    feedback.value = t('admin.ui.llmSettings.profileSaved');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

async function removeSelectedProfile(): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  if (
    !(await requestConfirm(t('admin.ui.llmSettings.confirmDeleteProfile', { name: profile.name })))
  ) {
    return;
  }
  saving.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const response = await deleteLlmSavedProfile(profile.id);
    applySettings(response, null);
    feedback.value = t('admin.ui.llmSettings.profileDeleted');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

async function testProviderConnection(): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  testingProvider.value = true;
  providerTestResult.value = null;
  errorMessage.value = '';
  try {
    const targetModel =
      profile.models.find((m) => m.id === profile.model) ??
      profile.models.find((m) => m.enabled) ??
      profile.models[0];
    const enteredKey = editApiKey.value.trim();
    const res = await testLlmConnection({
      provider: profile.provider,
      protocol: targetModel?.protocol ?? editProtocol.value,
      baseUrl: editBaseUrl.value.trim() || profile.baseUrl,
      ...(enteredKey ? { apiKey: enteredKey } : {}),
      profileId: profile.id,
      model: targetModel?.id ?? profile.model,
    });
    providerTestResult.value = { ok: res.ok, latencyMs: res.latencyMs };
  } catch (error: unknown) {
    providerTestResult.value = {
      ok: false,
      message: localizedError(error, 'admin.ui.llmSettings.connectionFailed'),
    };
  } finally {
    testingProvider.value = false;
  }
}

async function testSingleModel(model: LlmModelConfig): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  testingModelId.value = model.id;
  errorMessage.value = '';
  try {
    const enteredKey = editApiKey.value.trim();
    const res = await testLlmConnection({
      provider: profile.provider,
      protocol: model.protocol ?? editProtocol.value,
      baseUrl: editBaseUrl.value.trim() || profile.baseUrl,
      ...(enteredKey ? { apiKey: enteredKey } : {}),
      profileId: profile.id,
      model: model.id,
    });
    modelTestResults.value = {
      ...modelTestResults.value,
      [model.id]: { ok: res.ok, latencyMs: res.latencyMs },
    };
  } catch (error: unknown) {
    modelTestResults.value = {
      ...modelTestResults.value,
      [model.id]: {
        ok: false,
        message: localizedError(error, 'admin.ui.llmSettings.connectionFailed'),
      },
    };
  } finally {
    if (testingModelId.value === model.id) testingModelId.value = null;
  }
}

async function setModelAsDefault(model: LlmModelConfig): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  saving.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const response = await activateLlmProfile(profile.id, model.id);
    applySettings(response, profile.id);
    feedback.value = t('admin.ui.llmSettings.modelDefaultActivated', {
      model: model.name || model.id,
    });
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.llmSettings.saveFailed');
  } finally {
    saving.value = false;
  }
}

async function toggleModelEnabled(model: LlmModelConfig): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  const nextModels = profile.models.map((item) =>
    item.id === model.id ? { ...item, enabled: !item.enabled } : item,
  );
  await persistProfileUpdate(
    profile,
    { models: nextModels },
    !model.enabled ? t('admin.ui.llmSettings.modelEnabled') : t('admin.ui.llmSettings.modelDisabled'),
  );
}

function openAddModelModal(): void {
  editingModel.value = null;
  modelEditorOpen.value = true;
}

function openEditModelModal(model: LlmModelConfig): void {
  editingModel.value = cloneModelConfig(model);
  modelEditorOpen.value = true;
}

async function handleSaveModelFromModal(
  nextModel: LlmModelConfig,
  previousId: string | null,
): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  let nextModels: LlmModelConfig[];
  let nextPrimaryModel = profile.model;

  if (previousId) {
    nextModels = profile.models.map((item) => (item.id === previousId ? nextModel : item));
    if (profile.model === previousId) {
      nextPrimaryModel = nextModel.id;
    }
  } else {
    nextModels = [...profile.models, nextModel];
  }

  const ok = await persistProfileUpdate(
    profile,
    { models: nextModels, model: nextPrimaryModel },
    previousId
      ? t('admin.ui.llmSettings.modelUpdated', { name: nextModel.name || nextModel.id })
      : t('admin.ui.llmSettings.modelAdded', { name: nextModel.name || nextModel.id }),
  );
  if (ok) {
    modelEditorOpen.value = false;
    editingModel.value = null;
  }
}

async function quickAddRecommendedModel(model: LlmModelConfig): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  if (profile.models.some((m) => m.id.toLowerCase() === model.id.toLowerCase())) return;
  const added = cloneModelConfig({ ...model, enabled: true });
  await persistProfileUpdate(
    profile,
    { models: [...profile.models, added] },
    t('admin.ui.llmSettings.modelAdded', { name: added.name || added.id }),
  );
}

async function deleteModelRow(model: LlmModelConfig): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  if (profile.models.length <= 1) {
    errorMessage.value = t('admin.ui.llmSettings.cannotDeleteLastModel');
    return;
  }
  if (
    !(await requestConfirm(
      t('admin.ui.llmSettings.confirmDeleteModel', { name: model.name || model.id }),
    ))
  ) {
    return;
  }
  const nextModels = profile.models.filter((item) => item.id !== model.id);
  const nextPrimary =
    profile.model === model.id
      ? (nextModels.find((m) => m.enabled)?.id ?? nextModels[0]!.id)
      : profile.model;
  await persistProfileUpdate(
    profile,
    { models: nextModels, model: nextPrimary },
    t('admin.ui.llmSettings.modelDeleted', { name: model.name || model.id }),
  );
}

async function openFetchRemoteModels(): Promise<void> {
  fetchModalOpen.value = true;
  await runFetchRemoteModels();
}

async function runFetchRemoteModels(): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile) return;
  fetchingModels.value = true;
  fetchModelsError.value = '';
  try {
    const enteredKey = editApiKey.value.trim();
    const res = await fetchLlmModels({
      provider: profile.provider,
      protocol: editProtocol.value,
      baseUrl: editBaseUrl.value.trim() || profile.baseUrl,
      ...(enteredKey ? { apiKey: enteredKey } : {}),
      profileId: profile.id,
    });
    fetchedModels.value = res.modelDetails;
  } catch (error: unknown) {
    fetchModelsError.value = localizedError(error, 'admin.ui.llmSettings.modelsFailed');
    fetchedModels.value = [];
  } finally {
    fetchingModels.value = false;
  }
}

async function handleAddFetchedModels(selected: LlmModelConfig[]): Promise<void> {
  const profile = selectedProfile.value;
  if (!profile || selected.length === 0) return;
  const existing = new Set<string>(profile.models.map((m) => m.id.toLowerCase()));
  const additions = selected
    .filter((m) => !existing.has(m.id.toLowerCase()))
    .map((m) => cloneModelConfig({ ...m, enabled: true }));
  if (additions.length === 0) {
    fetchModalOpen.value = false;
    return;
  }
  const ok = await persistProfileUpdate(
    profile,
    { models: [...profile.models, ...additions] },
    t('admin.ui.llmSettings.modelsBatchAdded', { count: additions.length }),
  );
  if (ok) {
    fetchModalOpen.value = false;
  }
}

function isDefaultModel(profile: LlmSavedProfile, modelId: string): boolean {
  return profile.isActive && profile.model === modelId;
}

function reasoningSummaryLabel(model: LlmModelConfig): string {
  const efforts = model.reasoningEfforts ?? [];
  if (efforts.length === 0) return t('admin.ui.llmSettings.capabilityReasoning');
  return `${t('admin.ui.llmSettings.capabilityReasoning')} · ${t(
    'admin.ui.llmSettings.reasoningTiersSummary',
    { count: efforts.length },
  )}`;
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
    <!-- Top Header Bar -->
    <header class="llm-topbar">
      <div class="llm-topbar-copy">
        <div class="llm-title-row">
          <span class="section-kicker">{{ $t('admin.ui.llmSettings.kicker') }}</span>
          <span class="llm-live-badge">{{ $t('admin.ui.llmSettings.liveBadge') }}</span>
        </div>
        <h2>{{ $t('admin.ui.llmSettings.title') }}</h2>
        <p>{{ $t('admin.ui.llmSettings.description') }}</p>
      </div>

      <div class="llm-topbar-controls">
        <!-- Global Enable/Disable Switch -->
        <button
          type="button"
          role="switch"
          class="global-switch-pill"
          :class="{ on: globalEnabled }"
          :aria-checked="globalEnabled"
          :disabled="loading || saving"
          @click="toggleGlobalEnabled"
        >
          <span class="switch-track" :class="{ on: globalEnabled }" aria-hidden="true">
            <span class="switch-thumb" />
          </span>
          <span class="global-switch-label">{{ $t('admin.ui.llmSettings.aiFeatureToggle') }}</span>
          <span class="status-pill" :class="globalEnabled ? 'ok' : 'muted'">
            {{ globalEnabled ? $t('admin.ui.llmSettings.enabled') : $t('admin.ui.llmSettings.disabled') }}
          </span>
        </button>

        <!-- Active Default Summary Pill -->
        <div v-if="activeDefaultSummary" class="default-summary-pill">
          <span
            class="summary-dot"
            :style="{ backgroundColor: activeDefaultSummary.badgeColor }"
            aria-hidden="true"
          />
          <span class="summary-k">{{ $t('admin.ui.llmSettings.activeDefaultLabel') }}:</span>
          <strong class="summary-v">
            {{ activeDefaultSummary.profileName }} · {{ activeDefaultSummary.modelId }}
          </strong>
        </div>
        <div v-else-if="!loading" class="default-summary-pill muted">
          <span class="summary-k">{{ $t('admin.ui.llmSettings.noActiveDefault') }}</span>
        </div>

        <!-- Primary Add Provider CTA -->
        <button
          type="button"
          class="btn primary add-provider-cta"
          :disabled="loading || saving"
          @click="templateModalOpen = true"
        >
          + {{ $t('admin.ui.llmSettings.addProvider') }}
        </button>
      </div>
    </header>

    <!-- Loading / Fatal Error / Feedback -->
    <div v-if="loading" class="llm-state">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMessage && !settings" class="llm-state error" role="alert">
      {{ errorMessage }}
    </div>

    <template v-else>
      <div v-if="feedback" class="llm-banner ok" role="status">{{ feedback }}</div>
      <div v-if="errorMessage" class="llm-banner error" role="alert">{{ errorMessage }}</div>

      <!-- Empty State -->
      <div v-if="savedProfiles.length === 0" class="llm-empty-state">
        <div class="empty-orbit" aria-hidden="true">
          <span class="empty-chip" style="background: #4d6bfe">DS</span>
          <span class="empty-chip" style="background: #10a37f">OA</span>
          <span class="empty-chip" style="background: #d97757">CL</span>
          <span class="empty-chip" style="background: #6366f1">QW</span>
          <span class="empty-chip" style="background: #374151">OL</span>
        </div>
        <h3>{{ $t('admin.ui.llmSettings.emptyTitle') }}</h3>
        <p>{{ $t('admin.ui.llmSettings.emptyDesc') }}</p>
        <button
          type="button"
          class="btn primary lg"
          :disabled="saving"
          @click="templateModalOpen = true"
        >
          + {{ $t('admin.ui.llmSettings.emptyCta') }}
        </button>
      </div>

      <!-- Master-Detail Layout -->
      <div v-else class="llm-master-detail">
        <!-- Left Sidebar: Provider List -->
        <aside class="provider-sidebar">
          <div class="sidebar-header">
            <h3>{{ $t('admin.ui.llmSettings.providersTitle') }}</h3>
            <span class="count-pill">{{ savedProfiles.length }}</span>
          </div>

          <div v-if="savedProfiles.length > 3" class="sidebar-search-wrap">
            <input
              v-model="providerSearch"
              type="search"
              class="sidebar-search"
              :placeholder="$t('admin.ui.llmSettings.searchProviders')"
            />
          </div>

          <div v-if="filteredProfiles.length === 0" class="sidebar-empty">
            {{ $t('admin.ui.llmSettings.noMatchingProviders') }}
          </div>

          <div v-else class="provider-list">
            <article
              v-for="profile in filteredProfiles"
              :key="profile.id"
              class="provider-card"
              :class="{
                selected: profile.id === selectedProfileId,
                active: profile.isActive,
                disabled: !profile.enabled,
              }"
            >
              <button
                type="button"
                class="provider-card-main profile-edit"
                :aria-current="profile.id === selectedProfileId ? 'true' : undefined"
                @click="selectProfile(profile.id)"
              >
                <span
                  class="provider-avatar"
                  :style="{ backgroundColor: profileBadgeColor(profile) }"
                  aria-hidden="true"
                >
                  {{ getProviderMonogram(profile.name, profile.provider) }}
                </span>
                <div class="provider-card-body">
                  <div class="provider-card-top">
                    <strong class="provider-card-name">{{ profile.name }}</strong>
                    <span v-if="profile.isActive" class="pill accent">
                      {{ $t('admin.ui.llmSettings.defaultBadge') }}
                    </span>
                  </div>
                  <div class="provider-card-meta">
                    <span class="pill subtle">
                      {{ $t('admin.ui.llmSettings.modelCount', { count: profile.models.length }) }}
                    </span>
                    <span
                      v-if="profileRequiresKey(profile) && !profile.apiKeyConfigured"
                      class="pill warn"
                    >
                      {{ $t('admin.ui.llmSettings.missingKeyBadge') }}
                    </span>
                    <span v-else-if="!profileRequiresKey(profile)" class="pill ok">
                      {{ $t('admin.ui.llmSettings.localNoKeyBadge') }}
                    </span>
                    <span v-if="!profile.enabled" class="pill subtle">
                      {{ $t('admin.ui.llmSettings.disabledBadge') }}
                    </span>
                  </div>
                </div>
              </button>

              <button
                type="button"
                role="switch"
                class="mini-switch"
                :class="{ on: profile.enabled }"
                :aria-checked="profile.enabled"
                :aria-label="
                  profile.enabled
                    ? $t('admin.ui.llmSettings.providerEnabled')
                    : $t('admin.ui.llmSettings.providerDisabled')
                "
                :disabled="saving"
                @click.stop="toggleProviderEnabled(profile)"
              >
                <span class="mini-switch-thumb" />
              </button>
            </article>
          </div>

          <button
            type="button"
            class="sidebar-add-btn"
            :disabled="saving"
            @click="templateModalOpen = true"
          >
            <span>+ {{ $t('admin.ui.llmSettings.addProvider') }}</span>
          </button>
        </aside>

        <!-- Right Detail Pane -->
        <section v-if="selectedProfile" class="provider-detail">
          <!-- Section 1: Provider Connection Configuration -->
          <div class="detail-card connection-card">
            <div class="detail-card-head">
              <div class="detail-provider-id">
                <span
                  class="provider-avatar lg"
                  :style="{ backgroundColor: profileBadgeColor(selectedProfile) }"
                  aria-hidden="true"
                >
                  {{ getProviderMonogram(selectedProfile.name, selectedProfile.provider) }}
                </span>
                <div class="detail-provider-titles">
                  <div class="detail-title-line">
                    <h3>{{ selectedProfile.name }}</h3>
                    <span v-if="selectedTemplate" class="pill subtle">
                      {{ getTemplateName(selectedTemplate, locale) }}
                    </span>
                    <a
                      v-if="selectedTemplate?.docsUrl"
                      :href="selectedTemplate.docsUrl"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="docs-link"
                    >
                      {{ $t('admin.ui.llmSettings.docsLink') }} ↗
                    </a>
                  </div>
                  <span class="detail-subtitle">{{ $t('admin.ui.llmSettings.connectionSection') }}</span>
                </div>
              </div>

              <div class="detail-head-actions">
                <button
                  type="button"
                  class="btn secondary"
                  :disabled="testingProvider || saving"
                  @click="testProviderConnection"
                >
                  {{
                    testingProvider
                      ? $t('admin.ui.llmSettings.connectionTesting')
                      : $t('admin.ui.llmSettings.testConnection')
                  }}
                </button>
                <button
                  type="button"
                  class="btn primary"
                  :disabled="saving || testingProvider"
                  @click="saveConnectionConfig"
                >
                  {{
                    saving
                      ? $t('admin.ui.llmSettings.saving')
                      : $t('admin.ui.llmSettings.saveProfile')
                  }}
                </button>
                <button
                  type="button"
                  class="btn danger-ghost"
                  :disabled="saving || testingProvider"
                  @click="removeSelectedProfile"
                >
                  {{ $t('common.delete') }}
                </button>
              </div>
            </div>

            <!-- Inline connection test feedback -->
            <div v-if="providerTestResult" class="conn-test-bar">
              <span v-if="providerTestResult.ok" class="test-pill ok" role="status">
                {{
                  providerTestResult.latencyMs
                    ? $t('admin.ui.llmSettings.connectionLatencyOk', {
                        ms: providerTestResult.latencyMs,
                      })
                    : $t('admin.ui.llmSettings.connectionOkSimple')
                }}
              </span>
              <span v-else class="test-pill err" role="alert">
                {{ providerTestResult.message }}
              </span>
            </div>

            <form class="conn-form" @submit.prevent="saveConnectionConfig">
              <label class="field">
                <span>{{ $t('admin.ui.llmSettings.providerName') }}</span>
                <input
                  v-model="editName"
                  type="text"
                  maxlength="100"
                  autocomplete="off"
                  :placeholder="$t('admin.ui.llmSettings.providerNamePlaceholder')"
                />
              </label>

              <label class="field">
                <span>{{ $t('admin.ui.llmSettings.protocolType') }}</span>
                <select v-model="editProtocol">
                  <option v-for="proto in LLM_PROTOCOLS" :key="proto" :value="proto">
                    {{ PROTOCOL_LABELS[proto] }}
                  </option>
                </select>
              </label>

              <label class="field span-2">
                <div class="field-label-row">
                  <span>{{ $t('admin.ui.llmSettings.baseUrl') }}</span>
                  <button
                    v-if="selectedTemplate && editBaseUrl.trim() !== selectedTemplate.baseUrl"
                    type="button"
                    class="inline-reset"
                    @click="editBaseUrl = selectedTemplate.baseUrl"
                  >
                    {{ $t('admin.ui.llmSettings.resetBaseUrl') }}
                  </button>
                </div>
                <input
                  v-model="editBaseUrl"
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
                  <span v-if="!profileRequiresKey(selectedProfile)" class="pill ok">
                    {{ $t('admin.ui.llmSettings.localNoKeyBadge') }}
                  </span>
                  <span v-else-if="selectedProfile.apiKeyHint" class="key-hint-inline" role="status">
                    {{ $t('admin.ui.llmSettings.keyStored', { hint: selectedProfile.apiKeyHint }) }}
                  </span>
                </div>
                <div class="secret-input-wrap">
                  <input
                    v-model="editApiKey"
                    :type="showEditApiKey ? 'text' : 'password'"
                    autocomplete="new-password"
                    spellcheck="false"
                    :placeholder="
                      selectedProfile.apiKeyConfigured
                        ? $t('admin.ui.llmSettings.keepExistingKeyPlaceholder')
                        : selectedTemplate?.apiKeyPlaceholder ||
                          $t('admin.ui.llmSettings.keyNeededForCheck')
                    "
                  />
                  <button
                    type="button"
                    class="eye-btn"
                    :aria-label="
                      showEditApiKey
                        ? $t('admin.ui.llmSettings.hideApiKey')
                        : $t('admin.ui.llmSettings.showApiKey')
                    "
                    @click="showEditApiKey = !showEditApiKey"
                  >
                    <svg v-if="!showEditApiKey" viewBox="0 0 20 20" fill="none" aria-hidden="true">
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
                <small class="field-hint">
                  {{
                    !profileRequiresKey(selectedProfile)
                      ? $t('admin.ui.llmSettings.localNoKeyHint')
                      : $t('admin.ui.llmSettings.keyHelp')
                  }}
                </small>
              </label>

              <div v-if="hasUnsavedConnectionChanges" class="unsaved-hint span-2">
                {{ $t('admin.ui.llmSettings.unsavedChangesHint') }}
              </div>
            </form>
          </div>

          <!-- Section 2: Model Management -->
          <div class="detail-card models-card">
            <div class="models-head">
              <div class="models-head-title">
                <h3>{{ $t('admin.ui.llmSettings.modelsSection') }}</h3>
                <span class="count-pill">{{ selectedProfile.models.length }}</span>
              </div>

              <div class="models-toolbar">
                <input
                  v-if="selectedProfile.models.length > 4"
                  v-model="modelSearch"
                  type="search"
                  class="model-search-input"
                  :placeholder="$t('admin.ui.llmSettings.searchModels')"
                />
                <button
                  type="button"
                  class="btn secondary sm"
                  :disabled="saving"
                  @click="openFetchRemoteModels"
                >
                  {{ $t('admin.ui.llmSettings.fetchRemoteModels') }}
                </button>
                <button
                  type="button"
                  class="btn primary sm"
                  :disabled="saving"
                  @click="openAddModelModal"
                >
                  + {{ $t('admin.ui.llmSettings.addModel') }}
                </button>
              </div>
            </div>

            <!-- Template recommended quick-add chips -->
            <div v-if="unaddedTemplateModels.length > 0" class="recommended-strip">
              <span class="recommended-label">{{ $t('admin.ui.llmSettings.templateRecommended') }}:</span>
              <div class="recommended-chips">
                <button
                  v-for="rec in unaddedTemplateModels"
                  :key="rec.id"
                  type="button"
                  class="rec-chip"
                  :title="$t('admin.ui.llmSettings.addRecommendedTitle')"
                  :disabled="saving"
                  @click="quickAddRecommendedModel(rec)"
                >
                  <span>+ {{ rec.name || rec.id }}</span>
                  <span v-if="rec.supportsReasoning" class="rec-tag">
                    {{ $t('admin.ui.llmSettings.capabilityReasoning') }}
                  </span>
                </button>
              </div>
            </div>

            <!-- Model list -->
            <div v-if="selectedProfile.models.length === 0" class="models-empty">
              {{ $t('admin.ui.llmSettings.noModels') }}
            </div>
            <div v-else-if="filteredModels.length === 0" class="models-empty">
              {{ $t('admin.ui.llmSettings.noMatchingModels') }}
            </div>
            <div v-else class="model-list">
              <div
                v-for="item in filteredModels"
                :key="item.id"
                class="model-row"
                :class="{
                  'is-default': isDefaultModel(selectedProfile, item.id),
                  'is-disabled': !item.enabled,
                }"
              >
                <div class="model-row-info">
                  <div class="model-row-title">
                    <strong>{{ item.name || item.id }}</strong>
                    <code v-if="item.name && item.name !== item.id">{{ item.id }}</code>
                    <code v-else class="id-only">{{ item.id }}</code>
                  </div>
                  <div class="model-row-badges">
                    <span v-if="item.supportsReasoning" class="pill semantic">
                      {{ reasoningSummaryLabel(item) }}
                    </span>
                    <span v-if="item.supportsVision" class="pill accent">
                      {{ $t('admin.ui.llmSettings.capabilityVision') }}
                    </span>
                    <span v-if="item.contextWindow" class="pill subtle">
                      {{ formatContextWindow(item.contextWindow) }}
                    </span>
                    <span
                      v-if="item.protocol && item.protocol !== selectedProfile.protocol"
                      class="pill warn"
                    >
                      {{ PROTOCOL_LABELS[item.protocol] }}
                    </span>
                  </div>
                  <div
                    v-if="modelTestResults[item.id] && !modelTestResults[item.id]!.ok"
                    class="model-row-error"
                    role="alert"
                  >
                    {{ modelTestResults[item.id]!.message }}
                  </div>
                </div>

                <div class="model-row-actions">
                  <span
                    v-if="modelTestResults[item.id]?.ok"
                    class="pill ok"
                    role="status"
                  >
                    {{
                      modelTestResults[item.id]!.latencyMs
                        ? $t('admin.ui.llmSettings.modelTestLatency', {
                            ms: modelTestResults[item.id]!.latencyMs,
                          })
                        : $t('admin.ui.llmSettings.connectionOkSimple')
                    }}
                  </span>

                  <span v-if="isDefaultModel(selectedProfile, item.id)" class="pill default-live">
                    {{ $t('admin.ui.llmSettings.currentDefault') }}
                  </span>
                  <button
                    v-else
                    type="button"
                    class="row-btn accent"
                    :disabled="saving || !item.enabled || !selectedProfile.enabled"
                    @click="setModelAsDefault(item)"
                  >
                    {{ $t('admin.ui.llmSettings.setAsDefault') }}
                  </button>

                  <button
                    type="button"
                    role="switch"
                    class="mini-switch"
                    :class="{ on: item.enabled }"
                    :aria-checked="item.enabled"
                    :aria-label="
                      item.enabled
                        ? $t('admin.ui.llmSettings.modelEnabled')
                        : $t('admin.ui.llmSettings.modelDisabled')
                    "
                    :disabled="saving"
                    @click="toggleModelEnabled(item)"
                  >
                    <span class="mini-switch-thumb" />
                  </button>

                  <button
                    type="button"
                    class="row-btn"
                    :disabled="saving || testingModelId === item.id"
                    @click="testSingleModel(item)"
                  >
                    {{
                      testingModelId === item.id
                        ? $t('admin.ui.llmSettings.testingModel')
                        : $t('admin.ui.llmSettings.testModel')
                    }}
                  </button>

                  <button
                    type="button"
                    class="row-btn"
                    :disabled="saving"
                    @click="openEditModelModal(item)"
                  >
                    {{ $t('admin.ui.llmSettings.editModel') }}
                  </button>

                  <button
                    type="button"
                    class="row-btn danger"
                    :disabled="saving"
                    @click="deleteModelRow(item)"
                  >
                    {{ $t('admin.ui.llmSettings.deleteModel') }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section v-else class="provider-detail empty-selection">
          <p>{{ $t('admin.ui.llmSettings.selectProviderPrompt') }}</p>
        </section>
      </div>
    </template>

    <!-- Modals -->
    <ProviderTemplateModal
      :open="templateModalOpen"
      :templates="templates"
      :saving="saving"
      @close="templateModalOpen = false"
      @save="handleAddProviderFromModal"
    />

    <ModelEditorModal
      v-if="selectedProfile"
      :open="modelEditorOpen"
      :provider="selectedProfile.provider"
      :provider-protocol="editProtocol"
      :templates="templates"
      :editing-model="editingModel"
      :existing-model-ids="selectedProfile.models.map((m) => m.id)"
      :saving="saving"
      @close="modelEditorOpen = false"
      @save="handleSaveModelFromModal"
    />

    <ModelFetchModal
      v-if="selectedProfile"
      :open="fetchModalOpen"
      :provider-name="selectedProfile.name"
      :loading="fetchingModels"
      :error="fetchModelsError"
      :models="fetchedModels"
      :existing-model-ids="selectedProfile.models.map((m) => m.id)"
      :saving="saving"
      @close="fetchModalOpen = false"
      @refetch="runFetchRemoteModels"
      @add="handleAddFetchedModels"
    />
  </section>
</template>

<style scoped>
.llm-settings-panel {
  display: grid;
  gap: 18px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  align-content: start;
  padding: clamp(16px, 2.6vw, 32px);
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
}

/* Top bar */
.llm-topbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--color-line);
}

.llm-topbar-copy {
  display: grid;
  gap: 4px;
  min-width: 0;
  max-width: 640px;
}

.llm-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.section-kicker {
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-muted);
}

.llm-live-badge {
  padding: 2px 7px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}

.llm-topbar-copy h2 {
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.015em;
}

.llm-topbar-copy p {
  font-size: 12.5px;
  color: var(--color-muted);
  line-height: 1.55;
}

.llm-topbar-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.global-switch-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
  transition:
    border-color 0.14s,
    background 0.14s;
}

.global-switch-pill.on {
  border-color: color-mix(in srgb, var(--color-ok) 40%, var(--color-line));
  background: color-mix(in srgb, var(--color-ok-soft) 45%, var(--color-surface));
}

.global-switch-label {
  font-weight: 500;
  white-space: nowrap;
}

.switch-track {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 30px;
  height: 17px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-muted) 35%, transparent);
  transition: background 0.16s;
}

.switch-track.on {
  background: var(--color-ok);
}

.switch-thumb {
  width: 13px;
  height: 13px;
  margin-left: 2px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgb(0 0 0 / 25%);
  transition: transform 0.16s;
}

.switch-track.on .switch-thumb {
  transform: translateX(13px);
}

.status-pill {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

.status-pill.ok {
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

.status-pill.muted {
  background: var(--color-surface-subtle);
  color: var(--color-muted);
}

.default-summary-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 6px 11px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-wash);
  font-size: 12px;
  min-width: 0;
}

.default-summary-pill.muted {
  color: var(--color-muted);
}

.summary-dot {
  width: 8px;
  height: 8px;
  flex-shrink: 0;
  border-radius: 50%;
}

.summary-k {
  color: var(--color-muted);
  white-space: nowrap;
}

.summary-v {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--color-ink);
}

.add-provider-cta {
  white-space: nowrap;
}

/* Status banners */
.llm-state {
  padding: 20px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
}

.llm-state.error,
.llm-banner.error {
  border: 1px solid color-mix(in srgb, var(--color-danger) 35%, var(--color-line));
  background: color-mix(in srgb, var(--color-danger) 9%, var(--color-surface));
  color: var(--color-danger);
}

.llm-banner {
  padding: 9px 13px;
  border-radius: 9px;
  font-size: 12.5px;
}

.llm-banner.ok {
  border: 1px solid color-mix(in srgb, var(--color-ok) 35%, var(--color-line));
  background: var(--color-ok-soft);
  color: var(--color-ok);
}

/* Empty state */
.llm-empty-state {
  display: grid;
  justify-items: center;
  gap: 12px;
  padding: 44px 20px;
  border: 1px dashed var(--color-line);
  border-radius: 14px;
  background: var(--color-wash);
  text-align: center;
}

.empty-orbit {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.empty-chip {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  color: #fff;
  font-family: var(--font-family-mono);
  font-size: 12px;
  font-weight: 700;
  box-shadow: var(--shadow-card);
}

.llm-empty-state h3 {
  margin: 0;
  font-size: 16px;
}

.llm-empty-state p {
  max-width: 480px;
  color: var(--color-muted);
  font-size: 13px;
}

/* Master-Detail Grid */
.llm-master-detail {
  display: grid;
  grid-template-columns: minmax(260px, 300px) minmax(0, 1fr);
  gap: 18px;
  align-items: start;
  min-width: 0;
}

/* Left Sidebar */
.provider-sidebar {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding: 14px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-wash);
}

.sidebar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.sidebar-header h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.count-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  padding: 1px 7px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
}

.sidebar-search {
  width: 100%;
  padding: 7px 10px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
}

.sidebar-empty {
  padding: 20px 10px;
  text-align: center;
  color: var(--color-muted);
  font-size: 12px;
}

.provider-list {
  display: grid;
  gap: 8px;
}

.provider-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-surface);
  transition:
    border-color 0.14s,
    box-shadow 0.14s,
    background 0.14s;
}

.provider-card:hover {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
}

.provider-card.selected {
  border-color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent-soft) 55%, var(--color-surface));
  box-shadow: 0 2px 10px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

.provider-card.disabled {
  opacity: 0.72;
}

.provider-card-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
}

.provider-avatar {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  flex-shrink: 0;
  border-radius: 9px;
  color: #fff;
  font-family: var(--font-family-mono);
  font-size: 12px;
  font-weight: 700;
}

.provider-avatar.lg {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  font-size: 14px;
}

.provider-card-body {
  display: grid;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.provider-card-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.provider-card-name {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.provider-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.mini-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 30px;
  height: 17px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-muted) 35%, transparent);
  transition: background 0.16s;
}

.mini-switch.on {
  background: var(--color-accent);
}

.mini-switch-thumb {
  width: 13px;
  height: 13px;
  margin-left: 2px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgb(0 0 0 / 22%);
  transition: transform 0.16s;
}

.mini-switch.on .mini-switch-thumb {
  transform: translateX(13px);
}

.mini-switch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sidebar-add-btn {
  width: 100%;
  padding: 9px 12px;
  border: 1px dashed color-mix(in srgb, var(--color-accent) 55%, var(--color-line));
  border-radius: 9px;
  background: color-mix(in srgb, var(--color-accent-soft) 45%, transparent);
  color: var(--color-accent);
  font-size: 12.5px;
  font-weight: 600;
  transition:
    background 0.14s,
    border-color 0.14s;
}

.sidebar-add-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

/* Right Detail Pane */
.provider-detail {
  display: grid;
  gap: 16px;
  min-width: 0;
}

.provider-detail.empty-selection {
  padding: 40px 20px;
  text-align: center;
  color: var(--color-muted);
  border: 1px dashed var(--color-line);
  border-radius: 12px;
}

.detail-card {
  display: grid;
  gap: 14px;
  min-width: 0;
  padding: 18px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-surface);
}

.detail-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.detail-provider-id {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.detail-provider-titles {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.detail-title-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.detail-title-line h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}

.detail-subtitle {
  font-size: 12px;
  color: var(--color-muted);
}

.docs-link {
  color: var(--color-accent);
  font-size: 11.5px;
  text-decoration: none;
  white-space: nowrap;
}

.docs-link:hover {
  text-decoration: underline;
}

.detail-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.conn-test-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.test-pill {
  padding: 5px 11px;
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

.conn-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  min-width: 0;
}

.field {
  display: grid;
  gap: 5px;
  min-width: 0;
  font-size: 12px;
  color: var(--color-muted);
}

.field.span-2 {
  grid-column: span 2;
}

.field-label-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.field input,
.field select {
  width: 100%;
  min-width: 0;
  padding: 8px 11px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 13px;
}

.field-hint {
  font-size: 11px;
  color: var(--color-muted);
  line-height: 1.45;
}

.key-hint-inline {
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 11px;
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
  min-width: 0;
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

.unsaved-hint {
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--color-warn-soft);
  color: var(--color-warn);
  font-size: 11.5px;
  font-weight: 500;
}

/* Models Section */
.models-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.models-head-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.models-head-title h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}

.models-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.model-search-input {
  width: 190px;
  max-width: 100%;
  padding: 6px 10px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 12px;
}

.recommended-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px dashed var(--color-line);
  border-radius: 10px;
  background: var(--color-wash);
}

.recommended-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-muted);
  white-space: nowrap;
}

.recommended-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.rec-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
  font-weight: 500;
  transition:
    border-color 0.14s,
    background 0.14s,
    color 0.14s;
}

.rec-chip:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.rec-tag {
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
  font-size: 10px;
}

.models-empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--color-muted);
  font-size: 12.5px;
  border: 1px dashed var(--color-line);
  border-radius: 10px;
}

.model-list {
  display: grid;
  gap: 8px;
}

.model-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
  min-width: 0;
  transition:
    border-color 0.14s,
    background 0.14s;
}

.model-row.is-default {
  border-color: color-mix(in srgb, var(--color-accent) 60%, var(--color-line));
  background: color-mix(in srgb, var(--color-accent-soft) 45%, var(--color-panel));
}

.model-row.is-disabled {
  opacity: 0.62;
}

.model-row-info {
  display: grid;
  gap: 5px;
  min-width: 0;
  flex: 1 1 220px;
}

.model-row-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.model-row-title strong {
  font-size: 13.5px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.model-row-title code {
  font-family: var(--font-family-mono);
  font-size: 11.5px;
  color: var(--color-muted);
  overflow-wrap: anywhere;
}

.model-row-title code.id-only {
  display: none;
}

.model-row-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.model-row-error {
  font-size: 11.5px;
  color: var(--color-danger);
}

.model-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* Pills & Buttons */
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

.pill.default-live {
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-weight: 600;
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
  padding: 7px 13px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
  transition:
    background 0.14s,
    border-color 0.14s,
    color 0.14s;
}

.btn.sm {
  padding: 6px 11px;
  font-size: 12px;
}

.btn.lg {
  padding: 10px 18px;
  font-size: 13.5px;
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

.btn.danger-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--color-danger);
}

.btn.danger-ghost:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-danger) 30%, var(--color-line));
  background: color-mix(in srgb, var(--color-danger) 9%, transparent);
}

.btn:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}

.row-btn {
  padding: 4px 9px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
  white-space: nowrap;
  transition:
    border-color 0.14s,
    background 0.14s,
    color 0.14s;
}

.row-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.row-btn.accent {
  border-color: color-mix(in srgb, var(--color-accent) 40%, var(--color-line));
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 500;
}

.row-btn.accent:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.row-btn.danger {
  border-color: transparent;
  background: transparent;
  color: var(--color-danger);
}

.row-btn.danger:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--color-danger) 30%, var(--color-line));
  background: color-mix(in srgb, var(--color-danger) 8%, transparent);
}

.row-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (max-width: 960px) {
  .llm-master-detail {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .llm-settings-panel {
    padding: 14px;
  }
  .detail-card {
    padding: 14px;
  }
  .conn-form {
    grid-template-columns: minmax(0, 1fr);
  }
  .field.span-2 {
    grid-column: auto;
  }
  .default-summary-pill {
    width: 100%;
  }
  .model-search-input {
    width: 100%;
  }
}
</style>
