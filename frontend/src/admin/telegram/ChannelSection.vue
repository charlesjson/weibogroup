<script setup lang="ts">
import { useI18n, type Composer } from 'vue-i18n';
import { formatNumber, formatTime } from '../../utils/format';
import AdminIcon from '../AdminIcon.vue';
import type { ChannelRow, Platform } from './model';

defineProps<{
  channels: ChannelRow[];
  platform: Platform;
  busy: boolean;
  testState: Record<string, { message: string; tone: 'pending' | 'ok' | 'error' }>;
}>();
const emit = defineEmits<{
  create: [];
  edit: [channel: ChannelRow];
  test: [channel: ChannelRow];
  toggle: [channel: ChannelRow];
  delete: [channel: ChannelRow];
}>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const platformLabel = (value: string): string =>
  value === 'telegram' ? 'Telegram' : value === 'discord' ? 'Discord' : value;
const actionAria = (action: string, name: string): string =>
  t('admin.ui.telegram.phase1.entityActionAria', { action, name });
</script>

<template>
  <div class="entity-section">
    <header class="entity-section-head">
      <div class="entity-section-copy">
        <span class="entity-kicker">{{ platformLabel(platform) }}</span>
        <h2>{{ $t('admin.ui.telegram.phase1.sections.channels') }}</h2>
        <p>{{ $t('admin.ui.telegram.phase1.channelsDescription') }}</p>
      </div>
      <div class="entity-section-actions">
        <span class="entity-count">{{
          $t('admin.ui.telegram.phase1.itemsCount', { count: channels.length })
        }}</span>
        <button class="tg-btn" :disabled="busy" @click="emit('create')">
          {{ $t('admin.ui.telegram.phase1.createChannel') }}
        </button>
      </div>
    </header>

    <div v-if="!channels.length" class="empty">{{ $t('admin.ui.telegram.phase1.noChannels') }}</div>
    <div v-else class="entity-card-grid">
      <article
        v-for="channel in channels"
        :key="channel.id"
        class="route-row entity-card channel-card"
        :class="{ 'is-off': !channel.enabled }"
      >
        <header class="entity-card-head">
          <div class="entity-avatar" :class="`platform-${channel.platform}`" aria-hidden="true">
            <AdminIcon :name="channel.platform === 'telegram' ? 'notify' : 'cloud'" />
          </div>
          <div class="entity-identity">
            <h3>{{ channel.label }}</h3>
            <p>{{ platformLabel(channel.platform) }} · #{{ formatNumber(channel.id) }}</p>
          </div>
          <span class="state-pill" :class="channel.enabled ? 'on' : 'off'"
            ><i></i
            >{{
              channel.enabled
                ? $t('admin.ui.telegram.phase1.enabled')
                : $t('admin.ui.telegram.phase1.disabled')
            }}</span
          >
          <span
            v-if="channel.platform === 'telegram' && channel.pollingStatus"
            class="state-pill"
            :class="
              channel.pollingStatus.sessionStatus === 'active' &&
              channel.pollingStatus.breakerState === 'closed'
                ? 'on'
                : 'off'
            "
            ><i></i
            >{{
              channel.pollingStatus.sessionStatus === 'active'
                ? $t('admin.ui.telegram.pollerActive')
                : $t('admin.ui.telegram.pollerDegraded')
            }}</span
          >
        </header>
        <dl class="entity-meta-grid">
          <div>
            <dt>{{ $t('admin.ui.telegram.phase1.channelToken') }}</dt>
            <dd class="mono-value">{{ channel.botToken }}</dd>
          </div>
          <div v-if="channel.defaultTarget">
            <dt>{{ $t('admin.ui.telegram.phase1.defaultTarget') }}</dt>
            <dd>{{ channel.defaultTarget }}</dd>
          </div>
          <div v-if="channel.remarks" class="meta-wide">
            <dt>{{ $t('admin.ui.telegram.phase1.channelRemarks') }}</dt>
            <dd>{{ channel.remarks }}</dd>
          </div>
        </dl>
        <small
          v-if="channel.platform === 'telegram' && channel.pollingStatus?.lastPollOkAt"
          class="mono-value"
          >{{ $t('admin.ui.telegram.pollerLastSuccess') }}:
          {{ formatTime(channel.pollingStatus.lastPollOkAt) }}</small
        >
        <div
          v-if="testState[channel.platform + ':' + channel.id]"
          class="entity-notice"
          :class="testState[channel.platform + ':' + channel.id].tone"
          role="status"
          aria-live="polite"
        >
          <i></i>{{ testState[channel.platform + ':' + channel.id].message }}
        </div>
        <footer class="entity-card-actions">
          <button
            class="entity-action"
            :aria-label="actionAria(t('admin.ui.telegram.phase1.edit'), channel.label)"
            @click="emit('edit', channel)"
          >
            {{ $t('admin.ui.telegram.phase1.edit') }}
          </button>
          <button
            class="entity-action"
            :aria-label="actionAria(t('admin.ui.telegram.phase1.test'), channel.label)"
            @click="emit('test', channel)"
          >
            {{ $t('admin.ui.telegram.phase1.test') }}
          </button>
          <button
            class="entity-action"
            :aria-label="
              actionAria(
                t(channel.enabled ? 'admin.ui.telegram.phase1.disable' : 'admin.ui.telegram.phase1.enable'),
                channel.label,
              )
            "
            @click="emit('toggle', channel)"
          >
            {{
              channel.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable')
            }}
          </button>
          <button
            class="entity-action danger"
            :aria-label="actionAria(t('admin.ui.telegram.phase1.delete'), channel.label)"
            @click="emit('delete', channel)"
          >
            {{ $t('admin.ui.telegram.phase1.delete') }}
          </button>
        </footer>
      </article>
    </div>
  </div>
</template>
