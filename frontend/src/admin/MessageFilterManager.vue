<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import { listAccountGroups, listAccounts } from '../api/accounts';
import {
  getMessageFilterSettings,
  updateMessageFilterSettings,
  type MessageFilterMatchType,
  type MessageFilterRule,
  type MessageFilterSettings,
} from '../api/message-filters';
import { formatTime } from '../utils/format';
import { createLatestTask } from '../utils/latest-task';
import { HttpError, localizedError } from '../utils/api';
import { requestAlert, requestConfirm } from './confirm-dialog';

const MAX_RULES = 100 satisfies number;
const MAX_PATTERN_LEN = 200 satisfies number;
const MAX_SENDER_NAME_LEN = 100 satisfies number;
const MAX_NOTE_LEN = 120 satisfies number;
const SENDER_UID_RE = /^[1-9][0-9]{0,29}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const hideAllSystem = ref<boolean>(false);
const hideFansGroup = ref<boolean>(false);
const exemptSpecialFollows = ref<boolean>(false);
const rules = ref<MessageFilterRule[]>([]);
const updatedAt = ref<number>(0);

const availableGroups = ref<Array<{ groupId: string; name: string }>>([]);

const loading = ref<boolean>(false);
const saving = ref<boolean>(false);
const loadError = ref<string>('');
const statusMsg = ref<string>('');

const editingId = ref<string>('');
const formMatchType = ref<MessageFilterMatchType>('keyword');
const formPattern = ref<string>('');
const formSystemOnly = ref<boolean>(false);
const formGroupIds = ref<string[]>([]);
const formNote = ref<string>('');

interface PresetDefinition {
  key: string;
  labelKey: string;
  matchType: MessageFilterMatchType;
  pattern: string;
  systemOnly: boolean;
  noteKey: string;
}

const PRESETS: readonly PresetDefinition[] = [
  {
    key: 'fansgroup-badge',
    labelKey: 'admin.ui.messageFilters.presets.fansGroupBadge',
    matchType: 'regex',
    pattern: '恭喜.*(?:获得|蝉联).*标识',
    systemOnly: true,
    noteKey: 'admin.ui.messageFilters.presets.fansGroupBadgeNote',
  },
  {
    key: 'best-luck',
    labelKey: 'admin.ui.messageFilters.presets.bestLuck',
    matchType: 'keyword',
    pattern: '最佳手气',
    systemOnly: true,
    noteKey: 'admin.ui.messageFilters.presets.bestLuckNote',
  },
  {
    key: 'level-up',
    labelKey: 'admin.ui.messageFilters.presets.levelUp',
    matchType: 'regex',
    pattern: '恭喜.*升级至',
    systemOnly: true,
    noteKey: 'admin.ui.messageFilters.presets.levelUpNote',
  },
  {
    key: 'recall-notice',
    labelKey: 'admin.ui.messageFilters.presets.recallNotice',
    matchType: 'keyword',
    pattern: '撤回了一条消息',
    systemOnly: true,
    noteKey: 'admin.ui.messageFilters.presets.recallNoticeNote',
  },
  {
    key: 'fansgroup-uid',
    labelKey: 'admin.ui.messageFilters.presets.fansGroupUid',
    matchType: 'sender_uid',
    pattern: '5394206608',
    systemOnly: false,
    noteKey: 'admin.ui.messageFilters.presets.fansGroupUidNote',
  },
];

const patternHint = computed<string>(() => {
  switch (formMatchType.value) {
    case 'regex':
      return t('admin.ui.messageFilters.hints.regex');
    case 'sender_uid':
      return t('admin.ui.messageFilters.hints.senderUid');
    case 'sender_name':
      return t('admin.ui.messageFilters.hints.senderName');
    default:
      return t('admin.ui.messageFilters.hints.keyword');
  }
});

function applySettings(settings: MessageFilterSettings): void {
  hideAllSystem.value = settings.hideAllSystem;
  hideFansGroup.value = settings.hideFansGroup;
  exemptSpecialFollows.value = settings.exemptSpecialFollows;
  rules.value = settings.rules;
  updatedAt.value = settings.updatedAt;
}

const groupNameById = computed<Map<string, string>>(() => {
  const m = new Map<string, string>();
  for (const g of availableGroups.value) {
    m.set(g.groupId, g.name || g.groupId);
  }
  return m;
});

function toggleFormGroup(groupId: string): void {
  const idx = formGroupIds.value.indexOf(groupId);
  if (idx >= 0) {
    formGroupIds.value = formGroupIds.value.filter((id) => id !== groupId);
  } else {
    formGroupIds.value = [...formGroupIds.value, groupId];
  }
}

function formatRuleGroups(groupIds?: string[]): string {
  if (!groupIds || groupIds.length === 0) {
    return t('admin.ui.messageFilters.allGroups');
  }
  const names = groupIds.map((id) => groupNameById.value.get(id) ?? id);
  if (names.length <= 2) return names.join('、');
  return `${names[0]}、${names[1]} +${names.length - 2}`;
}

async function loadAvailableGroups(): Promise<void> {
  try {
    const accounts = await listAccounts();
    const lists = await Promise.all(accounts.map((acc) => listAccountGroups(acc.accountId).catch(() => [])));
    const seen = new Map<string, { groupId: string; name: string }>();
    for (const grpList of lists) {
      for (const g of grpList) {
        if (!seen.has(g.groupId)) {
          seen.set(g.groupId, { groupId: g.groupId, name: g.name || g.groupId });
        }
      }
    }
    availableGroups.value = Array.from(seen.values());
  } catch {
    /* group list is optional metadata for rule scoping */
  }
}

const loader: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } = createLatestTask({
  load: (signal) => getMessageFilterSettings(signal),
  commit: (settings) => {
    applySettings(settings);
  },
  error: (error) => {
    loadError.value = localizedError(error, 'admin.ui.messageFilters.loadFailed');
  },
  pending: (value) => {
    loading.value = value;
    if (value) loadError.value = '';
  },
});
onUnmounted(loader.cancel);

function mapSaveError(error: unknown): string {
  if (error instanceof HttpError) {
    switch (error.code) {
      case 'TOO_MANY_RULES':
        return t('admin.ui.messageFilters.errors.tooManyRules', { max: MAX_RULES });
      case 'INVALID_FILTER_REGEX':
        return t('admin.ui.messageFilters.errors.invalidRegex', { detail: error.detail });
      case 'INVALID_SENDER_UID':
        return t('admin.ui.messageFilters.errors.invalidSenderUid');
      case 'DUPLICATE_FILTER_RULE':
        return t('admin.ui.messageFilters.errors.duplicateRule');
      case 'INVALID_FILTER_NOTE':
        return t('admin.ui.messageFilters.errors.noteTooLong', { max: MAX_NOTE_LEN });
      case 'INVALID_FILTER_MATCH_TYPE':
        return t('admin.ui.messageFilters.errors.invalidMatchType');
      case 'INVALID_FILTER_RULE':
        return error.detail || t('admin.ui.messageFilters.errors.invalidRule');
    }
  }
  return localizedError(error);
}

async function showValidationPopup(message: string): Promise<void> {
  await requestAlert({
    title: t('admin.ui.messageFilters.validationPopupTitle'),
    message,
    danger: true,
  });
}

async function showSaveErrorPopup(error: unknown): Promise<void> {
  await requestAlert({
    title: t('admin.ui.messageFilters.saveFailedTitle'),
    message: mapSaveError(error),
    danger: true,
  });
}

function normalizedPatternKey(
  matchType: MessageFilterMatchType,
  pattern: string,
  systemOnly: boolean,
  groupIds?: string[],
): string {
  const norm: string = matchType === 'keyword' || matchType === 'sender_name' ? pattern.toLowerCase() : pattern;
  const groupsKey = [...(groupIds ?? [])].sort().join('\x01');
  return `${matchType}\0${norm}\0${systemOnly ? '1' : '0'}\0${groupsKey}`;
}

function validateRuleInput(
  matchType: MessageFilterMatchType,
  rawPattern: string,
  systemOnly: boolean,
  rawNote: string,
  groupIds: string[] = [],
  ignoreId = '',
): { ok: true; pattern: string; note: string; groupIds: string[] } | { ok: false; message: string } {
  const pattern: string = rawPattern.trim();
  const note: string = rawNote.trim();

  if (!pattern) {
    return { ok: false, message: t('admin.ui.messageFilters.errors.emptyPattern') };
  }
  if (CONTROL_CHAR_RE.test(pattern)) {
    return { ok: false, message: t('admin.ui.messageFilters.errors.controlChars') };
  }
  if (CONTROL_CHAR_RE.test(note) || Array.from(note).length > MAX_NOTE_LEN) {
    return { ok: false, message: t('admin.ui.messageFilters.errors.noteTooLong', { max: MAX_NOTE_LEN }) };
  }

  const patLen: number = Array.from(pattern).length;
  if (matchType === 'sender_name') {
    if (patLen > MAX_SENDER_NAME_LEN) {
      return { ok: false, message: t('admin.ui.messageFilters.errors.senderNameTooLong', { max: MAX_SENDER_NAME_LEN }) };
    }
  } else if (patLen > MAX_PATTERN_LEN) {
    return { ok: false, message: t('admin.ui.messageFilters.errors.patternTooLong', { max: MAX_PATTERN_LEN }) };
  }

  if (matchType === 'sender_uid' && !SENDER_UID_RE.test(pattern)) {
    return { ok: false, message: t('admin.ui.messageFilters.errors.invalidSenderUid') };
  }
  if (matchType === 'regex') {
    try {
      new RegExp(pattern);
    } catch (err: unknown) {
      const detail: string = err instanceof Error ? err.message : String(err);
      return { ok: false, message: t('admin.ui.messageFilters.errors.invalidRegex', { detail }) };
    }
  }

  const cleanGroups = Array.from(new Set(groupIds.map((g) => g.trim()).filter(Boolean))).sort();
  const candidateKey: string = normalizedPatternKey(matchType, pattern, systemOnly, cleanGroups);
  const dup: boolean = rules.value.some(
    (r) => r.id !== ignoreId && normalizedPatternKey(r.matchType, r.pattern.trim(), r.systemOnly, r.groupIds) === candidateKey,
  );
  if (dup) {
    return { ok: false, message: t('admin.ui.messageFilters.errors.duplicateRule') };
  }
  if (!ignoreId && rules.value.length >= MAX_RULES) {
    return { ok: false, message: t('admin.ui.messageFilters.errors.tooManyRules', { max: MAX_RULES }) };
  }
  return { ok: true, pattern, note, groupIds: cleanGroups };
}

async function onToggleSwitch(
  field: 'hideAllSystem' | 'hideFansGroup' | 'exemptSpecialFollows',
  nextValue: boolean,
): Promise<void> {
  if (saving.value) return;
  const prevAll: boolean = hideAllSystem.value;
  const prevFans: boolean = hideFansGroup.value;
  const prevExempt: boolean = exemptSpecialFollows.value;
  if (field === 'hideAllSystem') hideAllSystem.value = nextValue;
  else if (field === 'hideFansGroup') hideFansGroup.value = nextValue;
  else exemptSpecialFollows.value = nextValue;

  saving.value = true;
  statusMsg.value = '';
  try {
    const saved = await updateMessageFilterSettings({ [field]: nextValue });
    applySettings(saved);
    statusMsg.value = t('admin.ui.messageFilters.saved');
  } catch (error: unknown) {
    hideAllSystem.value = prevAll;
    hideFansGroup.value = prevFans;
    exemptSpecialFollows.value = prevExempt;
    await showSaveErrorPopup(error);
  } finally {
    saving.value = false;
  }
}

function resetForm(): void {
  editingId.value = '';
  formMatchType.value = 'keyword';
  formPattern.value = '';
  formSystemOnly.value = false;
  formGroupIds.value = [];
  formNote.value = '';
}

function startEdit(rule: MessageFilterRule): void {
  editingId.value = rule.id;
  formMatchType.value = rule.matchType;
  formPattern.value = rule.pattern;
  formSystemOnly.value = rule.systemOnly;
  formGroupIds.value = [...(rule.groupIds ?? [])];
  formNote.value = rule.note;
}

async function saveRulesList(nextRules: Array<Omit<MessageFilterRule, 'id'> & { id?: string }>): Promise<boolean> {
  saving.value = true;
  statusMsg.value = '';
  try {
    const saved = await updateMessageFilterSettings({ rules: nextRules });
    applySettings(saved);
    statusMsg.value = t('admin.ui.messageFilters.saved');
    return true;
  } catch (error: unknown) {
    await showSaveErrorPopup(error);
    return false;
  } finally {
    saving.value = false;
  }
}

async function submitRuleForm(): Promise<void> {
  if (saving.value) return;
  const check = validateRuleInput(
    formMatchType.value,
    formPattern.value,
    formSystemOnly.value,
    formNote.value,
    formGroupIds.value,
    editingId.value,
  );
  if (!check.ok) {
    await showValidationPopup(check.message);
    return;
  }
  const nextRules = editingId.value
    ? rules.value.map((r) =>
        r.id === editingId.value
          ? {
              ...r,
              matchType: formMatchType.value,
              pattern: check.pattern,
              systemOnly: formSystemOnly.value,
              groupIds: check.groupIds,
              note: check.note,
            }
          : r,
      )
    : [
        ...rules.value,
        {
          enabled: true,
          matchType: formMatchType.value,
          pattern: check.pattern,
          systemOnly: formSystemOnly.value,
          groupIds: check.groupIds,
          note: check.note,
        },
      ];

  if (await saveRulesList(nextRules)) {
    resetForm();
  }
}

async function addPreset(preset: PresetDefinition): Promise<void> {
  if (saving.value) return;
  const note: string = t(preset.noteKey);
  const check = validateRuleInput(preset.matchType, preset.pattern, preset.systemOnly, note);
  if (!check.ok) {
    await showValidationPopup(check.message);
    return;
  }
  await saveRulesList([
    ...rules.value,
    {
      enabled: true,
      matchType: preset.matchType,
      pattern: check.pattern,
      systemOnly: preset.systemOnly,
      note: check.note,
    },
  ]);
}

async function toggleRuleEnabled(rule: MessageFilterRule): Promise<void> {
  if (saving.value) return;
  const previous = rule.enabled;
  rule.enabled = !previous;
  const nextRules = rules.value.map((r) => ({ ...r }));
  if (!(await saveRulesList(nextRules))) {
    rule.enabled = previous;
  }
}

async function toggleRuleScope(rule: MessageFilterRule): Promise<void> {
  if (saving.value) return;
  const nextSystemOnly = !rule.systemOnly;
  const candidateKey = normalizedPatternKey(rule.matchType, rule.pattern.trim(), nextSystemOnly, rule.groupIds);
  const dup = rules.value.some(
    (r) =>
      r.id !== rule.id &&
      normalizedPatternKey(r.matchType, r.pattern.trim(), r.systemOnly, r.groupIds) === candidateKey,
  );
  if (dup) {
    await showValidationPopup(t('admin.ui.messageFilters.errors.duplicateRule'));
    return;
  }
  const previous = rule.systemOnly;
  rule.systemOnly = nextSystemOnly;
  const nextRules = rules.value.map((r) => ({ ...r }));
  if (!(await saveRulesList(nextRules))) {
    rule.systemOnly = previous;
  }
}

async function removeRule(rule: MessageFilterRule): Promise<void> {
  if (saving.value) return;
  const ok: boolean = await requestConfirm({
    title: t('admin.ui.messageFilters.confirmDeleteTitle'),
    message: t('admin.ui.messageFilters.confirmDeleteRule', { pattern: rule.pattern }),
    confirmLabel: t('common.delete'),
  });
  if (!ok) return;
  const nextRules = rules.value.filter((r) => r.id !== rule.id);
  if (await saveRulesList(nextRules) && editingId.value === rule.id) {
    resetForm();
  }
}

async function clearAllRules(): Promise<void> {
  if (saving.value || rules.value.length === 0) return;
  const ok: boolean = await requestConfirm({
    title: t('admin.ui.messageFilters.confirmClearTitle'),
    message: t('admin.ui.messageFilters.confirmClearRules', { count: rules.value.length }),
    confirmLabel: t('common.delete'),
  });
  if (!ok) return;
  if (await saveRulesList([])) {
    resetForm();
  }
}

function matchTypeLabel(matchType: MessageFilterMatchType): string {
  return t(`admin.ui.messageFilters.matchTypes.${matchType}`);
}

onMounted(() => {
  void loader.run();
  void loadAvailableGroups();
});
</script>

<template>
  <section class="filter-manager">
    <div class="filter-head">
      <div>
        <div class="section-kicker">{{ $t('admin.ui.messageFilters.kicker') }}</div>
        <h2>{{ $t('admin.ui.messageFilters.title') }}</h2>
        <p>{{ $t('admin.ui.messageFilters.description') }}</p>
      </div>
      <div class="filter-meta">
        <span v-if="updatedAt > 0">{{ $t('admin.ui.messageFilters.updatedAt', { time: formatTime(updatedAt) }) }}</span>
        <span v-if="statusMsg" class="filter-saved">{{ statusMsg }}</span>
      </div>
    </div>

    <div v-if="loading" class="filter-state">{{ $t('common.loading') }}</div>
    <div v-else-if="loadError" class="filter-state error">
      <p>{{ loadError }}</p>
      <button type="button" class="admin-btn secondary" @click="loader.refresh">{{ $t('admin.ui.messageFilters.retry') }}</button>
    </div>

    <template v-else>
      <section class="filter-card">
        <div class="section-kicker">{{ $t('admin.ui.messageFilters.quickSection') }}</div>
        <div class="switch-list">
          <label class="switch-item">
            <input
              type="checkbox"
              :checked="hideFansGroup"
              :disabled="saving || hideAllSystem"
              @change="onToggleSwitch('hideFansGroup', ($event.target as HTMLInputElement).checked)"
            />
            <div>
              <strong>{{ $t('admin.ui.messageFilters.hideFansGroupTitle') }}</strong>
              <p>{{ $t('admin.ui.messageFilters.hideFansGroupDesc') }}</p>
            </div>
          </label>
          <label class="switch-item">
            <input
              type="checkbox"
              :checked="hideAllSystem"
              :disabled="saving"
              @change="onToggleSwitch('hideAllSystem', ($event.target as HTMLInputElement).checked)"
            />
            <div>
              <strong>{{ $t('admin.ui.messageFilters.hideAllSystemTitle') }}</strong>
              <p>{{ $t('admin.ui.messageFilters.hideAllSystemDesc') }}</p>
            </div>
          </label>
          <label class="switch-item">
            <input
              type="checkbox"
              :checked="exemptSpecialFollows"
              :disabled="saving"
              @change="onToggleSwitch('exemptSpecialFollows', ($event.target as HTMLInputElement).checked)"
            />
            <div>
              <strong>{{ $t('admin.ui.messageFilters.exemptSpecialFollowsTitle') }}</strong>
              <p>{{ $t('admin.ui.messageFilters.exemptSpecialFollowsDesc') }}</p>
            </div>
          </label>
        </div>
      </section>

      <section class="filter-card">
        <div class="section-kicker">{{ $t('admin.ui.messageFilters.presetsSection') }}</div>
        <p class="card-desc">{{ $t('admin.ui.messageFilters.presetsDesc') }}</p>
        <div class="preset-row">
          <button
            v-for="preset in PRESETS"
            :key="preset.key"
            type="button"
            class="admin-btn secondary"
            :disabled="saving"
            @click="addPreset(preset)"
          >
            + {{ $t(preset.labelKey) }}
          </button>
        </div>
      </section>

      <section class="filter-card">
        <div class="section-kicker">
          {{ editingId ? $t('admin.ui.messageFilters.editRuleTitle') : $t('admin.ui.messageFilters.addRuleTitle') }}
        </div>
        <form class="rule-form" novalidate @submit.prevent="submitRuleForm">
          <label class="field">
            <span>{{ $t('admin.ui.messageFilters.fieldMatchType') }}</span>
            <select v-model="formMatchType" class="admin-control">
              <option value="keyword">{{ $t('admin.ui.messageFilters.matchTypes.keyword') }}</option>
              <option value="regex">{{ $t('admin.ui.messageFilters.matchTypes.regex') }}</option>
              <option value="sender_uid">{{ $t('admin.ui.messageFilters.matchTypes.sender_uid') }}</option>
              <option value="sender_name">{{ $t('admin.ui.messageFilters.matchTypes.sender_name') }}</option>
            </select>
          </label>

          <label class="field field-wide">
            <span>{{ $t('admin.ui.messageFilters.fieldPattern') }}</span>
            <input
              v-model="formPattern"
              class="admin-control"
              type="text"
              autocomplete="off"
              spellcheck="false"
              :placeholder="patternHint"
            />
          </label>

          <label class="field">
            <span>{{ $t('admin.ui.messageFilters.fieldNote') }}</span>
            <input
              v-model="formNote"
              class="admin-control"
              type="text"
              autocomplete="off"
              :placeholder="$t('admin.ui.messageFilters.notePlaceholder')"
            />
          </label>

          <label class="checkbox-inline">
            <input v-model="formSystemOnly" type="checkbox" />
            <span>{{ $t('admin.ui.messageFilters.fieldSystemOnly') }}</span>
          </label>
          <p v-if="formSystemOnly" class="scope-warning-hint">
            {{ $t('admin.ui.messageFilters.systemOnlyWarningHint') }}
          </p>

          <div v-if="availableGroups.length > 0" class="group-scope-picker">
            <div class="group-scope-head">
              <span>{{ $t('admin.ui.messageFilters.fieldGroupScope') }}</span>
              <button
                v-if="formGroupIds.length > 0"
                type="button"
                class="mini-btn"
                @click="formGroupIds = []"
              >
                {{ $t('admin.ui.messageFilters.allGroups') }}
              </button>
            </div>
            <div class="group-chip-list">
              <button
                v-for="grp in availableGroups"
                :key="grp.groupId"
                type="button"
                class="group-chip"
                :class="{ active: formGroupIds.includes(grp.groupId) }"
                @click="toggleFormGroup(grp.groupId)"
              >
                {{ grp.name }}
              </button>
            </div>
            <span class="group-scope-hint">{{ $t('admin.ui.messageFilters.fieldGroupScopeHint') }}</span>
          </div>

          <div class="form-actions">
            <button type="submit" class="admin-btn" :disabled="saving">
              {{ editingId ? $t('admin.ui.messageFilters.saveRule') : $t('admin.ui.messageFilters.addRule') }}
            </button>
            <button v-if="editingId" type="button" class="admin-btn secondary" :disabled="saving" @click="resetForm">
              {{ $t('common.cancel') }}
            </button>
          </div>
        </form>
        <p class="format-hint">{{ patternHint }}</p>
      </section>

      <section class="filter-card">
        <div class="rules-head">
          <div>
            <div class="section-kicker">{{ $t('admin.ui.messageFilters.rulesSection') }}</div>
            <span class="rules-count">{{ $t('admin.ui.messageFilters.rulesCount', { count: rules.length, max: MAX_RULES }) }}</span>
          </div>
          <button
            v-if="rules.length > 0"
            type="button"
            class="filter-danger-btn"
            :disabled="saving"
            @click="clearAllRules"
          >
            {{ $t('admin.ui.messageFilters.clearRules') }}
          </button>
        </div>

        <div v-if="rules.length === 0" class="filter-empty">{{ $t('admin.ui.messageFilters.emptyRules') }}</div>
        <div v-else class="rules-table-wrap">
          <table class="rules-table">
            <thead>
              <tr>
                <th>{{ $t('admin.ui.messageFilters.colEnabled') }}</th>
                <th>{{ $t('admin.ui.messageFilters.colType') }}</th>
                <th>{{ $t('admin.ui.messageFilters.colPattern') }}</th>
                <th>{{ $t('admin.ui.messageFilters.colGroupScope') }}</th>
                <th>{{ $t('admin.ui.messageFilters.colScope') }}</th>
                <th>{{ $t('admin.ui.messageFilters.colNote') }}</th>
                <th>{{ $t('admin.ui.messageFilters.colActions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="rule in rules" :key="rule.id" :class="{ disabled: !rule.enabled }">
                <td>
                  <input
                    type="checkbox"
                    :checked="rule.enabled"
                    :disabled="saving"
                    @change="toggleRuleEnabled(rule)"
                  />
                </td>
                <td class="nowrap">{{ matchTypeLabel(rule.matchType) }}</td>
                <td class="pattern-cell"><code>{{ rule.pattern }}</code></td>
                <td class="nowrap">
                  <span class="group-scope-badge" :class="{ scoped: (rule.groupIds?.length ?? 0) > 0 }">
                    {{ formatRuleGroups(rule.groupIds) }}
                  </span>
                </td>
                <td class="nowrap scope-cell">
                  <button
                    type="button"
                    class="mini-btn"
                    :disabled="saving"
                    :title="$t('admin.ui.messageFilters.toggleScopeTooltip')"
                    @click="toggleRuleScope(rule)"
                  >
                    {{ rule.systemOnly ? $t('admin.ui.messageFilters.scopeSystemOnly') : $t('admin.ui.messageFilters.scopeAll') }}
                  </button>
                  <span
                    v-if="hideAllSystem && rule.systemOnly"
                    class="scope-shadowed-badge"
                    :title="$t('admin.ui.messageFilters.shadowedByHideAllTooltip')"
                  >
                    {{ $t('admin.ui.messageFilters.shadowedByHideAllBadge') }}
                  </span>
                </td>
                <td class="note-cell">{{ rule.note || '—' }}</td>
                <td class="actions-cell">
                  <button type="button" class="mini-btn" :disabled="saving" @click="startEdit(rule)">
                    {{ $t('admin.ui.messageFilters.edit') }}
                  </button>
                  <button type="button" class="mini-btn danger" :disabled="saving" @click="removeRule(rule)">
                    {{ $t('common.delete') }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </section>
</template>

<style scoped>
.filter-manager {
  display: grid;
  gap: 16px;
}
.filter-head {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: flex-start;
  flex-wrap: wrap;
}
.filter-head p,
.card-desc,
.format-hint {
  color: var(--color-muted);
  font-size: 12.5px;
  margin-top: 4px;
}
.filter-meta {
  display: flex;
  gap: 12px;
  align-items: center;
  color: var(--color-muted);
  font-size: 12px;
}
.filter-saved {
  color: var(--color-accent);
  font-weight: 600;
}
.filter-card {
  display: grid;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--color-line);
  border-radius: 10px;
  background: var(--color-panel);
}
.switch-list {
  display: grid;
  gap: 12px;
}
.switch-item {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  cursor: pointer;
}
.switch-item input {
  margin-top: 4px;
}
.switch-item strong {
  display: block;
  font-size: 13.5px;
}
.switch-item p {
  margin: 2px 0 0;
  color: var(--color-muted);
  font-size: 12.5px;
}
.preset-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.rule-form {
  display: grid;
  grid-template-columns: minmax(140px, 180px) minmax(220px, 1.6fr) minmax(160px, 1fr);
  gap: 10px;
  align-items: end;
}
.field {
  display: grid;
  gap: 5px;
  font-size: 12px;
  color: var(--color-muted);
}
.checkbox-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  grid-column: 1 / -1;
}
.form-actions {
  display: flex;
  gap: 8px;
  grid-column: 1 / -1;
}
.rules-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.rules-count {
  color: var(--color-muted);
  font-size: 12px;
}
.filter-danger-btn {
  border: 1px solid var(--color-danger);
  border-radius: 7px;
  background: transparent;
  color: var(--color-danger);
  padding: 6px 12px;
  font-size: 12px;
}
.filter-danger-btn:disabled {
  opacity: 0.45;
}
.filter-state,
.filter-empty {
  padding: 36px;
  border: 1px dashed var(--color-line);
  border-radius: 9px;
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
}
.filter-state.error {
  color: var(--color-danger);
  display: grid;
  gap: 10px;
  justify-items: center;
}
.rules-table-wrap {
  overflow: auto;
  border: 1px solid var(--color-line);
  border-radius: 8px;
}
.rules-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.rules-table th,
.rules-table td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--color-line);
  text-align: left;
  vertical-align: middle;
}
.rules-table th {
  color: var(--color-muted);
  background: var(--color-wash);
  white-space: nowrap;
}
.rules-table tr.disabled {
  opacity: 0.55;
}
.nowrap {
  white-space: nowrap;
}
.pattern-cell code {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--color-wash);
  word-break: break-all;
}
.note-cell {
  color: var(--color-muted);
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.actions-cell {
  display: flex;
  gap: 6px;
  white-space: nowrap;
}
.mini-btn {
  border: 1px solid var(--color-line);
  background: var(--color-panel);
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 12px;
}
.mini-btn.danger {
  color: var(--color-danger);
  border-color: var(--color-danger);
}
.scope-warning-hint {
  margin: 0;
  grid-column: 1 / -1;
  font-size: 12px;
  color: var(--color-warn, #b45309);
}
.scope-cell {
  display: flex;
  align-items: center;
  gap: 6px;
}
.scope-shadowed-badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 11px;
  background: rgba(180, 83, 9, 0.12);
  color: var(--color-warn, #b45309);
}
.group-scope-picker {
  grid-column: 1 / -1;
  display: grid;
  gap: 6px;
  padding-top: 4px;
}
.group-scope-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--color-muted);
  font-weight: 600;
}
.group-chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.group-chip {
  border: 1px solid var(--color-line);
  border-radius: 999px;
  padding: 3px 10px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
  cursor: pointer;
}
.group-chip.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}
.group-scope-hint {
  font-size: 11.5px;
  color: var(--color-muted);
}
.group-scope-badge {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  background: var(--color-wash);
  color: var(--color-muted);
}
.group-scope-badge.scoped {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 600;
}
@media (max-width: 820px) {
  .rule-form {
    grid-template-columns: 1fr;
  }
}
</style>
