<script setup lang="ts">
import { useI18n, type Composer } from 'vue-i18n';
import { formatNumber } from '../../utils/format';
import type { RuleRow } from './model';
import { createNotificationLabels } from './labels';

const props = defineProps<{
  heading: string;
  busy: boolean;
  rules: RuleRow[];
  selectedIds: number[];
  destinationLabel: (destination: RuleRow['destinations'][number]) => string;
}>();
const emit = defineEmits<{
  'update:selectedIds': [ids: number[]];
  create: [];
  import: [];
  batch: [action: 'enable' | 'disable' | 'delete'];
  edit: [rule: RuleRow];
  toggle: [rule: RuleRow];
  delete: [rule: RuleRow];
}>();
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const labels: ReturnType<typeof createNotificationLabels> = createNotificationLabels(t);

function updateSelection(id: number, selected: boolean): void {
  const next: Set<number> = new Set(props.selectedIds);
  if (selected) next.add(id);
  else next.delete(id);
  emit('update:selectedIds', [...next]);
}
</script>

<template>
  <div class="entity-section">
    <header class="entity-section-head">
      <div class="entity-section-copy">
        <span class="entity-kicker">{{ heading }}</span>
        <h2>{{ $t('admin.ui.telegram.phase1.rules') }}</h2>
        <p>{{ $t('admin.ui.telegram.phase1.rulesDescription') }}</p>
      </div>
      <div class="entity-section-actions">
        <span class="entity-count">{{
          $t('admin.ui.telegram.phase1.itemsCount', { count: rules.length })
        }}</span>
        <button class="tg-btn ghost" :disabled="busy" @click="emit('import')">
          {{ $t('admin.ui.telegram.phase1.importRules') }}
        </button>
        <button class="tg-btn" :disabled="busy" @click="emit('create')">
          {{ $t('admin.ui.telegram.phase1.createRule') }}
        </button>
      </div>
    </header>

    <div class="batch-toolbar" :class="{ active: selectedIds.length > 0 }">
      <span>{{
        selectedIds.length
          ? $t('admin.ui.telegram.phase1.selectedCount', { count: selectedIds.length })
          : $t('admin.ui.telegram.phase1.selectRulesHint')
      }}</span>
      <div class="batch-actions">
        <button
          class="entity-action"
          :disabled="busy || !selectedIds.length"
          @click="emit('batch', 'enable')"
        >
          {{ $t('admin.ui.telegram.phase1.batchEnable') }}
        </button>
        <button
          class="entity-action"
          :disabled="busy || !selectedIds.length"
          @click="emit('batch', 'disable')"
        >
          {{ $t('admin.ui.telegram.phase1.batchDisable') }}
        </button>
        <button
          class="entity-action danger"
          :disabled="busy || !selectedIds.length"
          @click="emit('batch', 'delete')"
        >
          {{ $t('admin.ui.telegram.phase1.batchDelete') }}
        </button>
      </div>
    </div>

    <div v-if="!rules.length" class="empty">{{ $t('admin.ui.telegram.phase1.noRules') }}</div>
    <div v-else class="rule-card-list">
      <article
        v-for="rule in rules"
        :key="rule.id"
        class="route-row rule-card"
        :class="{ 'is-off': !rule.enabled }"
      >
        <label class="rule-selector">
          <input
            type="checkbox"
            :value="rule.id"
            :checked="selectedIds.includes(rule.id)"
            @change="updateSelection(rule.id, ($event.target as HTMLInputElement).checked)"
          />
          <span class="admin-sr-only">#{{ rule.id }} {{ rule.name || rule.keywords.join('、') }}</span>
        </label>
        <div class="rule-main">
          <header class="rule-head">
            <div class="entity-identity">
              <h3>{{ rule.name || rule.keywords.join('、') }}</h3>
              <p>
                #{{ rule.id }} ·
                {{ $t('admin.ui.telegram.phase1.destinationCount', { count: rule.destinations.length }) }}
              </p>
            </div>
            <span class="state-pill" :class="rule.enabled ? 'on' : 'off'"
              ><i></i
              >{{
                rule.enabled
                  ? $t('admin.ui.telegram.phase1.enabled')
                  : $t('admin.ui.telegram.phase1.disabled')
              }}</span
            >
          </header>
          <div class="rule-tags">
            <span class="level-pill">{{ labels.matchType(rule.matchType) }}</span>
            <span v-for="keyword in rule.keywords" :key="keyword" class="data-chip keyword-chip">{{
              keyword
            }}</span>
            <span v-for="source in rule.ingestSources" :key="source" class="data-chip">{{
              labels.ingestSource(source)
            }}</span>
            <span
              v-for="destination in rule.destinations"
              :key="destination.id"
              class="data-chip route-chip"
              >{{ destinationLabel(destination) }}</span
            >
          </div>
        </div>
        <div class="rule-metric">
          <strong>{{ formatNumber(rule.hitCount) }}</strong>
          <span>{{ $t('admin.ui.telegram.phase1.hits') }}</span>
        </div>
        <div class="entity-row-actions rule-actions">
          <button
            class="entity-action"
            :aria-label="
              $t('admin.ui.telegram.phase1.entityActionAria', {
                action: $t('admin.ui.telegram.phase1.edit'),
                name: rule.name || rule.keywords.join('、'),
              })
            "
            @click="emit('edit', rule)"
          >
            {{ $t('admin.ui.telegram.phase1.edit') }}
          </button>
          <button
            class="entity-action"
            :aria-label="
              $t('admin.ui.telegram.phase1.entityActionAria', {
                action: rule.enabled
                  ? $t('admin.ui.telegram.phase1.disable')
                  : $t('admin.ui.telegram.phase1.enable'),
                name: rule.name || rule.keywords.join('、'),
              })
            "
            @click="emit('toggle', rule)"
          >
            {{
              rule.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable')
            }}
          </button>
          <button
            class="entity-action danger"
            :aria-label="
              $t('admin.ui.telegram.phase1.entityActionAria', {
                action: $t('admin.ui.telegram.phase1.delete'),
                name: rule.name || rule.keywords.join('、'),
              })
            "
            @click="emit('delete', rule)"
          >
            {{ $t('admin.ui.telegram.phase1.delete') }}
          </button>
        </div>
      </article>
    </div>
  </div>
</template>
