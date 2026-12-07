<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import type { AppLocale } from '../../i18n';
import {
  formatTargetDisplay,
  isProxyConfigured,
  type ChannelRow,
  type Platform,
  type ProxyType,
  type TargetRow,
} from './model';
import { useNotifyCopy } from './labels';

const props = defineProps<{
  open: boolean;
  platform: Platform;
  editingChannel: ChannelRow | null;
  privateTargets: TargetRow[];
}>();

const emit = defineEmits<{
  close: [];
  saved: [];
}>();

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const { copy } = useNotifyCopy();

const label = ref<string>('');
const botToken = ref<string>('');
const applicationId = ref<string>('');
const apiBase = ref<string>('');
const defaultTargetMode = ref<string>('');
const customDefaultTarget = ref<string>('');
const remarks = ref<string>('');
const channelLocale = ref<AppLocale>(locale.value as AppLocale);

const networkOpen = ref<boolean>(false);
const proxyType = ref<ProxyType>('none');
const proxyHost = ref<string>('');
const proxyPort = ref<string>('');
const proxyUsername = ref<string>('');
const proxyPassword = ref<string>('');

const submitting = ref<boolean>(false);
const modalError = ref<string>('');

const CUSTOM_SENTINEL = '__custom__';

const isEdit = computed<boolean>(() => props.editingChannel !== null);
const hasStoredProxyPassword = computed<boolean>(() => Boolean(props.editingChannel?.hasProxyPassword));
const proxyActive = computed<boolean>(() => proxyType.value !== 'none' && proxyType.value !== '');

const effectiveDefaultTarget = computed<string>(() => {
  if (defaultTargetMode.value === CUSTOM_SENTINEL) return customDefaultTarget.value.trim();
  return defaultTargetMode.value.trim();
});

function populateFromChannel(channel: ChannelRow | null): void {
  modalError.value = '';
  if (!channel) {
    label.value = '';
    botToken.value = '';
    applicationId.value = '';
    apiBase.value = '';
    defaultTargetMode.value = '';
    customDefaultTarget.value = '';
    remarks.value = '';
    channelLocale.value = (locale.value as AppLocale) || 'zh-CN';
    proxyType.value = 'none';
    proxyHost.value = '';
    proxyPort.value = '';
    proxyUsername.value = '';
    proxyPassword.value = '';
    networkOpen.value = false;
    return;
  }

  label.value = channel.label;
  botToken.value = '';
  applicationId.value = channel.applicationId ?? '';
  apiBase.value = (channel.platform === 'telegram' ? channel.apiRoot : channel.apiBase) ?? '';
  remarks.value = channel.remarks ?? '';
  channelLocale.value = channel.locale ?? (locale.value as AppLocale);

  const savedDefault = (channel.defaultTarget ?? '').trim();
  if (!savedDefault) {
    defaultTargetMode.value = '';
    customDefaultTarget.value = '';
  } else if (props.privateTargets.some((target) => target.chatId === savedDefault)) {
    defaultTargetMode.value = savedDefault;
    customDefaultTarget.value = '';
  } else {
    defaultTargetMode.value = CUSTOM_SENTINEL;
    customDefaultTarget.value = savedDefault;
  }

  const rawProxyType = (channel.proxyType ?? '').trim().toLowerCase();
  if (rawProxyType === 'http' || rawProxyType === 'https' || rawProxyType === 'socks5' || rawProxyType === 'socks5h') {
    proxyType.value = rawProxyType;
  } else {
    proxyType.value = 'none';
  }
  proxyHost.value = channel.proxyHost ?? '';
  proxyPort.value = channel.proxyPort && channel.proxyPort > 0 ? String(channel.proxyPort) : '';
  proxyUsername.value = channel.proxyUsername ?? '';
  proxyPassword.value = '';

  networkOpen.value = isProxyConfigured(channel) || Boolean(apiBase.value.trim());
}

watch(
  () => [props.open, props.editingChannel] as const,
  ([open]) => {
    if (open) populateFromChannel(props.editingChannel);
    else modalError.value = '';
  },
  { immediate: true },
);

watch(
  () => props.privateTargets,
  (list) => {
    if (!props.open || defaultTargetMode.value !== CUSTOM_SENTINEL) return;
    const current = customDefaultTarget.value.trim();
    if (!current) return;
    if (list.some((target) => target.chatId === current)) {
      defaultTargetMode.value = current;
      customDefaultTarget.value = '';
    }
  },
);

function handleClose(): void {
  modalError.value = '';
  emit('close');
}

async function handleSubmit(): Promise<void> {
  modalError.value = '';
  if (!label.value.trim()) return;
  if (!isEdit.value && !botToken.value.trim()) return;

  const payload: notifyApi.ChannelInput = {
    platform: props.platform,
    label: label.value.trim(),
    botToken: botToken.value.trim() || undefined,
    applicationId: props.platform === 'discord' ? applicationId.value.trim() : undefined,
    apiRoot: props.platform === 'telegram' ? apiBase.value.trim() : undefined,
    apiBase: props.platform === 'discord' ? apiBase.value.trim() : undefined,
    defaultTarget: effectiveDefaultTarget.value,
    remarks: remarks.value.trim(),
    locale: channelLocale.value,
  };

  if (proxyActive.value) {
    const host = proxyHost.value.trim();
    const portNum = Number(proxyPort.value);
    if (!host || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      networkOpen.value = true;
      modalError.value = copy('proxyHostRequired');
      return;
    }
    payload.proxyType = proxyType.value;
    payload.proxyHost = host;
    payload.proxyPort = portNum;
    payload.proxyUsername = proxyUsername.value.trim();
    if (proxyPassword.value.trim()) {
      payload.proxyPassword = proxyPassword.value.trim();
    }
  } else if (props.editingChannel && isProxyConfigured(props.editingChannel)) {
    // Explicitly clear previously configured proxy settings.
    payload.proxyType = 'none';
    payload.proxyHost = '';
    payload.proxyPort = 0;
    payload.proxyUsername = '';
    payload.clearProxyPassword = true;
  }

  submitting.value = true;
  try {
    await notifyApi.saveChannel(props.editingChannel?.id ?? null, payload);
    emit('saved');
  } catch (error: unknown) {
    modalError.value = localizedError(error);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="
      isEdit ? t('admin.ui.telegram.phase1.editChannelTitle') : t('admin.ui.telegram.phase1.createChannelTitle')
    "
    width="min(680px, 100%)"
    form-id="notify-channel-form"
    @close="handleClose"
    @submit="handleSubmit"
  >
    <div class="modal-form">
      <div class="row">
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelLabel') }}</span>
          <input
            v-model="label"
            class="tg-input"
            autocomplete="off"
            required
            :placeholder="$t('admin.ui.telegram.phase1.channelLabel')"
          />
        </label>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelToken') }}</span>
          <input
            v-model="botToken"
            class="tg-input"
            type="password"
            autocomplete="new-password"
            :required="!isEdit"
            :placeholder="
              isEdit
                ? $t('admin.ui.telegram.phase1.channelTokenKeep')
                : $t('admin.ui.telegram.phase1.channelToken')
            "
          />
        </label>
        <label v-if="platform === 'discord'" class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.discordApplicationId') }}</span>
          <input
            v-model="applicationId"
            class="tg-input"
            inputmode="numeric"
            autocomplete="off"
            :placeholder="$t('admin.ui.telegram.phase1.discordApplicationId')"
          />
        </label>
      </div>

      <div class="row">
        <div class="modal-field">
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.defaultTarget') }}</span>
            <select v-model="defaultTargetMode" class="tg-input">
              <option value="">{{ copy('defaultTargetAuto') }}</option>
              <option v-for="target in privateTargets" :key="target.id" :value="target.chatId">
                {{ formatTargetDisplay(target) }}
              </option>
              <option :value="CUSTOM_SENTINEL">{{ copy('defaultTargetCustom') }}</option>
            </select>
          </label>
          <input
            v-if="defaultTargetMode === CUSTOM_SENTINEL"
            v-model="customDefaultTarget"
            class="tg-input"
            autocomplete="off"
            :placeholder="copy('defaultTargetCustomPlaceholder')"
          />
          <small class="modal-field-hint">{{ $t('admin.ui.telegram.phase1.defaultTargetHint') }}</small>
        </div>

        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelLocale') }}</span>
          <select v-model="channelLocale" class="tg-input">
            <option value="zh-CN">{{ $t('common.chinese') }}</option>
            <option value="en">{{ $t('common.english') }}</option>
          </select>
        </label>
      </div>

      <label class="modal-field">
        <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.channelRemarks') }}</span>
        <input
          v-model="remarks"
          class="tg-input"
          autocomplete="off"
          :placeholder="$t('admin.ui.telegram.phase1.channelRemarks')"
        />
      </label>

      <div class="collapsible-panel">
        <button
          type="button"
          class="collapsible-toggle"
          :aria-expanded="networkOpen"
          @click="networkOpen = !networkOpen"
        >
          <span>{{ copy('networkProxySection') }}</span>
          <span v-if="proxyActive" class="data-chip keyword-chip">{{ proxyType.toUpperCase() }}</span>
          <span class="collapsible-caret">{{ networkOpen ? '▾' : '▸' }}</span>
        </button>

        <div v-if="networkOpen" class="collapsible-body">
          <div class="row">
            <label class="modal-field">
              <span class="modal-field-label">{{ copy('proxyType') }}</span>
              <select v-model="proxyType" class="tg-input">
                <option value="none">{{ copy('proxyNone') }}</option>
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
                <option value="socks5">SOCKS5</option>
                <option value="socks5h">SOCKS5H</option>
              </select>
            </label>
            <label class="modal-field">
              <span class="modal-field-label">{{
                platform === 'telegram'
                  ? $t('admin.ui.telegram.phase1.telegramApiRoot')
                  : $t('admin.ui.telegram.phase1.discordApiBase')
              }}</span>
              <input
                v-model="apiBase"
                class="tg-input"
                type="url"
                autocomplete="url"
                :placeholder="
                  platform === 'telegram'
                    ? $t('admin.ui.telegram.phase1.telegramApiRoot')
                    : $t('admin.ui.telegram.phase1.discordApiBase')
                "
              />
            </label>
          </div>

          <template v-if="proxyActive">
            <div class="row">
              <label class="modal-field">
                <span class="modal-field-label">{{ copy('proxyHost') }}</span>
                <input
                  v-model="proxyHost"
                  class="tg-input"
                  autocomplete="off"
                  required
                  :placeholder="copy('proxyHostPlaceholder')"
                />
              </label>
              <label class="modal-field">
                <span class="modal-field-label">{{ copy('proxyPort') }}</span>
                <input
                  v-model="proxyPort"
                  class="tg-input"
                  type="number"
                  min="1"
                  max="65535"
                  step="1"
                  required
                  :placeholder="copy('proxyPortPlaceholder')"
                />
              </label>
            </div>
            <div class="row">
              <label class="modal-field">
                <span class="modal-field-label">{{ copy('proxyUsername') }}</span>
                <input v-model="proxyUsername" class="tg-input" autocomplete="off" />
              </label>
              <label class="modal-field">
                <span class="modal-field-label">{{ copy('proxyPassword') }}</span>
                <input
                  v-model="proxyPassword"
                  class="tg-input"
                  type="password"
                  autocomplete="new-password"
                  :placeholder="hasStoredProxyPassword ? copy('proxyPasswordKeep') : ''"
                />
              </label>
            </div>
          </template>
        </div>
      </div>
    </div>

    <template #footer>
      <div v-if="modalError" class="feedback modal-feedback" role="alert" aria-live="polite">
        {{ modalError }}
      </div>
      <button class="tg-btn ghost" type="button" @click="handleClose">
        {{ isEdit ? $t('admin.ui.telegram.phase1.cancelEdit') : $t('common.close') }}
      </button>
      <button class="tg-btn" type="submit" form="notify-channel-form" :disabled="submitting">
        {{
          isEdit ? $t('admin.ui.telegram.phase1.updateChannel') : $t('admin.ui.telegram.phase1.createChannel')
        }}
      </button>
    </template>
  </ModalDialog>
</template>
