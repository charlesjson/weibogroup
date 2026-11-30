<script setup lang="ts">
import { useI18n, type Composer } from 'vue-i18n';
import { formatNumber, formatTime } from '../../utils/format';
import { grantScopeLabel, type AuthCodeRow, type GrantRow, type LogRow, type RuleRow } from './model';
import { createNotificationLabels } from './labels';

defineProps<{
  heading: string;
  busy: boolean;
  grants: GrantRow[];
  authCodes: AuthCodeRow[];
  grantDisplay: (grant: GrantRow) => string;
  overview: {
    grant?: GrantRow;
    rules?: RuleRow[];
    pushes?: Array<{ id: number; status: string; targetChat: string; createdAt: number }>;
    logs?: LogRow[];
  } | null;
}>();
const emit = defineEmits<{
  createCode: [];
  createGrant: [];
  revokeCode: [code: AuthCodeRow];
  updateLevel: [grant: GrantRow, level: string];
  showOverview: [grant: GrantRow];
  toggle: [grant: GrantRow];
  delete: [grant: GrantRow];
}>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const labels: ReturnType<typeof createNotificationLabels> = createNotificationLabels(t);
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
        <span class="entity-count">{{ formatNumber(authCodes.length) }}</span>
      </header>
      <div v-if="!authCodes.length" class="empty empty-inline">
        {{ $t('admin.ui.telegram.phase1.noAuthCodes') }}
      </div>
      <div v-else class="entity-list compact-list">
        <article v-for="code in authCodes" :key="code.id" class="auth-code-row entity-list-row">
          <div class="entity-avatar small key-avatar" aria-hidden="true">K</div>
          <div class="entity-identity">
            <h3>
              <code>{{ code.code }}</code>
            </h3>
            <p>{{ code.note || `#${code.id}` }}</p>
          </div>
          <div class="auth-code-stats">
            <span class="level-pill">{{ labels.accessLevel(code.level) }}</span>
            <span
              >{{ $t('admin.ui.telegram.phase1.usageLabel') }} {{ formatNumber(code.usedCount) }}/{{
                formatNumber(code.maxUses)
              }}</span
            >
            <span>{{ $t('admin.ui.telegram.phase1.expiresLabel') }} {{ formatTime(code.expiresAt) }}</span>
          </div>
          <div class="entity-row-actions">
            <button
              class="entity-action danger"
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
              :aria-label="$t('admin.ui.telegram.phase1.accessLevel')"
              @change="emit('updateLevel', grant, ($event.target as HTMLSelectElement).value)"
            >
              <option value="viewer">{{ labels.accessLevel('viewer') }}</option>
              <option value="admin">{{ labels.accessLevel('admin') }}</option>
              <option value="owner">{{ labels.accessLevel('owner') }}</option>
            </select>
            <span class="state-pill" :class="grant.enabled ? 'on' : 'off'"
              ><i></i
              >{{
                grant.enabled
                  ? $t('admin.ui.telegram.phase1.enabled')
                  : $t('admin.ui.telegram.phase1.disabled')
              }}</span
            >
          </div>
          <div class="entity-row-actions">
            <button
              class="entity-action"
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
      <div v-if="overview" class="route-list whitelist-overview">
        <div class="panel-title">{{ $t('admin.ui.telegram.phase1.whitelistOverview') }}</div>
        <div class="muted">
          {{ overview.grant ? grantDisplay(overview.grant) + ' · ' + grantScopeLabel(overview.grant) : '' }}
        </div>
        <div class="muted">
          {{ $t('admin.ui.telegram.phase1.ruleCountSummary', { count: overview.rules?.length ?? 0 }) }}
        </div>
        <div v-if="!overview.rules?.length" class="empty empty-inline">
          {{ $t('admin.ui.telegram.phase1.noRulesForGrant') }}
        </div>
        <div v-for="rule in overview.rules" :key="rule.id" class="rule-detail-card">
          <div>
            <strong>#{{ rule.id }} {{ rule.name || rule.keywords.join('、') }}</strong>
            {{ rule.enabled ? '✅' : '🔇' }}
          </div>
          <div>
            {{ $t('admin.ui.telegram.phase1.ruleKeywordsLabel') }}{{ rule.keywords.join('、') }} ·
            {{ labels.matchType(rule.matchType) }}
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
        <div class="muted">
          {{ $t('admin.ui.telegram.phase1.pushCountSummary', { count: overview.pushes?.length ?? 0 }) }}
        </div>
        <div class="muted">
          {{ $t('admin.ui.telegram.phase1.logCountSummary', { count: overview.logs?.length ?? 0 }) }}
        </div>
      </div>
    </section>
  </div>
</template>
