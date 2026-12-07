<script setup lang="ts">
import { computed } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { formatNumber, formatTime } from '../../utils/format';
import AdminIcon from '../AdminIcon.vue';
import {
  formatProxySummary,
  isProxyConfigured,
  normalizeBotUsername,
  parseTimestampSeconds,
  resolveChannelBotUsername,
  resolvePollerState,
  type ChannelRow,
  type Platform,
  type PollerState,
} from './model';
import { createNotificationLabels, useNotifyCopy } from './labels';

export interface ChannelTestNotice {
  message: string;
  tone: 'pending' | 'ok' | 'error';
  botUsername?: string;
  botName?: string;
}

const props = defineProps<{
  channels: ChannelRow[];
  platform: Platform;
  busy: boolean;
  testState: Record<string, ChannelTestNotice>;
}>();

const emit = defineEmits<{
  create: [];
  edit: [channel: ChannelRow];
  test: [channel: ChannelRow];
  toggle: [channel: ChannelRow];
  delete: [channel: ChannelRow];
}>();

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const labels = createNotificationLabels(t, () => String(locale.value));
const { copy } = useNotifyCopy();

const actionAria = (action: string, name: string): string =>
  t('admin.ui.telegram.phase1.entityActionAria', { action, name });

function channelKey(channel: ChannelRow): string {
  return `${channel.platform}:${channel.id}`;
}

function healthPillClass(state: PollerState): string {
  switch (state) {
    case 'active':
      return 'on';
    case 'degraded':
      return 'warn';
    case 'offline':
      return 'err';
    default:
      return 'off';
  }
}

function lastBeatTimestamp(channel: ChannelRow): number | null {
  return (
    parseTimestampSeconds(channel.lastBeatAt) ??
    parseTimestampSeconds(channel.pollingStatus?.lastPollOkAt ?? null)
  );
}

function healthTooltip(channel: ChannelRow, health: PollerState, beat: number | null): string {
  const parts: string[] = [labels.pollerState(health)];
  if (beat) parts.push(`${copy('pollerLastBeat')}: ${formatTime(beat)}`);
  if (channel.consecutiveFailures && channel.consecutiveFailures > 0) {
    parts.push(copy('pollerFailures', { count: channel.consecutiveFailures }));
  }
  const retry = parseTimestampSeconds(channel.nextRetryAt);
  if (retry) parts.push(`${copy('pollerNextRetry')}: ${formatTime(retry)}`);
  if (channel.lastError) parts.push(channel.lastError);
  return parts.join(' · ');
}

const channelCards = computed(() =>
  props.channels.map((channel) => {
    const key = channelKey(channel);
    const test = props.testState[key];
    const health = resolvePollerState(channel);
    const lastBeat = lastBeatTimestamp(channel);
    const proxySummary = formatProxySummary(channel);
    return {
      channel,
      key,
      botUsername: resolveChannelBotUsername(channel, test?.botUsername),
      health,
      healthClass: healthPillClass(health),
      healthTitle: healthTooltip(channel, health, lastBeat),
      proxyConfigured: isProxyConfigured(channel),
      proxySummary,
      lastBeat,
      hasHealthDetail:
        channel.platform === 'telegram' &&
        Boolean(lastBeat || (channel.consecutiveFailures && channel.consecutiveFailures > 0) || channel.lastError),
      test,
      testBotUsername: normalizeBotUsername(test?.botUsername),
    };
  }),
);
</script>

<template>
  <div class="entity-section">
    <header class="entity-section-head">
      <div class="entity-section-copy">
        <span class="entity-kicker">{{ labels.platform(platform) }}</span>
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
        v-for="card in channelCards"
        :key="card.channel.id"
        class="route-row entity-card channel-card"
        :class="{ 'is-off': !card.channel.enabled }"
      >
        <header class="entity-card-head">
          <div class="entity-avatar" :class="`platform-${card.channel.platform}`" aria-hidden="true">
            <AdminIcon :name="card.channel.platform === 'telegram' ? 'notify' : 'cloud'" />
          </div>
          <div class="entity-identity">
            <h3>{{ card.channel.label }}</h3>
            <p>
              <span>{{ labels.platform(card.channel.platform) }} · #{{ formatNumber(card.channel.id) }}</span>
              <template v-if="card.botUsername">
                ·
                <a
                  :href="`https://t.me/${card.botUsername}`"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="bot-handle-link"
                >
                  @{{ card.botUsername }}
                </a>
              </template>
            </p>
          </div>
          <div class="channel-badges">
            <span class="state-pill" :class="card.channel.enabled ? 'on' : 'off'">
              <i></i
              >{{
                card.channel.enabled
                  ? $t('admin.ui.telegram.phase1.enabled')
                  : $t('admin.ui.telegram.phase1.disabled')
              }}
            </span>
            <span
              v-if="card.channel.platform === 'telegram'"
              class="state-pill"
              :class="card.healthClass"
              :title="card.healthTitle"
            >
              <i></i>{{ labels.pollerState(card.health) }}
            </span>
            <span
              v-if="card.proxyConfigured"
              class="data-chip proxy-chip"
              :title="card.proxySummary || copy('proxyConfigured')"
            >
              {{ copy('proxyConfigured') }}
            </span>
          </div>
        </header>

        <dl class="entity-meta-grid">
          <div>
            <dt>{{ $t('admin.ui.telegram.phase1.channelToken') }}</dt>
            <dd class="mono-value">{{ card.channel.botToken }}</dd>
          </div>
          <div v-if="card.channel.defaultTarget">
            <dt>{{ $t('admin.ui.telegram.phase1.defaultTarget') }}</dt>
            <dd class="mono-value">{{ card.channel.defaultTarget }}</dd>
          </div>
          <div v-if="card.proxySummary">
            <dt>{{ copy('proxyType') }}</dt>
            <dd class="mono-value">{{ card.proxySummary }}</dd>
          </div>
          <div v-if="card.channel.remarks" class="meta-wide">
            <dt>{{ $t('admin.ui.telegram.phase1.channelRemarks') }}</dt>
            <dd>{{ card.channel.remarks }}</dd>
          </div>
        </dl>

        <div
          v-if="card.hasHealthDetail"
          class="channel-health-detail"
          :class="{
            'is-error': card.health === 'offline' || card.health === 'degraded',
          }"
        >
          <span v-if="card.lastBeat" class="mono-value">
            {{ copy('pollerLastBeat') }}: {{ formatTime(card.lastBeat) }}
          </span>
          <span v-if="card.channel.consecutiveFailures && card.channel.consecutiveFailures > 0">
            · {{ copy('pollerFailures', { count: card.channel.consecutiveFailures }) }}
          </span>
          <span v-if="card.channel.lastError" class="health-error-text"> · {{ card.channel.lastError }} </span>
        </div>

        <div
          v-if="card.test"
          class="entity-notice"
          :class="card.test.tone"
          role="status"
          aria-live="polite"
        >
          <i></i>
          <span>{{ card.test.message }}</span>
          <a
            v-if="card.test.tone === 'ok' && card.testBotUsername"
            :href="`https://t.me/${card.testBotUsername}`"
            target="_blank"
            rel="noopener noreferrer"
            class="bot-handle-link"
          >
            t.me/{{ card.testBotUsername }}
          </a>
        </div>

        <footer class="entity-card-actions">
          <button
            class="entity-action"
            :disabled="busy"
            :aria-label="actionAria(t('admin.ui.telegram.phase1.edit'), card.channel.label)"
            @click="emit('edit', card.channel)"
          >
            {{ $t('admin.ui.telegram.phase1.edit') }}
          </button>
          <button
            class="entity-action"
            :disabled="busy || card.test?.tone === 'pending'"
            :aria-label="actionAria(t('admin.ui.telegram.phase1.test'), card.channel.label)"
            @click="emit('test', card.channel)"
          >
            {{ $t('admin.ui.telegram.phase1.test') }}
          </button>
          <button
            class="entity-action"
            :disabled="busy"
            :aria-label="
              actionAria(
                t(card.channel.enabled ? 'admin.ui.telegram.phase1.disable' : 'admin.ui.telegram.phase1.enable'),
                card.channel.label,
              )
            "
            @click="emit('toggle', card.channel)"
          >
            {{
              card.channel.enabled
                ? $t('admin.ui.telegram.phase1.disable')
                : $t('admin.ui.telegram.phase1.enable')
            }}
          </button>
          <button
            class="entity-action danger"
            :disabled="busy"
            :aria-label="actionAria(t('admin.ui.telegram.phase1.delete'), card.channel.label)"
            @click="emit('delete', card.channel)"
          >
            {{ $t('admin.ui.telegram.phase1.delete') }}
          </button>
        </footer>
      </article>
    </div>
  </div>
</template>
