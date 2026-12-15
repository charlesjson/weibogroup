<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { formatNumber, formatTime } from '../../utils/format';
import { copyToClipboard } from '../../utils/clipboard';
import {
  authCodeState,
  buildBindCommand,
  buildTelegramDeepLink,
  grantScopeLabel,
  type AuthCodeRow,
  type AuthCodeState,
  type GrantOverview,
  type GrantRow,
} from './model';
import { createNotificationLabels, useNotifyCopy } from './labels';

const props = defineProps<{
  heading: string;
  busy: boolean;
  grants: GrantRow[];
  authCodes: AuthCodeRow[];
  sessionCodes?: Record<number, string>;
  botUsername?: string;
  grantDisplay: (grant: GrantRow) => string;
  overview: GrantOverview | null;
}>();

const emit = defineEmits<{
  createCode: [];
  createGrant: [];
  revokeCode: [code: AuthCodeRow];
  updateLevel: [grant: GrantRow, level: string];
  showOverview: [grant: GrantRow];
  closeOverview: [];
  toggle: [grant: GrantRow];
  delete: [grant: GrantRow];
}>();

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const labels = createNotificationLabels(t, () => String(locale.value));
const { copy } = useNotifyCopy();

const showInactiveCodes = ref<boolean>(false);
const copiedKey = ref<string>('');
let copyTimer: ReturnType<typeof setTimeout> | undefined;

onUnmounted(() => {
  if (copyTimer) clearTimeout(copyTimer);
});

const annotatedCodes = computed(() =>
  props.authCodes.map((code) => {
    const state = authCodeState(code);
    const plaintextCode = state === 'active' ? plaintextCodeFor(code) : '';
    const deepLink = plaintextCode ? deepLinkFor(plaintextCode) : '';
    return {
      code,
      state,
      plaintextCode,
      deepLink,
    };
  }),
);

const inactiveCount = computed<number>(
  () => annotatedCodes.value.filter((item) => item.state !== 'active').length,
);

const visibleCodes = computed(() =>
  showInactiveCodes.value
    ? annotatedCodes.value
    : annotatedCodes.value.filter((item) => item.state === 'active'),
);

function codeStatusClass(state: AuthCodeState): string {
  if (state === 'active') return 'on';
  if (state === 'exhausted') return 'warn';
  return 'off';
}

function plaintextCodeFor(row: AuthCodeRow): string {
  const fromSession = props.sessionCodes?.[row.id];
  if (fromSession) return fromSession;
  if (row.code && !row.code.includes('*')) return row.code;
  return '';
}

function deepLinkFor(code: string): string {
  return props.botUsername ? buildTelegramDeepLink(props.botUsername, code) : '';
}

async function copyText(text: string, key: string): Promise<void> {
  if (!text) return;
  try {
    await copyToClipboard(text);
  } catch {
    return;
  }
  copiedKey.value = key;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copiedKey.value = '';
  }, 1800);
}
</script>

<template>
  <div class="entity-section">
    <header class="entity-section-head">
      <div class="entity-section-copy">
        <span class="entity-kicker">{{ heading }}</span>
        <h2>{{ $t('admin.ui.telegram.phase1.whitelist') }}</h2>
        <p>{{ $t('admin.ui.telegram.phase1.whitelistDescription') }}</p>
      </div>
      <div class="entity-section-actions">
        <span class="entity-count">{{
          $t('admin.ui.telegram.phase1.itemsCount', { count: grants.length })
        }}</span>
        <button class="tg-btn ghost" :disabled="busy" @click="emit('createCode')">
          {{ $t('admin.ui.telegram.phase1.generateCodeTitle') }}
        </button>
        <button class="tg-btn" :disabled="busy" @click="emit('createGrant')">
          {{ $t('admin.ui.telegram.phase1.addGrantTitle') }}
        </button>
      </div>
    </header>

    <section class="entity-subsection">
      <header class="entity-subsection-head">
        <div>
          <h3>{{ $t('admin.ui.telegram.phase1.authCodes') }}</h3>
          <p>{{ $t('admin.ui.telegram.phase1.authCodesDescription') }}</p>
        </div>
        <div class="subsection-controls">
          <label v-if="inactiveCount > 0" class="checkbox compact-checkbox">
            <input v-model="showInactiveCodes" type="checkbox" />
            <span>{{ copy('showInactiveCodes', { count: inactiveCount }) }}</span>
          </label>
          <span class="entity-count">{{ formatNumber(visibleCodes.length) }}</span>
        </div>
      </header>

      <div v-if="!authCodes.length" class="empty empty-inline">
        {{ $t('admin.ui.telegram.phase1.noAuthCodes') }}
      </div>
      <div v-else-if="!visibleCodes.length" class="empty empty-inline">
        {{ copy('allCodesInactiveHint') }}
      </div>
      <div v-else class="entity-list compact-list">
        <article
          v-for="{ code, state, plaintextCode, deepLink } in visibleCodes"
          :key="code.id"
          class="auth-code-row entity-list-row"
          :class="{ 'is-off': state !== 'active' }"
        >
          <div class="entity-avatar small key-avatar" aria-hidden="true">K</div>
          <div class="entity-identity">
            <h3>
              <code>{{ code.code }}</code>
            </h3>
            <p>{{ code.note || `#${code.id}` }}</p>
          </div>
          <div class="auth-code-stats">
            <span class="state-pill" :class="codeStatusClass(state)">
              <i></i>{{ labels.authCodeStatus(state) }}
            </span>
            <span class="level-pill">{{ labels.accessLevel(code.level) }}</span>
            <span>
              {{ $t('admin.ui.telegram.phase1.usageLabel') }} {{ formatNumber(code.usedCount) }}/{{
                formatNumber(code.maxUses)
              }}
            </span>
            <span>{{ $t('admin.ui.telegram.phase1.expiresLabel') }} {{ formatTime(code.expiresAt) }}</span>
          </div>
          <div class="entity-row-actions">
            <template v-if="plaintextCode">
              <button
                type="button"
                class="entity-action"
                @click="copyText(plaintextCode, `code:${code.id}`)"
              >
                {{ copiedKey === `code:${code.id}` ? copy('copied') : copy('copyCode') }}
              </button>
              <button
                type="button"
                class="entity-action"
                @click="copyText(buildBindCommand(plaintextCode), `bind:${code.id}`)"
              >
                {{ copiedKey === `bind:${code.id}` ? copy('copied') : copy('copyBindCmd') }}
              </button>
              <a
                v-if="deepLink"
                :href="deepLink"
                target="_blank"
                rel="noopener noreferrer"
                class="entity-action deep-link-action"
              >
                {{ copy('openTelegramBind') }}
              </a>
            </template>
            <button
              v-if="state === 'active'"
              class="entity-action danger"
              :disabled="busy"
              :aria-label="
                $t('admin.ui.telegram.phase1.entityActionAria', {
                  action: $t('admin.ui.telegram.phase1.revoke'),
                  name: code.code,
                })
              "
              @click="emit('revokeCode', code)"
            >
              {{ $t('admin.ui.telegram.phase1.revoke') }}
            </button>
          </div>
        </article>
      </div>
    </section>

    <section class="entity-subsection">
      <header class="entity-subsection-head">
        <div>
          <h3>{{ $t('admin.ui.telegram.phase1.accessGrants') }}</h3>
          <p>{{ $t('admin.ui.telegram.phase1.accessGrantsDescription') }}</p>
        </div>
        <span class="entity-count">{{ grants.length }}</span>
      </header>
      <div v-if="!grants.length" class="empty">{{ $t('admin.ui.telegram.phase1.noGrants') }}</div>
      <div v-else class="entity-list">
        <article
          v-for="grant in grants"
          :key="grant.id"
          class="allow-chip entity-list-row"
          :class="{ 'is-off': !grant.enabled }"
        >
          <div class="entity-avatar small shield-avatar" aria-hidden="true">W</div>
          <div class="entity-identity">
            <h3>{{ grantDisplay(grant) }}</h3>
            <p>
              {{ grantScopeLabel(grant) }} ·
              {{ labels.entitySource(grant.source) || labels.chatType(grant.chatType) }}
            </p>
          </div>
          <div class="entity-row-meta">
            <select
              :value="grant.level"
              class="mini-select level-select"
              :disabled="busy"
              :aria-label="$t('admin.ui.telegram.phase1.accessLevel')"
              @change="emit('updateLevel', grant, ($event.target as HTMLSelectElement).value)"
            >
              <option value="viewer">{{ labels.accessLevel('viewer') }}</option>
              <option value="admin">{{ labels.accessLevel('admin') }}</option>
              <option value="owner">{{ labels.accessLevel('owner') }}</option>
            </select>
            <span class="state-pill" :class="grant.enabled ? 'on' : 'off'">
              <i></i
              >{{
                grant.enabled
                  ? $t('admin.ui.telegram.phase1.enabled')
                  : $t('admin.ui.telegram.phase1.disabled')
              }}
            </span>
          </div>
          <div class="entity-row-actions">
            <button
              class="entity-action"
              :disabled="busy"
              :aria-label="
                $t('admin.ui.telegram.phase1.entityActionAria', {
                  action: $t('admin.ui.telegram.phase1.overview'),
                  name: grantDisplay(grant),
                })
              "
              @click="emit('showOverview', grant)"
            >
              {{ $t('admin.ui.telegram.phase1.overview') }}
            </button>
            <button
              class="entity-action"
              :disabled="busy"
              :aria-label="
                $t('admin.ui.telegram.phase1.entityActionAria', {
                  action: grant.enabled
                    ? $t('admin.ui.telegram.phase1.disable')
                    : $t('admin.ui.telegram.phase1.enable'),
                  name: grantDisplay(grant),
                })
              "
              @click="emit('toggle', grant)"
            >
              {{
                grant.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable')
              }}
            </button>
            <button
              class="entity-action danger"
              :disabled="busy"
              :aria-label="
                $t('admin.ui.telegram.phase1.entityActionAria', {
                  action: $t('admin.ui.telegram.phase1.delete'),
                  name: grantDisplay(grant),
                })
              "
              @click="emit('delete', grant)"
            >
              {{ $t('admin.ui.telegram.phase1.delete') }}
            </button>
          </div>
        </article>
      </div>

      <aside v-if="overview" class="route-list whitelist-overview">
        <header class="overview-drawer-head">
          <div>
            <div class="panel-title">{{ $t('admin.ui.telegram.phase1.whitelistOverview') }}</div>
            <div class="muted">
              {{ overview.grant ? grantDisplay(overview.grant) + ' · ' + grantScopeLabel(overview.grant) : '' }}
            </div>
          </div>
          <button type="button" class="entity-action" @click="emit('closeOverview')">
            {{ copy('closeOverview') }}
          </button>
        </header>

        <div class="muted">
          {{ $t('admin.ui.telegram.phase1.ruleCountSummary', { count: overview.rules?.length ?? 0 }) }}
        </div>
        <div v-if="!overview.rules?.length" class="empty empty-inline">
          {{ $t('admin.ui.telegram.phase1.noRulesForGrant') }}
        </div>
        <div v-for="rule in overview.rules" :key="rule.id" class="rule-detail-card">
          <div>
            <strong>#{{ rule.id }} {{ rule.name || rule.keywords.join('、') || (rule.messageTypes ?? []).map(labels.messageType).join('、') }}</strong>
            {{ rule.enabled ? '✅' : '🔇' }}
          </div>
          <div>
            {{ $t('admin.ui.telegram.phase1.ruleKeywordsLabel') }}{{ rule.keywords.join('、') || '—' }} ·
            {{ labels.matchType(rule.matchType) }}
          </div>
          <div v-if="rule.messageTypes?.length">
            {{ $t('admin.ui.telegram.phase1.ruleMessageTypesLabel')
            }}{{ rule.messageTypes.map(labels.messageType).join('、') }}
          </div>
          <div>
            {{ $t('admin.ui.telegram.phase1.ruleSourcesLabel')
            }}{{ rule.ingestSources.map(labels.ingestSource).join(' · ') }}
          </div>
          <div>
            {{ $t('admin.ui.telegram.phase1.ruleAccountsLabel')
            }}{{
              rule.sourceAccounts.length
                ? rule.sourceAccounts.join(', ')
                : $t('admin.ui.telegram.phase1.ruleScopeAll')
            }}
            · {{ $t('admin.ui.telegram.phase1.ruleGroupsLabel')
            }}{{
              rule.sourceGroups.length
                ? rule.sourceGroups.join(', ')
                : $t('admin.ui.telegram.phase1.ruleScopeAll')
            }}
          </div>
          <div v-if="rule.sourceSenderUids.length || rule.sourceSenderNames.length">
            {{ $t('admin.ui.telegram.phase1.ruleSendersLabel')
            }}{{ [...rule.sourceSenderUids, ...rule.sourceSenderNames].join(', ') }}
          </div>
        </div>

        <div class="overview-activity-grid">
          <div class="stats-panel">
            <div class="stats-panel-title">
              <span>{{ copy('recentPushesTitle') }}</span>
              <small>{{ formatNumber(overview.pushes?.length ?? 0) }}</small>
            </div>
            <div v-if="!overview.pushes?.length" class="empty empty-inline">
              {{ copy('noPushesForGrant') }}
            </div>
            <div v-for="push in overview.pushes" :key="push.id" class="event-row">
              <div class="event-main">
                <strong>#{{ push.id }} · {{ push.targetChat }}</strong>
                <span>{{ labels.pushStatus(push.status) }}</span>
              </div>
              <time>{{ formatTime(push.createdAt) }}</time>
            </div>
          </div>

          <div class="stats-panel">
            <div class="stats-panel-title">
              <span>{{ copy('recentLogsTitle') }}</span>
              <small>{{ formatNumber(overview.logs?.length ?? 0) }}</small>
            </div>
            <div v-if="!overview.logs?.length" class="empty empty-inline">
              {{ copy('noLogsForGrant') }}
            </div>
            <div v-for="log in overview.logs" :key="log.id" class="event-row">
              <div class="event-main">
                <strong>{{ labels.activityAction(log.action) }}</strong>
                <span>{{ labels.activityKind(log.kind) }} · {{ log.chatId || '-' }}</span>
              </div>
              <time>{{ formatTime(log.createdAt) }}</time>
            </div>
          </div>
        </div>
      </aside>
    </section>
  </div>
</template>
