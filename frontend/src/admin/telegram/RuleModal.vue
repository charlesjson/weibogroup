<script setup lang="ts">
import { computed, inject, nextTick, ref, watch } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import ModalDialog from '../ModalDialog.vue';
import MsgTypeSuggestPopover from '../../components/MsgTypeSuggestPopover.vue';
import * as notifyApi from '../../api/notify';
import { localizedError } from '../../utils/api';
import {
  detectMsgTypeToken,
  filterMsgTypeOptions,
  removeMsgTypeToken,
  type MsgTypeOption,
  type MsgTypeToken,
} from '../../utils/search-syntax';
import { groupDirectoryKey } from '../../composables/group-directory';
import type { Account, Group } from '../../types';
import {
  defaultTemplate,
  renderTemplatePreview,
  splitMultiValue,
  type IngestSource,
  type MonitorMessageType,
  type Platform,
  type RuleMatchType,
  type RuleRow,
  type TargetRow,
} from './model';
import { useNotifyCopy } from './labels';

interface DestinationSettings {
  template: string;
  throttleSec: string;
  silentFrom: string;
  silentTo: string;
  maxPerHour: string;
  enabled: boolean;
}

const props = defineProps<{
  open: boolean;
  platform: Platform;
  editingRule: RuleRow | null;
  targets: TargetRow[];
  allTargets: TargetRow[];
  accounts: Account[];
  targetLabel: (target: TargetRow) => string;
}>();

const emit = defineEmits<{
  close: [];
  saved: [];
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const { copy } = useNotifyCopy();
const groupDirectory = inject(groupDirectoryKey, null);

const COMMON_INGEST_OPTIONS: Array<{ value: IngestSource; labelKey: string }> = [
  { value: 'realtime', labelKey: 'admin.ui.telegram.phase1.ingestRealtime' },
  { value: 'latest-poll', labelKey: 'admin.ui.telegram.phase1.ingestLatestPoll' },
];

const HISTORY_INGEST_OPTIONS: Array<{ value: IngestSource; labelKey: string }> = [
  { value: 'startup', labelKey: 'admin.ui.telegram.phase1.ingestStartup' },
  { value: 'catchup', labelKey: 'admin.ui.telegram.phase1.ingestCatchup' },
  { value: 'backfill', labelKey: 'admin.ui.telegram.phase1.ingestBackfill' },
  { value: 'manual-history', labelKey: 'admin.ui.telegram.phase1.ingestManualHistory' },
  { value: 'viewer-sync', labelKey: 'admin.ui.telegram.phase1.ingestViewerSync' },
  { value: 'viewer-older', labelKey: 'admin.ui.telegram.phase1.ingestViewerOlder' },
];

const TEMPLATE_VARIABLES = ['{{keywords}}', '{{messageType}}', '{{sender}}', '{{group}}', '{{time}}', '{{content}}'] as const;

interface RulePreset {
  key: string;
  labelKey: string;
  nameKey: string;
  messageTypes: MonitorMessageType[];
  keywords: string;
}

const RULE_PRESETS: ReadonlyArray<RulePreset> = [
  {
    key: 'red_envelope',
    labelKey: 'admin.ui.telegram.phase1.rulePresets.redEnvelope',
    nameKey: 'admin.ui.telegram.phase1.rulePresets.redEnvelopeName',
    messageTypes: ['red_envelope'],
    keywords: '',
  },
  {
    key: 'media_bundle',
    labelKey: 'admin.ui.telegram.phase1.rulePresets.mediaBundle',
    nameKey: 'admin.ui.telegram.phase1.rulePresets.mediaBundleName',
    messageTypes: ['image', 'file'],
    keywords: '',
  },
  {
    key: 'weibo_status',
    labelKey: 'admin.ui.telegram.phase1.rulePresets.weiboStatus',
    nameKey: 'admin.ui.telegram.phase1.rulePresets.weiboStatusName',
    messageTypes: ['weibo_status'],
    keywords: '',
  },
];

function applyRulePreset(preset: RulePreset): void {
  ruleName.value = t(preset.nameKey);
  ruleKeywords.value = preset.keywords;
  selectedMessageTypes.value = [...preset.messageTypes];
  ruleMatchType.value = 'contains';
  appliedMsgTypeNotice.value = '';
  modalError.value = '';
}

const MESSAGE_TYPE_OPTIONS: ReadonlyArray<{ value: MonitorMessageType; labelKey: string }> = [
  { value: 'red_envelope', labelKey: 'admin.ui.telegram.phase1.messageTypes.red_envelope' },
  { value: 'image', labelKey: 'admin.ui.telegram.phase1.messageTypes.image' },
  { value: 'video', labelKey: 'admin.ui.telegram.phase1.messageTypes.video' },
  { value: 'file', labelKey: 'admin.ui.telegram.phase1.messageTypes.file' },
  { value: 'audio', labelKey: 'admin.ui.telegram.phase1.messageTypes.audio' },
  { value: 'link', labelKey: 'admin.ui.telegram.phase1.messageTypes.link' },
  { value: 'weibo_status', labelKey: 'admin.ui.telegram.phase1.messageTypes.weibo_status' },
  { value: 'emoticon', labelKey: 'admin.ui.telegram.phase1.messageTypes.emoticon' },
  { value: 'text', labelKey: 'admin.ui.telegram.phase1.messageTypes.text' },
  { value: 'system', labelKey: 'admin.ui.telegram.phase1.messageTypes.system' },
  { value: 'recall', labelKey: 'admin.ui.telegram.phase1.messageTypes.recall' },
];

const ruleTargetIds = ref<number[]>([]);
const ruleName = ref<string>('');
const ruleKeywords = ref<string>('');
const ruleMatchType = ref<RuleMatchType>('contains');
const selectedMessageTypes = ref<MonitorMessageType[]>([]);
const selectedAccounts = ref<string[]>([]);
const selectedGroups = ref<string[]>([]);
const ruleSenderUids = ref<string>('');
const ruleSenderNames = ref<string>('');
const ruleIngestSources = ref<IngestSource[]>(['realtime', 'latest-poll']);
const ruleDestinationSettings = ref<Record<number, DestinationSettings>>({});

const historySourcesOpen = ref<boolean>(false);
const accountSearch = ref<string>('');
const customAccountInput = ref<string>('');
const groupSearch = ref<string>('');
const customGroupInput = ref<string>('');
const loadingGroups = ref<boolean>(false);

const submitting = ref<boolean>(false);
const modalError = ref<string>('');
const keywordsInputRef = ref<HTMLTextAreaElement | null>(null);
const keywordsFocused = ref<boolean>(false);
const keywordsCaretPos = ref<number>(0);
const syntaxActiveIndex = ref<number>(0);
const syntaxDismissed = ref<boolean>(false);
const appliedMsgTypeNotice = ref<string>('');

const activeKeywordMsgTypeToken = computed<MsgTypeToken | null>(() =>
  keywordsFocused.value ? detectMsgTypeToken(ruleKeywords.value, keywordsCaretPos.value) : null,
);

const keywordMsgTypeSuggestions = computed<MsgTypeOption[]>(() => {
  const token = activeKeywordMsgTypeToken.value;
  if (!token) return [];
  return filterMsgTypeOptions(token.fragment, (opt) => t(opt.labelKey));
});

const showKeywordMsgTypePopover = computed<boolean>(
  () => Boolean(activeKeywordMsgTypeToken.value && !syntaxDismissed.value),
);

watch(
  () => activeKeywordMsgTypeToken.value?.fragment ?? null,
  () => {
    syntaxDismissed.value = false;
    syntaxActiveIndex.value = 0;
  },
);

watch(keywordMsgTypeSuggestions, (list) => {
  if (syntaxActiveIndex.value >= list.length) {
    syntaxActiveIndex.value = list.length ? 0 : -1;
  }
});

function syncKeywordsCaret(): void {
  keywordsCaretPos.value = keywordsInputRef.value?.selectionStart ?? ruleKeywords.value.length;
}

function onKeywordsInput(): void {
  syncKeywordsCaret();
  syntaxDismissed.value = false;
  appliedMsgTypeNotice.value = '';
}

function onKeywordsFocus(): void {
  keywordsFocused.value = true;
  syncKeywordsCaret();
}

function onKeywordsBlur(): void {
  keywordsFocused.value = false;
}

function selectKeywordMsgType(opt: MsgTypeOption): void {
  const token =
    activeKeywordMsgTypeToken.value ?? detectMsgTypeToken(ruleKeywords.value, keywordsCaretPos.value);
  if (!token) return;
  if (!selectedMessageTypes.value.includes(opt.value)) {
    selectedMessageTypes.value = [...selectedMessageTypes.value, opt.value];
  }
  const { nextText, nextCaret } = removeMsgTypeToken(ruleKeywords.value, token);
  ruleKeywords.value = nextText;
  keywordsCaretPos.value = nextCaret;
  syntaxDismissed.value = true;
  appliedMsgTypeNotice.value = t('admin.ui.telegram.phase1.msgTypeAppliedHint', {
    type: t(opt.labelKey),
  });
  void nextTick(() => {
    keywordsInputRef.value?.focus();
    keywordsInputRef.value?.setSelectionRange(nextCaret, nextCaret);
  });
}

function onKeywordsKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229 || !showKeywordMsgTypePopover.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    syntaxDismissed.value = true;
    return;
  }
  const list = keywordMsgTypeSuggestions.value;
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
    if (chosen) selectKeywordMsgType(chosen);
  }
}

const isEdit = computed<boolean>(() => props.editingRule !== null);

function emptyDestinationSettings(): DestinationSettings {
  return { template: '', throttleSec: '', silentFrom: '', silentTo: '', maxPerHour: '', enabled: true };
}

function ensureDestinationSettings(targetId: number): DestinationSettings {
  if (!ruleDestinationSettings.value[targetId]) {
    ruleDestinationSettings.value[targetId] = emptyDestinationSettings();
  }
  return ruleDestinationSettings.value[targetId];
}

watch(ruleTargetIds, (targetIds) => {
  for (const targetId of targetIds) ensureDestinationSettings(targetId);
});

const selectedTargetIdSet = computed<Set<number>>(() => new Set(ruleTargetIds.value));
const selectedAccountSet = computed<Set<string>>(() => new Set(selectedAccounts.value));
const selectedGroupSet = computed<Set<string>>(() => new Set(selectedGroups.value));
const selectedIngestSet = computed<Set<IngestSource>>(() => new Set(ruleIngestSources.value));

const selectedRuleTargets = computed<TargetRow[]>(() =>
  props.allTargets.filter((target) => selectedTargetIdSet.value.has(target.id)),
);

const historySelectedCount = computed<number>(
  () => HISTORY_INGEST_OPTIONS.filter((opt) => selectedIngestSet.value.has(opt.value)).length,
);

const keywordList = computed<string[]>(() => splitMultiValue(ruleKeywords.value));
const senderUidList = computed<string[]>(() => splitMultiValue(ruleSenderUids.value));
const senderNameList = computed<string[]>(() => splitMultiValue(ruleSenderNames.value));

const ruleHasCondition = computed<boolean>(
  () =>
    keywordList.value.length > 0 ||
    selectedMessageTypes.value.length > 0 ||
    senderUidList.value.length > 0 ||
    senderNameList.value.length > 0,
);
const ruleHasDestinations = computed<boolean>(() => ruleTargetIds.value.length > 0);

const regexValidationError = computed<string>(() => {
  if (ruleMatchType.value !== 'regex') return '';
  for (const pattern of keywordList.value) {
    try {
      new RegExp(pattern);
    } catch {
      return copy('regexInvalidError', { pattern });
    }
  }
  return '';
});

const templatePreviewByTargetId = computed<Record<number, string>>(() => {
  const sampleKeywords = keywordList.value.join('、') || undefined;
  const sampleTypes = selectedMessageTypes.value.length
    ? selectedMessageTypes.value
        .map((mt) => t(`admin.ui.telegram.phase1.messageTypes.${mt}`))
        .join('、')
    : undefined;
  const previews: Record<number, string> = {};
  for (const target of selectedRuleTargets.value) {
    const template = ruleDestinationSettings.value[target.id]?.template ?? '';
    previews[target.id] = renderTemplatePreview(template, {
      keywords: sampleKeywords,
      messageType: sampleTypes,
    });
  }
  return previews;
});

const quietHoursErrorByTargetId = computed<Record<number, string>>(() => {
  const errors: Record<number, string> = {};
  for (const targetId of ruleTargetIds.value) {
    const settings = ruleDestinationSettings.value[targetId];
    if (!settings) continue;
    const hasFrom = Boolean(settings.silentFrom.trim());
    const hasTo = Boolean(settings.silentTo.trim());
    if (hasFrom !== hasTo) errors[targetId] = copy('quietHoursPairError');
  }
  return errors;
});

const anyQuietHoursError = computed<boolean>(() =>
  Object.keys(quietHoursErrorByTargetId.value).length > 0,
);

const accountNameMap = computed<Map<string, string>>(() => {
  const map = new Map<string, string>();
  for (const acc of props.accounts) {
    map.set(acc.accountId, acc.screenName || acc.label || acc.accountId);
  }
  return map;
});

const filteredAccountOptions = computed<Account[]>(() => {
  const q = accountSearch.value.trim().toLowerCase();
  if (!q) return props.accounts;
  return props.accounts.filter((acc) => {
    const label = `${acc.screenName ?? ''} ${acc.label ?? ''} ${acc.accountId}`.toLowerCase();
    return label.includes(q);
  });
});

interface GroupOption {
  groupId: string;
  name: string;
  accountLabels: string[];
}

const allGroupOptions = computed<GroupOption[]>(() => {
  const map = new Map<string, { groupId: string; name: string; accountLabels: Set<string> }>();
  const dir = groupDirectory?.groups.value;
  if (!dir) return [];
  const scopeAccounts =
    selectedAccounts.value.length > 0
      ? selectedAccounts.value
      : props.accounts.map((acc) => acc.accountId);
  const accountIds = scopeAccounts.length > 0 ? scopeAccounts : [...dir.keys()];
  for (const accountId of accountIds) {
    const list: Group[] = dir.get(accountId) ?? [];
    const accLabel = accountNameMap.value.get(accountId) ?? accountId;
    for (const group of list) {
      const existing = map.get(group.groupId);
      if (existing) {
        existing.accountLabels.add(accLabel);
      } else {
        map.set(group.groupId, {
          groupId: group.groupId,
          name: group.name || group.groupId,
          accountLabels: new Set([accLabel]),
        });
      }
    }
  }
  return [...map.values()].map((entry) => ({
    groupId: entry.groupId,
    name: entry.name,
    accountLabels: [...entry.accountLabels],
  }));
});

const groupNameMap = computed<Map<string, string>>(() => {
  const map = new Map<string, string>();
  const dir = groupDirectory?.groups.value;
  if (!dir) return map;
  for (const list of dir.values()) {
    for (const group of list) {
      if (group.name && !map.has(group.groupId)) map.set(group.groupId, group.name);
    }
  }
  return map;
});

const filteredGroupOptions = computed<GroupOption[]>(() => {
  const q = groupSearch.value.trim().toLowerCase();
  if (!q) return allGroupOptions.value;
  return allGroupOptions.value.filter((g) => {
    const hay = `${g.name} ${g.groupId} ${g.accountLabels.join(' ')}`.toLowerCase();
    return hay.includes(q);
  });
});

async function ensureAllAccountGroups(): Promise<void> {
  if (!groupDirectory || !props.accounts.length) return;
  loadingGroups.value = true;
  try {
    await Promise.allSettled(props.accounts.map((acc) => groupDirectory.ensure(acc.accountId)));
  } finally {
    loadingGroups.value = false;
  }
}

function populateForm(rule: RuleRow | null): void {
  modalError.value = '';
  appliedMsgTypeNotice.value = '';
  syntaxDismissed.value = false;
  accountSearch.value = '';
  customAccountInput.value = '';
  groupSearch.value = '';
  customGroupInput.value = '';

  if (!rule) {
    ruleName.value = '';
    ruleKeywords.value = '';
    ruleMatchType.value = 'contains';
    selectedMessageTypes.value = [];
    selectedAccounts.value = [];
    selectedGroups.value = [];
    ruleSenderUids.value = '';
    ruleSenderNames.value = '';
    ruleIngestSources.value = ['realtime', 'latest-poll'];
    ruleDestinationSettings.value = {};
    historySourcesOpen.value = false;
    const defaultTarget =
      props.targets.find((target) => target.enabled === 1) ??
      props.allTargets.find((target) => target.enabled === 1);
    ruleTargetIds.value = defaultTarget ? [defaultTarget.id] : [];
    if (defaultTarget) ensureDestinationSettings(defaultTarget.id);
    return;
  }

  ruleTargetIds.value = rule.destinations.map((destination) => destination.targetId);
  ruleName.value = rule.name;
  ruleKeywords.value = rule.keywords.join('\n');
  ruleMatchType.value = (rule.matchType as RuleMatchType) || 'contains';
  selectedMessageTypes.value = [...((rule.messageTypes ?? []) as MonitorMessageType[])];
  ruleDestinationSettings.value = Object.fromEntries(
    rule.destinations.map((destination) => [
      destination.targetId,
      {
        template: destination.template,
        throttleSec: String(destination.pushStrategy.throttleSec || ''),
        silentFrom: String(destination.pushStrategy.silentFrom || ''),
        silentTo: String(destination.pushStrategy.silentTo || ''),
        maxPerHour: String(destination.pushStrategy.maxPerHour || ''),
        enabled: destination.enabled === 1,
      },
    ]),
  );
  selectedAccounts.value = [...rule.sourceAccounts];
  selectedGroups.value = [...rule.sourceGroups];
  ruleSenderUids.value = rule.sourceSenderUids.join('\n');
  ruleSenderNames.value = rule.sourceSenderNames.join('\n');
  ruleIngestSources.value = [...(rule.ingestSources as IngestSource[])];
  const ingestSet = new Set(ruleIngestSources.value);
  historySourcesOpen.value = HISTORY_INGEST_OPTIONS.some((opt) => ingestSet.has(opt.value));
}

watch(
  () => [props.open, props.editingRule] as const,
  ([open]) => {
    if (open) {
      populateForm(props.editingRule);
      void ensureAllAccountGroups();
    } else {
      modalError.value = '';
    }
  },
  { immediate: true },
);

function toggleAccount(accountId: string): void {
  if (selectedAccountSet.value.has(accountId)) {
    selectedAccounts.value = selectedAccounts.value.filter((id) => id !== accountId);
  } else {
    selectedAccounts.value = [...selectedAccounts.value, accountId];
  }
}

function addCustomAccount(): void {
  const items = splitMultiValue(customAccountInput.value);
  if (!items.length) return;
  const set = new Set([...selectedAccounts.value, ...items]);
  selectedAccounts.value = [...set];
  customAccountInput.value = '';
}

function toggleGroup(groupId: string): void {
  if (selectedGroupSet.value.has(groupId)) {
    selectedGroups.value = selectedGroups.value.filter((id) => id !== groupId);
  } else {
    selectedGroups.value = [...selectedGroups.value, groupId];
  }
}

function addCustomGroup(): void {
  const items = splitMultiValue(customGroupInput.value);
  if (!items.length) return;
  const set = new Set([...selectedGroups.value, ...items]);
  selectedGroups.value = [...set];
  customGroupInput.value = '';
}

function insertTemplateVar(targetId: number, token: string): void {
  const settings = ensureDestinationSettings(targetId);
  const current = settings.template;
  settings.template = current ? `${current}${current.endsWith(' ') || current.endsWith('\n') ? '' : ' '}${token}` : token;
}

function fillDefaultTemplate(targetId: number): void {
  const settings = ensureDestinationSettings(targetId);
  settings.template = defaultTemplate();
}

function handleClose(): void {
  modalError.value = '';
  emit('close');
}

async function handleSubmit(): Promise<void> {
  modalError.value = '';
  if (!ruleHasDestinations.value || !ruleHasCondition.value || ruleIngestSources.value.length === 0) return;
  if (regexValidationError.value) {
    modalError.value = regexValidationError.value;
    return;
  }
  if (anyQuietHoursError.value) {
    modalError.value = copy('quietHoursPairError');
    return;
  }

  const payload: notifyApi.RuleInput = {
    platform: props.platform,
    destinations: ruleTargetIds.value.map((targetId) => {
      const settings = ensureDestinationSettings(targetId);
      const pushStrategy: Record<string, unknown> = {};
      if (String(settings.throttleSec).trim()) pushStrategy.throttleSec = Number(settings.throttleSec);
      if (String(settings.silentFrom).trim()) pushStrategy.silentFrom = String(settings.silentFrom).trim();
      if (String(settings.silentTo).trim()) pushStrategy.silentTo = String(settings.silentTo).trim();
      if (String(settings.maxPerHour).trim()) pushStrategy.maxPerHour = Number(settings.maxPerHour);
      return {
        targetId,
        template: settings.template,
        pushStrategy,
        enabled: settings.enabled,
      };
    }),
    name: ruleName.value.trim(),
    keywords: keywordList.value,
    matchType: ruleMatchType.value,
    messageTypes: selectedMessageTypes.value,
    sourceAccounts: selectedAccounts.value,
    sourceGroups: selectedGroups.value,
    sourceSenderUids: senderUidList.value,
    sourceSenderNames: senderNameList.value,
    ingestSources: ruleIngestSources.value,
  };

  submitting.value = true;
  try {
    await notifyApi.saveRule(props.editingRule?.id ?? null, payload);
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
      isEdit ? t('admin.ui.telegram.phase1.editRuleTitle') : t('admin.ui.telegram.phase1.createRuleTitle')
    "
    width="min(960px, 100%)"
    form-id="notify-rule-form"
    @close="handleClose"
    @submit="handleSubmit"
  >
    <div class="modal-form">
      <div v-if="!isEdit" class="rule-presets-bar">
        <span class="rule-preset-label">{{ $t('admin.ui.telegram.phase1.rulePresets.title') }}</span>
        <div class="rule-preset-buttons">
          <button
            v-for="preset in RULE_PRESETS"
            :key="preset.key"
            type="button"
            class="rule-preset-btn"
            @click="applyRulePreset(preset)"
          >
            {{ $t(preset.labelKey) }}
          </button>
        </div>
      </div>

      <fieldset class="source-picker destination-picker">
        <legend>{{ $t('admin.ui.telegram.phase1.deliveryDestinations') }}</legend>
        <label v-for="target in allTargets" :key="target.id" class="checkbox destination-option">
          <input
            v-model="ruleTargetIds"
            type="checkbox"
            :value="target.id"
            :disabled="target.enabled !== 1 && !selectedTargetIdSet.has(target.id)"
          />
          <span>{{ targetLabel(target) }}</span>
        </label>
        <small v-if="!allTargets.length" class="source-error">{{
          $t('admin.ui.telegram.phase1.noTargets')
        }}</small>
        <small v-else-if="!ruleHasDestinations" class="source-error">{{
          $t('admin.ui.telegram.phase1.destinationRequired')
        }}</small>
        <small class="muted">{{ $t('admin.ui.telegram.phase1.destinationPolicyHint') }}</small>
      </fieldset>

      <section
        v-for="target in selectedRuleTargets"
        :key="target.id"
        class="source-picker destination-settings-card"
      >
        <div class="entity-subsection-head destination-card-head">
          <div>
            <h3>{{ targetLabel(target) }}</h3>
            <p>{{ $t('admin.ui.telegram.phase1.destinationSettings') }}</p>
          </div>
          <label class="checkbox">
            <input v-model="ruleDestinationSettings[target.id].enabled" type="checkbox" />
            <span>{{ $t('admin.ui.telegram.phase1.routeEnabled') }}</span>
          </label>
        </div>

        <div class="modal-field template-field">
          <div class="template-toolbar">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.templatePlaceholder') }}</span>
            <button
              type="button"
              class="mini-link"
              @click="fillDefaultTemplate(target.id)"
            >
              {{ copy('insertDefaultTemplate') }}
            </button>
          </div>
          <div class="template-var-bar">
            <span class="muted">{{ copy('templateVarsLabel') }}</span>
            <button
              v-for="token in TEMPLATE_VARIABLES"
              :key="token"
              type="button"
              class="var-chip"
              @click="insertTemplateVar(target.id, token)"
            >
              {{ token }}
            </button>
          </div>
          <textarea
            v-model="ruleDestinationSettings[target.id].template"
            class="tg-input wide"
            rows="3"
            :placeholder="$t('admin.ui.telegram.phase1.templatePlaceholder')"
          ></textarea>
          <div class="template-preview-card">
            <div class="template-preview-title">{{ copy('templatePreviewTitle') }}</div>
            <pre class="template-preview-body">{{ templatePreviewByTargetId[target.id] }}</pre>
          </div>
        </div>

        <div class="row destination-strategy-row">
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.throttlePlaceholder') }}</span>
            <input
              v-model="ruleDestinationSettings[target.id].throttleSec"
              class="tg-input"
              type="number"
              min="0"
              :placeholder="$t('admin.ui.telegram.phase1.throttlePlaceholder')"
            />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.silentFromPlaceholder') }}</span>
            <input
              v-model="ruleDestinationSettings[target.id].silentFrom"
              class="tg-input"
              type="time"
              :placeholder="$t('admin.ui.telegram.phase1.silentFromPlaceholder')"
            />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.silentToPlaceholder') }}</span>
            <input
              v-model="ruleDestinationSettings[target.id].silentTo"
              class="tg-input"
              type="time"
              :placeholder="$t('admin.ui.telegram.phase1.silentToPlaceholder')"
            />
          </label>
          <label class="modal-field">
            <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.maxPerHourPlaceholder') }}</span>
            <input
              v-model="ruleDestinationSettings[target.id].maxPerHour"
              class="tg-input"
              type="number"
              min="0"
              :placeholder="$t('admin.ui.telegram.phase1.maxPerHourPlaceholder')"
            />
          </label>
        </div>
        <small v-if="quietHoursErrorByTargetId[target.id]" class="source-error">
          {{ quietHoursErrorByTargetId[target.id] }}
        </small>
      </section>

      <div class="row">
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.ruleName') }}</span>
          <input
            v-model="ruleName"
            class="tg-input"
            autocomplete="off"
            :placeholder="$t('admin.ui.telegram.phase1.ruleName')"
          />
        </label>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.matchType') }}</span>
          <select v-model="ruleMatchType" class="tg-input">
            <option value="contains">{{ $t('admin.ui.telegram.phase1.matchContains') }}</option>
            <option value="exact">{{ $t('admin.ui.telegram.phase1.matchExact') }}</option>
            <option value="regex">{{ $t('admin.ui.telegram.phase1.matchRegex') }}</option>
          </select>
        </label>
      </div>

      <div class="modal-field">
        <span class="modal-field-label">{{ $t('admin.ui.keywordSearchLabel') }}</span>
        <div class="syntax-input-wrap">
          <textarea
            ref="keywordsInputRef"
            v-model="ruleKeywords"
            class="tg-input wide"
            rows="3"
            :placeholder="$t('admin.ui.telegram.phase1.keywordsPlaceholder')"
            @input="onKeywordsInput"
            @focus="onKeywordsFocus"
            @blur="onKeywordsBlur"
            @click="syncKeywordsCaret"
            @keyup="syncKeywordsCaret"
            @keydown="onKeywordsKeydown"
          ></textarea>
          <MsgTypeSuggestPopover
            v-if="showKeywordMsgTypePopover"
            :options="keywordMsgTypeSuggestions"
            :active-index="syntaxActiveIndex"
            :hint="$t('admin.ui.telegram.phase1.msgTypeSyntaxHint')"
            @hover="syntaxActiveIndex = $event"
            @select="selectKeywordMsgType"
          />
        </div>
        <small v-if="appliedMsgTypeNotice" class="modal-field-hint applied-msgtype-hint">
          {{ appliedMsgTypeNotice }}
        </small>
      </div>
      <small v-if="!ruleHasCondition" class="source-error">{{
        $t('admin.ui.telegram.phase1.ruleConditionRequired')
      }}</small>
      <small v-if="regexValidationError" class="source-error">{{ regexValidationError }}</small>

      <fieldset class="source-picker">
        <legend>{{ $t('admin.ui.telegram.phase1.messageTypesTitle') }}</legend>
        <div class="ingest-group-options">
          <label v-for="option in MESSAGE_TYPE_OPTIONS" :key="option.value" class="checkbox">
            <input v-model="selectedMessageTypes" type="checkbox" :value="option.value" />
            <span>{{ $t(option.labelKey) }}</span>
            <code class="msgtype-code-tag">{{ option.value }}</code>
          </label>
        </div>
        <small class="muted">{{ $t('admin.ui.telegram.phase1.messageTypesHint') }}</small>
      </fieldset>

      <fieldset class="source-picker ingest-picker">
        <legend>{{ $t('admin.ui.telegram.phase1.ingestSourcesTitle') }}</legend>
        <div class="ingest-group">
          <div class="ingest-group-label">{{ copy('ingestCommonGroup') }}</div>
          <div class="ingest-group-options">
            <label v-for="option in COMMON_INGEST_OPTIONS" :key="option.value" class="checkbox">
              <input v-model="ruleIngestSources" type="checkbox" :value="option.value" />
              <span>{{ $t(option.labelKey) }}</span>
            </label>
          </div>
        </div>
        <div class="ingest-group ingest-history-group">
          <button
            type="button"
            class="collapsible-toggle compact-toggle"
            :aria-expanded="historySourcesOpen"
            @click="historySourcesOpen = !historySourcesOpen"
          >
            <span>{{ copy('ingestHistoryGroup') }}</span>
            <span v-if="historySelectedCount > 0" class="data-chip keyword-chip">
              {{ copy('ingestHistorySelected', { count: historySelectedCount }) }}
            </span>
            <span class="collapsible-caret">{{ historySourcesOpen ? '▾' : '▸' }}</span>
          </button>
          <div v-if="historySourcesOpen" class="ingest-group-options history-options">
            <label v-for="option in HISTORY_INGEST_OPTIONS" :key="option.value" class="checkbox">
              <input v-model="ruleIngestSources" type="checkbox" :value="option.value" />
              <span>{{ $t(option.labelKey) }}</span>
            </label>
          </div>
        </div>
        <small v-if="ruleIngestSources.length === 0" class="source-error">{{
          $t('admin.ui.telegram.phase1.ingestSourcesRequired')
        }}</small>
      </fieldset>

      <div class="picker-grid">
        <div class="multi-picker">
          <div class="modal-field-label">{{ $t('admin.ui.telegram.phase1.accountsPlaceholder') }}</div>
          <div class="picker-chips">
            <span v-if="!selectedAccounts.length" class="muted">{{ copy('pickerAllSelected') }}</span>
            <span v-for="id in selectedAccounts" :key="id" class="picker-chip">
              <span>{{ accountNameMap.get(id) ? `${accountNameMap.get(id)} (${id})` : id }}</span>
              <button type="button" class="chip-remove" @click="toggleAccount(id)">&times;</button>
            </span>
          </div>
          <input
            v-if="accounts.length"
            v-model="accountSearch"
            class="tg-input compact-input"
            autocomplete="off"
            :placeholder="copy('pickerSearchAccounts')"
          />
          <div v-if="accounts.length" class="picker-list">
            <div v-if="!filteredAccountOptions.length" class="muted picker-empty">
              {{ copy('pickerNoOptions') }}
            </div>
            <label v-for="acc in filteredAccountOptions" :key="acc.accountId" class="picker-option">
              <input
                type="checkbox"
                :checked="selectedAccountSet.has(acc.accountId)"
                @change="toggleAccount(acc.accountId)"
              />
              <span>{{ acc.screenName || acc.label || acc.accountId }}</span>
              <small class="mono-value">{{ acc.accountId }}</small>
            </label>
          </div>
          <div class="picker-custom-row">
            <input
              v-model="customAccountInput"
              class="tg-input compact-input"
              autocomplete="off"
              :placeholder="copy('pickerAddCustomId')"
              @keydown.enter.prevent="addCustomAccount"
            />
            <button type="button" class="tg-btn ghost compact-btn" @click="addCustomAccount">
              {{ copy('pickerAddBtn') }}
            </button>
          </div>
        </div>

        <div class="multi-picker">
          <div class="modal-field-label">{{ $t('admin.ui.telegram.phase1.groupsPlaceholderNew') }}</div>
          <div class="picker-chips">
            <span v-if="!selectedGroups.length" class="muted">{{ copy('pickerAllSelected') }}</span>
            <span v-for="id in selectedGroups" :key="id" class="picker-chip">
              <span>{{ groupNameMap.get(id) ? `${groupNameMap.get(id)} (${id})` : id }}</span>
              <button type="button" class="chip-remove" @click="toggleGroup(id)">&times;</button>
            </span>
          </div>
          <input
            v-model="groupSearch"
            class="tg-input compact-input"
            autocomplete="off"
            :placeholder="copy('pickerSearchGroups')"
          />
          <div class="picker-list">
            <div v-if="loadingGroups && !allGroupOptions.length" class="muted picker-empty">
              {{ copy('pickerLoadingGroups') }}
            </div>
            <div v-else-if="!filteredGroupOptions.length" class="muted picker-empty">
              {{ copy('pickerNoOptions') }}
            </div>
            <label v-for="group in filteredGroupOptions" :key="group.groupId" class="picker-option">
              <input
                type="checkbox"
                :checked="selectedGroupSet.has(group.groupId)"
                @change="toggleGroup(group.groupId)"
              />
              <span>{{ group.name }}</span>
              <small class="mono-value">{{ group.groupId }}</small>
            </label>
          </div>
          <div class="picker-custom-row">
            <input
              v-model="customGroupInput"
              class="tg-input compact-input"
              autocomplete="off"
              :placeholder="copy('pickerAddCustomId')"
              @keydown.enter.prevent="addCustomGroup"
            />
            <button type="button" class="tg-btn ghost compact-btn" @click="addCustomGroup">
              {{ copy('pickerAddBtn') }}
            </button>
          </div>
        </div>
      </div>

      <div class="row">
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.senderUidPlaceholder') }}</span>
          <input
            v-model="ruleSenderUids"
            class="tg-input"
            autocomplete="off"
            :placeholder="$t('admin.ui.telegram.phase1.senderUidPlaceholder')"
          />
        </label>
        <label class="modal-field">
          <span class="modal-field-label">{{ $t('admin.ui.telegram.phase1.senderNamePlaceholder') }}</span>
          <input
            v-model="ruleSenderNames"
            class="tg-input"
            autocomplete="off"
            :placeholder="$t('admin.ui.telegram.phase1.senderNamePlaceholder')"
          />
        </label>
      </div>
      <small class="muted">{{ $t('admin.ui.telegram.phase1.conditionLogicHint') }}</small>
    </div>

    <template #footer>
      <div v-if="modalError" class="feedback modal-feedback" role="alert" aria-live="polite">
        {{ modalError }}
      </div>
      <button class="tg-btn ghost" type="button" @click="handleClose">
        {{ isEdit ? $t('admin.ui.telegram.phase1.cancelEdit') : $t('common.close') }}
      </button>
      <button
        class="tg-btn"
        type="submit"
        form="notify-rule-form"
        :disabled="
          submitting ||
          ruleIngestSources.length === 0 ||
          !ruleHasCondition ||
          !ruleHasDestinations ||
          Boolean(regexValidationError) ||
          anyQuietHoursError
        "
      >
        {{ isEdit ? $t('admin.ui.telegram.phase1.updateRule') : $t('admin.ui.telegram.phase1.createRule') }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.rule-presets-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px dashed var(--color-line);
  border-radius: 8px;
  background: var(--color-wash);
}

.rule-preset-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-muted);
}

.rule-preset-buttons {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.rule-preset-btn {
  padding: 4px 10px;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-size: 12px;
  cursor: pointer;
  transition:
    border-color 120ms ease,
    background 120ms ease,
    color 120ms ease;
}

.rule-preset-btn:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}
</style>
