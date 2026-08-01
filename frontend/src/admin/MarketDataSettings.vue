<script setup lang="ts">
import { onMounted, ref, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  getMarketDataSettings,
  MARKET_DATA_ASSET_TYPES,
  MARKET_DATA_PROVIDERS,
  MARKET_DATA_ROUTE_PROVIDERS,
  updateMarketDataSettings,
  type MarketDataAssetType,
  type MarketDataProvider,
  type MarketDataSettingsResponse,
} from '../api/marketData';
import { localizedError } from '../utils/api';

interface ProviderForm {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  apiKeyHint: string | null;
  clearApiKey: boolean;
}

const { t } = useI18n({ useScope: 'global' });
const settings: Ref<MarketDataSettingsResponse | null> = ref<MarketDataSettingsResponse | null>(null);
const enabled: Ref<boolean> = ref<boolean>(false);
const routes: Ref<Record<MarketDataAssetType, MarketDataProvider>> = ref({
  stock: 'twelvedata', gold: 'twelvedata', future: 'massive', crypto: 'binance',
});
const providers: Ref<Record<MarketDataProvider, ProviderForm>> = ref({
  twelvedata: { enabled: false, baseUrl: '', apiKey: '', apiKeyHint: null, clearApiKey: false },
  massive: { enabled: false, baseUrl: '', apiKey: '', apiKeyHint: null, clearApiKey: false },
  binance: { enabled: false, baseUrl: '', apiKey: '', apiKeyHint: null, clearApiKey: false },
});
const loading: Ref<boolean> = ref<boolean>(true);
const saving: Ref<boolean> = ref<boolean>(false);
const errorMessage: Ref<string> = ref<string>('');
const feedback: Ref<string> = ref<string>('');

const assetLabels: Readonly<Record<MarketDataAssetType, string>> = {
  stock: 'admin.ui.marketData.stock',
  gold: 'admin.ui.marketData.gold',
  future: 'admin.ui.marketData.future',
  crypto: 'admin.ui.marketData.crypto',
};
const providerLabels: Readonly<Record<MarketDataProvider, string>> = {
  twelvedata: 'Twelve Data', massive: 'Massive', binance: 'Binance',
};

function applySettings(response: MarketDataSettingsResponse): void {
  settings.value = response;
  enabled.value = response.enabled;
  routes.value = { ...response.routes };
  providers.value = Object.fromEntries(MARKET_DATA_PROVIDERS.map((provider: MarketDataProvider) => {
    const current = response.providers[provider];
    return [provider, {
      enabled: current.enabled,
      baseUrl: current.baseUrl,
      apiKey: '',
      apiKeyHint: current.apiKeyHint,
      clearApiKey: false,
    }];
  })) as Record<MarketDataProvider, ProviderForm>;
}

function clearProviderApiKey(provider: MarketDataProvider): void {
  providers.value[provider].apiKey = '';
  providers.value[provider].clearApiKey = true;
}

function keepProviderApiKey(provider: MarketDataProvider): void {
  providers.value[provider].clearApiKey = false;
}

async function load(): Promise<void> {
  loading.value = true;
  errorMessage.value = '';
  try {
    applySettings(await getMarketDataSettings());
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.marketData.loadFailed');
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  saving.value = true;
  errorMessage.value = '';
  feedback.value = '';
  try {
    const response = await updateMarketDataSettings({
      enabled: enabled.value,
      routes: { ...routes.value },
      providers: Object.fromEntries(MARKET_DATA_PROVIDERS.map((provider: MarketDataProvider) => {
        const current = providers.value[provider];
        return [provider, {
          enabled: current.enabled,
          baseUrl: current.baseUrl.trim(),
          ...(current.clearApiKey
            ? { apiKey: null }
            : current.apiKey.trim() ? { apiKey: current.apiKey.trim() } : {}),
        }];
      })),
    });
    applySettings(response);
    feedback.value = t('admin.ui.marketData.saved');
  } catch (error: unknown) {
    errorMessage.value = localizedError(error, 'admin.ui.marketData.saveFailed');
  } finally {
    saving.value = false;
  }
}

onMounted((): void => { void load(); });
</script>

<template>
  <section class="market-data-panel">
    <header class="market-data-header">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.marketData.kicker') }}</div>
        <h2>{{ $t('admin.ui.marketData.title') }}</h2>
        <p>{{ $t('admin.ui.marketData.description') }}</p>
      </div>
      <span class="market-data-badge">{{ $t('admin.ui.marketData.readOnly') }}</span>
    </header>

    <div v-if="loading" class="market-data-state">{{ $t('common.loading') }}</div>
    <div v-else-if="errorMessage && !settings" class="market-data-state error">{{ errorMessage }}</div>
    <form v-else class="market-data-form" @submit.prevent="save">
      <label class="market-data-toggle">
        <input v-model="enabled" type="checkbox" :disabled="saving" />
        <span>{{ enabled ? $t('admin.ui.marketData.enabled') : $t('admin.ui.marketData.disabled') }}</span>
      </label>

      <div class="market-data-routes">
        <div class="market-data-section-title">{{ $t('admin.ui.marketData.routes') }}</div>
        <label v-for="assetType in MARKET_DATA_ASSET_TYPES" :key="assetType" class="market-data-field">
          <span>{{ $t(assetLabels[assetType]) }}</span>
          <select v-model="routes[assetType]" :disabled="saving">
            <option v-for="provider in MARKET_DATA_ROUTE_PROVIDERS[assetType]" :key="provider" :value="provider">{{ providerLabels[provider] }}</option>
          </select>
        </label>
      </div>

      <div class="market-data-providers">
        <div class="market-data-section-title">{{ $t('admin.ui.marketData.providers') }}</div>
        <article v-for="provider in MARKET_DATA_PROVIDERS" :key="provider" class="market-data-provider">
          <div class="market-data-provider-head">
            <strong>{{ providerLabels[provider] }}</strong>
            <label class="market-data-toggle">
              <input v-model="providers[provider].enabled" type="checkbox" :disabled="saving" />
              <span>{{ providers[provider].enabled ? $t('admin.ui.marketData.providerEnabled') : $t('admin.ui.marketData.providerDisabled') }}</span>
            </label>
          </div>
          <label class="market-data-field">
            <span>{{ $t('admin.ui.marketData.baseUrl') }}</span>
            <input v-model="providers[provider].baseUrl" type="url" autocomplete="off" spellcheck="false" :disabled="saving" />
          </label>
          <label class="market-data-field">
            <span>{{ $t('admin.ui.marketData.apiKey') }}</span>
            <input v-model="providers[provider].apiKey" type="password" autocomplete="new-password" :placeholder="providers[provider].apiKeyHint ? $t('admin.ui.marketData.keyStoredPlaceholder', { hint: providers[provider].apiKeyHint }) : $t('admin.ui.marketData.keyPlaceholder')" :disabled="saving || providers[provider].clearApiKey" @input="providers[provider].clearApiKey = false" />
          </label>
          <p v-if="providers[provider].apiKeyHint" class="market-data-key-status" role="status">
            {{ providers[provider].clearApiKey ? $t('admin.ui.marketData.keyWillBeCleared') : $t('admin.ui.marketData.keyStored', { hint: providers[provider].apiKeyHint }) }}
          </p>
          <button v-if="providers[provider].apiKeyHint && !providers[provider].clearApiKey" class="market-data-clear-key" type="button" :disabled="saving" @click="clearProviderApiKey(provider)">{{ $t('admin.ui.marketData.clearKey') }}</button>
          <button v-else-if="providers[provider].clearApiKey" class="market-data-clear-key" type="button" :disabled="saving" @click="keepProviderApiKey(provider)">{{ $t('admin.ui.marketData.keepKey') }}</button>
        </article>
      </div>

      <p class="market-data-help">{{ $t('admin.ui.marketData.help') }}</p>
      <div v-if="feedback" class="market-data-feedback" role="status">{{ feedback }}</div>
      <div v-if="errorMessage" class="market-data-state error" role="alert">{{ errorMessage }}</div>
      <button class="market-data-save" type="submit" :disabled="saving">
        {{ saving ? $t('admin.ui.marketData.saving') : $t('admin.ui.marketData.save') }}
      </button>
    </form>
  </section>
</template>

<style scoped>
.market-data-panel { display: grid; gap: 18px; min-height: 100%; padding: clamp(20px, 4vw, 46px); border: 1px solid var(--color-line); border-radius: var(--radius-md); background: var(--color-panel); }
.market-data-header { display: flex; justify-content: space-between; gap: 20px; align-items: flex-start; }
.market-data-header h2 { margin: 4px 0 6px; font-size: 22px; }
.market-data-header p, .market-data-help { max-width: 760px; color: var(--color-muted); font-size: 12px; line-height: 1.6; }
.market-data-badge { padding: 5px 8px; border: 1px solid var(--color-accent); border-radius: 5px; color: var(--color-accent); font-size: 10px; white-space: nowrap; }
.market-data-form { display: grid; gap: 16px; max-width: 900px; }
.market-data-toggle { display: flex; align-items: center; gap: 8px; color: var(--color-ink); font-size: 12px; }
.market-data-section-title { color: var(--color-ink); font-size: 13px; font-weight: 700; }
.market-data-routes, .market-data-providers { display: grid; gap: 10px; padding: 14px; border: 1px solid var(--color-line); border-radius: 7px; }
.market-data-routes { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.market-data-routes .market-data-section-title { grid-column: 1 / -1; }
.market-data-field { display: grid; gap: 6px; color: var(--color-muted); font-size: 11px; }
.market-data-field input, .market-data-field select { width: 100%; padding: 9px 10px; border: 1px solid var(--color-line); border-radius: 5px; background: var(--color-surface); color: var(--color-ink); font: inherit; }
.market-data-provider { display: grid; gap: 10px; padding-top: 10px; border-top: 1px solid var(--color-line); }
.market-data-provider:first-of-type { border-top: 0; padding-top: 0; }
.market-data-provider-head { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
.market-data-key-status { margin: -4px 0 0; color: var(--color-accent); font-family: var(--font-family-mono); font-size: 10px; }
.market-data-clear-key { justify-self: start; padding: 4px 0; border: 0; background: transparent; color: var(--color-danger); font: inherit; font-size: 10px; cursor: pointer; }
.market-data-help { margin: 0; }
.market-data-save { justify-self: start; padding: 10px 18px; border: 0; border-radius: 5px; background: var(--color-accent); color: white; font-size: 12px; cursor: pointer; }
.market-data-feedback { color: var(--color-accent); font-size: 11px; }
.market-data-state { color: var(--color-muted); font-size: 12px; }
.market-data-state.error { color: var(--color-danger); }
button:disabled { opacity: .55; cursor: wait; }
@media (max-width: 780px) { .market-data-routes { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
