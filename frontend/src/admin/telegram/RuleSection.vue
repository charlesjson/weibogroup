<script setup lang="ts">
import { computed, inject, nextTick, onUnmounted, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import MsgTypeSuggestPopover from '../../components/MsgTypeSuggestPopover.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import { formatNumber, formatTime } from '../../utils/format';
import {
  applyMsgTypeCompletion,
  detectMsgTypeToken,
  extractMsgTypeQueryFilters,
  filterMsgTypeOptions,
  type MsgTypeOption,
  type MsgTypeToken,
} from '../../utils/search-syntax';
import { groupDirectoryKey } from '../../composables/group-directory';
import type { RuleHitRow, RuleRow } from './model';
import { createNotificationLabels, useNotifyCopy } from './labels';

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

const { t, locale }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const labels = createNotificationLabels(t, () => String(locale.value));
const { copy } = useNotifyCopy();
const groupDirectory = inject(groupDirectoryKey, null);

const searchQuery = ref<string>('');
const statusFilter = ref<'all' | 'enabled' | 'disabled'>('all');
const searchInputRef = ref<HTMLInputElement | null>(null);
const searchInputFocused = ref<boolean>(false);
const searchCaretPos = ref<number>(0);
const syntaxActiveIndex = ref<number>(0);
const syntaxDismissed = ref<boolean>(false);

const activeMsgTypeToken = computed<MsgTypeToken | null>(() =>
  searchInputFocused.value ? detectMsgTypeToken(searchQuery.value, searchCaretPos.value) : null,
);

const msgTypeSuggestions = computed<MsgTypeOption[]>(() => {
  const token = activeMsgTypeToken.value;
  if (!token) return [];
  return filterMsgTypeOptions(token.fragment, (opt) => t(opt.labelKey));
});

const showMsgTypePopover = computed<boolean>(
  () => Boolean(activeMsgTypeToken.value && !syntaxDismissed.value),
);

watch(
  () => activeMsgTypeToken.value?.fragment ?? null,
  () => {
    syntaxDismissed.value = false;
    syntaxActiveIndex.value = 0;
  },
);

watch(msgTypeSuggestions, (list) => {
  if (syntaxActiveIndex.value >= list.length) {
    syntaxActiveIndex.value = list.length ? 0 : -1;
  }
});

function syncSearchCaret(): void {
  searchCaretPos.value = searchInputRef.value?.selectionStart ?? searchQuery.value.length;
}

function onSearchInput(): void {
  syncSearchCaret();
  syntaxDismissed.value = false;
}

function onSearchFocus(): void {
  searchInputFocused.value = true;
  syncSearchCaret();
}

function onSearchBlur(): void {
  searchInputFocused.value = false;
}

function selectMsgTypeSuggestion(opt: MsgTypeOption): void {
  const token = activeMsgTypeToken.value ?? detectMsgTypeToken(searchQuery.value, searchCaretPos.value);
  if (!token) return;
  const { nextText, nextCaret } = applyMsgTypeCompletion(searchQuery.value, token, opt.value, true);
  searchQuery.value = nextText;
  searchCaretPos.value = nextCaret;
  syntaxDismissed.value = true;
  void nextTick(() => {
    searchInputRef.value?.focus();
    searchInputRef.value?.setSelectionRange(nextCaret, nextCaret);
  });
}

function insertMsgTypeFilterStarter(): void {
  const current = searchQuery.value;
  const needsSpace = current.length > 0 && !/\s$/u.test(current);
  const nextText = `${current}${needsSpace ? ' ' : ''}msgtype:`;
  searchQuery.value = nextText;
  searchCaretPos.value = nextText.length;
  syntaxDismissed.value = false;
  syntaxActiveIndex.value = 0;
  void nextTick(() => {
    searchInputFocused.value = true;
    searchInputRef.value?.focus();
    searchInputRef.value?.setSelectionRange(nextText.length, nextText.length);
  });
}

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229 || !showMsgTypePopover.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    syntaxDismissed.value = true;
    return;
  }
  const list = msgTypeSuggestions.value;
  if (!list.length) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    syntaxActiveIndex.value = (syntaxActiveIndex.value + 1) % list.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    syntaxActiveIndex.value = (syntaxActiveIndex.value - 1 + list.length) % list.length;
  } else if (event.key === 'Enter' || event.key === 'Tab') {
    event.preventDefault();
    const chosen = list[Math.max(0, syntaxActiveIndex.value)] ?? list[0];
    if (chosen) selectMsgTypeSuggestion(chosen);
  }
}

const hitsRule = ref<RuleRow | null>(null);
const hitsOpen = ref<boolean>(false);
const hitsLoading = ref<boolean>(false);
const hitsError = ref<string>('');
const hitsRows = ref<RuleHitRow[]>([]);
let hitsController: AbortController | null = null;
let hitsSeq = 0;

const selectedIdSet = computed<Set<number>>(() => new Set(props.selectedIds));

const groupNameMap = computed<Map<string, string>>(() => {
  const map = new Map<string, string>();
  const dir = groupDirectory?.groups.value;
  if (!dir) return map;
  for (const [accountId, groups] of dir.entries()) {
    for (const group of groups) {
      if (group.name) map.set(`${accountId}:${group.groupId}`, group.name);
    }
  }
  return map;
});

function ruleDisplayTitle(rule: RuleRow): string {
  if (rule.name) return rule.name;
  if (rule.keywords.length) return rule.keywords.join('、');
  if (rule.messageTypes?.length) return rule.messageTypes.map(labels.messageType).join('、');
  if (rule.sourceSenderNames.length) return rule.sourceSenderNames.join('、');
  if (rule.sourceSenderUids.length) return rule.sourceSenderUids.join('、');
  return `#${rule.id}`;
}

function formatHitLabel(matchedKeyword: string): string {
  if (matchedKeyword.startsWith('type:')) {
    return labels.messageType(matchedKeyword.slice(5));
  }
  return matchedKeyword || '-';
}

const filteredRules = computed<RuleRow[]>(() => {
  const { types: typeFilters, remainingText } = extractMsgTypeQueryFilters(searchQuery.value);
  const q = remainingText.toLowerCase();
  return props.rules.filter((rule) => {
    if (statusFilter.value === 'enabled' && rule.enabled !== 1) return false;
    if (statusFilter.value === 'disabled' && rule.enabled === 1) return false;
    if (typeFilters.length > 0) {
      const ruleTypes = rule.messageTypes ?? [];
      if (!typeFilters.every((mt) => ruleTypes.includes(mt))) return false;
    }
    if (!q) return true;
    const hay = [
      rule.name,
      ...rule.keywords,
      ...(rule.messageTypes ?? []).flatMap((mt) => [mt, labels.messageType(mt)]),
      ...rule.destinations.map((d) => `${d.targetChat} ${props.destinationLabel(d)}`),
      ...rule.sourceSenderNames,
      ...rule.sourceSenderUids,
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
});

const allVisibleSelected = computed<boolean>(
  () =>
    filteredRules.value.length > 0 &&
    filteredRules.value.every((rule) => selectedIdSet.value.has(rule.id)),
);

function updateSelection(id: number, selected: boolean): void {
  const next: Set<number> = new Set(props.selectedIds);
  if (selected) next.add(id);
  else next.delete(id);
  emit('update:selectedIds', [...next]);
}

function toggleSelectAll(checked: boolean): void {
  const next = new Set(props.selectedIds);
  for (const rule of filteredRules.value) {
    if (checked) next.add(rule.id);
    else next.delete(rule.id);
  }
  emit('update:selectedIds', [...next]);
}

function groupNameFor(accountId: string, groupId: string): string {
  const name = groupNameMap.value.get(`${accountId}:${groupId}`);
  return name ? `${name} (${groupId})` : groupId;
}

function cancelHitsLoad(): void {
  hitsSeq += 1;
  hitsController?.abort();
  hitsController = null;
}

async function openHits(rule: RuleRow): Promise<void> {
  cancelHitsLoad();
  const seq = hitsSeq;
  const controller = new AbortController();
  hitsController = controller;
  hitsRule.value = rule;
  hitsOpen.value = true;
  hitsLoading.value = true;
  hitsError.value = '';
  hitsRows.value = [];
  try {
    const rows = await notifyApi.listRuleHits(rule.id, 30, controller.signal);
    if (seq !== hitsSeq || controller.signal.aborted) return;
    hitsRows.value = rows;
    if (groupDirectory) {
      const accountIds = [...new Set(rows.map((r) => r.accountId).filter(Boolean))];
      void Promise.allSettled(accountIds.map((id) => groupDirectory.ensure(id)));
    }
  } catch (error: unknown) {
    if (seq !== hitsSeq || controller.signal.aborted) return;
    hitsError.value = localizedError(error);
  } finally {
    if (seq === hitsSeq) {
      hitsController = null;
      hitsLoading.value = false;
    }
  }
}

function closeHits(): void {
  cancelHitsLoad();
  hitsOpen.value = false;
  hitsRule.value = null;
  hitsError.value = '';
  hitsLoading.value = false;
}

onUnmounted(cancelHitsLoad);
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
          $t('admin.ui.telegram.phase1.itemsCount', { count: filteredRules.length })
        }}</span>
        <button class="tg-btn ghost" :disabled="busy" @click="emit('import')">
          {{ $t('admin.ui.telegram.phase1.importRules') }}
        </button>
        <button class="tg-btn" :disabled="busy" @click="emit('create')">
          {{ $t('admin.ui.telegram.phase1.createRule') }}
        </button>
      </div>
    </header>

    <div class="filter-bar">
      <div class="syntax-input-wrap filter-search">
        <input
          ref="searchInputRef"
          v-model="searchQuery"
          class="tg-input compact-input"
          style="width: 100%"
          type="search"
          autocomplete="off"
          :placeholder="copy('ruleSearchPlaceholder')"
          @input="onSearchInput"
          @focus="onSearchFocus"
          @blur="onSearchBlur"
          @click="syncSearchCaret"
          @keyup="syncSearchCaret"
          @keydown="onSearchKeydown"
        />
        <MsgTypeSuggestPopover
          v-if="showMsgTypePopover"
          :options="msgTypeSuggestions"
          :active-index="syntaxActiveIndex"
          :hint="copy('ruleSearchSyntaxHint')"
          @hover="syntaxActiveIndex = $event"
          @select="selectMsgTypeSuggestion"
        />
      </div>
      <button
        type="button"
        class="tg-btn ghost compact-btn syntax-starter-btn"
        :title="copy('ruleSearchSyntaxHint')"
        @click="insertMsgTypeFilterStarter"
      >
        <code>{{ copy('ruleSearchMsgTypeBtn') }}</code>
      </button>
      <select v-model="statusFilter" class="tg-input compact-input filter-status">
        <option value="all">{{ copy('ruleStatusAll') }}</option>
        <option value="enabled">{{ copy('ruleStatusEnabled') }}</option>
        <option value="disabled">{{ copy('ruleStatusDisabled') }}</option>
      </select>
    </div>

    <div class="batch-toolbar" :class="{ active: selectedIds.length > 0 }">
      <div class="batch-left">
        <label v-if="filteredRules.length" class="checkbox compact-checkbox">
          <input
            type="checkbox"
            :checked="allVisibleSelected"
            @change="toggleSelectAll(($event.target as HTMLInputElement).checked)"
          />
          <span>{{ copy('selectAll') }}</span>
        </label>
        <span>{{
          selectedIds.length
            ? $t('admin.ui.telegram.phase1.selectedCount', { count: selectedIds.length })
            : $t('admin.ui.telegram.phase1.selectRulesHint')
        }}</span>
      </div>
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
    <div v-else-if="!filteredRules.length" class="empty">{{ copy('ruleNoMatch') }}</div>
    <div v-else class="rule-card-list">
      <article
        v-for="rule in filteredRules"
        :key="rule.id"
        class="route-row rule-card"
        :class="{ 'is-off': !rule.enabled }"
      >
        <label class="rule-selector">
          <input
            type="checkbox"
            :value="rule.id"
            :checked="selectedIdSet.has(rule.id)"
            @change="updateSelection(rule.id, ($event.target as HTMLInputElement).checked)"
          />
          <span class="admin-sr-only">#{{ rule.id }} {{ ruleDisplayTitle(rule) }}</span>
        </label>
        <div class="rule-main">
          <header class="rule-head">
            <div class="entity-identity">
              <h3>{{ ruleDisplayTitle(rule) }}</h3>
              <p>
                #{{ rule.id }} ·
                {{ $t('admin.ui.telegram.phase1.destinationCount', { count: rule.destinations.length }) }}
              </p>
            </div>
            <span class="state-pill" :class="rule.enabled ? 'on' : 'off'">
              <i></i
              >{{
                rule.enabled
                  ? $t('admin.ui.telegram.phase1.enabled')
                  : $t('admin.ui.telegram.phase1.disabled')
              }}
            </span>
          </header>
          <div class="rule-tags">
            <span class="level-pill">{{ labels.matchType(rule.matchType) }}</span>
            <span v-for="keyword in rule.keywords" :key="keyword" class="data-chip keyword-chip">{{
              keyword
            }}</span>
            <span v-for="mt in rule.messageTypes ?? []" :key="`mt-${mt}`" class="data-chip keyword-chip">{{
              labels.messageType(mt)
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
                action: copy('ruleHitsBtn'),
                name: ruleDisplayTitle(rule),
              })
            "
            @click="openHits(rule)"
          >
            {{ copy('ruleHitsBtn') }}
          </button>
          <button
            class="entity-action"
            :disabled="busy"
            :aria-label="
              $t('admin.ui.telegram.phase1.entityActionAria', {
                action: $t('admin.ui.telegram.phase1.edit'),
                name: ruleDisplayTitle(rule),
              })
            "
            @click="emit('edit', rule)"
          >
            {{ $t('admin.ui.telegram.phase1.edit') }}
          </button>
          <button
            class="entity-action"
            :disabled="busy"
            :aria-label="
              $t('admin.ui.telegram.phase1.entityActionAria', {
                action: rule.enabled
                  ? $t('admin.ui.telegram.phase1.disable')
                  : $t('admin.ui.telegram.phase1.enable'),
                name: ruleDisplayTitle(rule),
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
            :disabled="busy"
            :aria-label="
              $t('admin.ui.telegram.phase1.entityActionAria', {
                action: $t('admin.ui.telegram.phase1.delete'),
                name: ruleDisplayTitle(rule),
              })
            "
            @click="emit('delete', rule)"
          >
            {{ $t('admin.ui.telegram.phase1.delete') }}
          </button>
        </div>
      </article>
    </div>

    <ModalDialog
      v-if="hitsOpen"
      :open="hitsOpen"
      :title="
        hitsRule
          ? `${copy('ruleHitsTitle')} · #${hitsRule.id} ${ruleDisplayTitle(hitsRule)}`
          : copy('ruleHitsTitle')
      "
      width="min(760px, 100%)"
      @close="closeHits"
    >
      <div v-if="hitsLoading" class="muted">{{ copy('ruleHitsLoading') }}</div>
      <div v-else-if="hitsError" class="feedback" role="alert">{{ hitsError }}</div>
      <div v-else-if="!hitsRows.length" class="empty empty-inline">{{ copy('ruleHitsEmpty') }}</div>
      <div v-else class="hits-list">
        <article v-for="hit in hitsRows" :key="hit.id" class="hit-row">
          <div class="hit-row-head">
            <span class="data-chip keyword-chip">{{ formatHitLabel(hit.matchedKeyword) }}</span>
            <strong>{{ hit.senderName || hit.senderUid || '-' }}</strong>
            <span v-if="hit.senderUid" class="mono-value muted">({{ hit.senderUid }})</span>
            <time class="hit-time">{{ formatTime(hit.messageTime || hit.createdAt) }}</time>
          </div>
          <div class="hit-row-meta muted">
            <span>{{ copy('ruleHitsGroup') }}: {{ groupNameFor(hit.accountId, hit.groupId) }}</span>
            <span class="mono-value">{{ copy('ruleHitsMessage') }}: {{ hit.messageId }}</span>
          </div>
        </article>
      </div>
      <template #footer>
        <button type="button" class="tg-btn ghost" @click="closeHits">{{ $t('common.close') }}</button>
      </template>
    </ModalDialog>
  </div>
</template>
