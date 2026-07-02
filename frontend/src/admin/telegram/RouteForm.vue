<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Account } from '../../types';
import { resolveChatTarget } from '../../utils/telegram';
import { createRoute, updateRoute, type RoutePayload } from '../../api/telegram';
import {
  defaultTemplate,
  composeRouteConditions,
  joinMultiValue,
  parseRouteConditionsInput,
  splitMultiValue,
  type RouteEntry,
} from './model';

const props = defineProps<{
  botId: number;
  /** Route being edited, or null when creating a new one. */
  route: RouteEntry | null;
  accounts: Account[];
}>();

const emit = defineEmits<{
  saved: [];
  cancel: [];
  feedback: [message: string];
}>();

const label = ref('');
const targetChats = ref('');
const conditions = ref('');
const template = ref(defaultTemplate());
const enabled = ref(true);
const filterAccounts = ref<string[]>([]);
const filterGroups = ref('');
const advancedOpen = ref(false);
const saving = ref(false);
const fieldId = computed(() => props.route ? `route-${props.route.id}` : `bot-${props.botId}-new-route`);
const { t } = useI18n({ useScope: 'global' });

function resetFrom(route: RouteEntry | null): void {
  label.value = route?.label ?? '';
  targetChats.value = route?.targetChats ?? '';
  conditions.value = route ? composeRouteConditions(route) : '';
  template.value = route?.messageTemplate || defaultTemplate();
  enabled.value = route ? route.enabled === 1 : true;
  filterAccounts.value = route ? splitMultiValue(route.filterAccounts) : [];
  filterGroups.value = route?.filterGroups || '';
  // Auto-expand advanced options only when this route actually uses them.
  advancedOpen.value = Boolean(route && (
    (route.messageTemplate && route.messageTemplate !== defaultTemplate())
    || route.filterAccounts
    || route.filterGroups
  ));
}

resetFrom(props.route);
watch(() => props.route, resetFrom);

// Live resolution preview for the 推送目标 textarea (keeps the operator's raw
// text; shows what each line resolves to + warnings for unusable lines).
const targetPreview = computed(() =>
  targetChats.value
    .split(/[\n,]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(resolveChatTarget),
);
const targetDeliverable = computed(() => targetPreview.value.filter((t) => t.chatId));
const targetWarnings = computed(() => targetPreview.value.filter((t) => !t.chatId));

async function save(): Promise<void> {
  if (!label.value.trim()) {
    emit('feedback', t('admin.ui.telegram.routeNameRequired'));
    return;
  }
  if (!splitMultiValue(targetChats.value).length) {
    emit('feedback', t('admin.ui.telegram.destinationRequired'));
    return;
  }
  saving.value = true;
  try {
    const parsedConditions = parseRouteConditionsInput(conditions.value);
    const payload: RoutePayload = {
      botId: props.botId,
      label: label.value.trim(),
      targetChats: targetChats.value.trim(),
      keywords: joinMultiValue(parsedConditions.keywords),
      messageTemplate: template.value.trim(),
      enabled: enabled.value,
      filterAccounts: joinMultiValue(filterAccounts.value),
      filterGroups: filterGroups.value.trim(),
      filterSenderUids: joinMultiValue(parsedConditions.senderUids),
      filterSenderNames: joinMultiValue(parsedConditions.senderNames),
    };
    if (props.route) await updateRoute(props.route.id, payload);
    else await createRoute(payload);
    emit('feedback', t('admin.ui.telegram.routeSaved'));
    emit('saved');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.saveRouteFailed'));
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="editor">
    <div class="panel-title">{{ route ? $t('admin.ui.telegram.editRouteTitle') : $t('admin.ui.telegram.addRouteTitle') }}</div>
    <div class="editor-grid">
      <label class="field-label" :for="`${fieldId}-label`">{{ $t('admin.ui.telegram.routeName') }}</label>
      <div class="field-body">
        <div class="row field-inline">
          <input :id="`${fieldId}-label`" v-model="label" class="tg-input wide" :placeholder="$t('admin.ui.telegram.routeNamePlaceholder')" />
          <label class="checkbox"><input v-model="enabled" type="checkbox" /> {{ $t('admin.ui.telegram.enableRoute') }}</label>
        </div>
      </div>

      <label class="field-label" :for="`${fieldId}-targets`">{{ $t('admin.ui.telegram.destinations') }}</label>
      <div class="field-body">
        <textarea
          :id="`${fieldId}-targets`"
          v-model="targetChats"
          class="tg-input area"
          :placeholder="$t('admin.ui.telegramDestinationsPlaceholderSafe')"
        ></textarea>
        <div v-if="targetPreview.length" class="target-preview">
          <div v-if="targetDeliverable.length" class="preview-line ok">
            <strong>{{ $t('admin.ui.telegram.destinationPreview', { count: targetDeliverable.length }) }}</strong>
            <span v-for="(t, i) in targetDeliverable" :key="`ok-${i}`" class="chip">{{ t.chatId }}</span>
          </div>
          <div v-for="(t, i) in targetWarnings" :key="`warn-${i}`" class="preview-line warn">
            ⚠️ 「{{ t.raw }}」{{ t.warning }}
          </div>
        </div>
        <div class="muted">{{ $t('admin.ui.telegramDestinationHelpSafe') }}</div>
      </div>

      <label class="field-label" :for="`${fieldId}-conditions`">{{ $t('admin.ui.telegram.matchConditions') }}</label>
      <div class="field-body">
        <textarea
          :id="`${fieldId}-conditions`"
          v-model="conditions"
          class="tg-input area"
          :placeholder="$t('admin.ui.telegram.conditionsPlaceholder')"
        ></textarea>
      </div>

      <div class="field-label"></div>
      <div class="field-body">
        <button type="button" class="link-toggle" @click="advancedOpen = !advancedOpen">
          {{ advancedOpen ? '▾' : '▸' }} {{ $t('admin.ui.telegram.advancedOptions') }}
        </button>
      </div>

      <template v-if="advancedOpen">
        <label class="field-label" :for="`${fieldId}-template`">{{ $t('admin.ui.telegram.messageTemplate') }}</label>
        <div class="field-body">
          <textarea :id="`${fieldId}-template`" v-model="template" class="tg-input area" :placeholder="$t('admin.ui.telegram.messageTemplate')"></textarea>
        </div>

        <label class="field-label" :for="`${fieldId}-accounts`">{{ $t('admin.ui.telegram.filterAccounts') }}</label>
        <div class="field-body">
          <select :id="`${fieldId}-accounts`" v-model="filterAccounts" class="tg-input area-select" multiple>
            <option v-for="account in accounts" :key="account.accountId" :value="account.accountId">
              {{ account.screenName ?? account.label ?? account.accountId }}
            </option>
          </select>
        </div>

        <label class="field-label" :for="`${fieldId}-groups`">{{ $t('admin.ui.telegram.filterGroups') }}</label>
        <div class="field-body">
          <input :id="`${fieldId}-groups`" v-model="filterGroups" class="tg-input" :placeholder="$t('admin.ui.telegram.groupsPlaceholder')" />
        </div>
      </template>
    </div>
    <div class="row actions">
      <button class="tg-btn" :disabled="saving" @click="save">{{ saving ? $t('admin.ui.telegram.saving') : $t('admin.ui.telegram.saveRoute') }}</button>
      <button class="tg-btn ghost" @click="emit('cancel')">{{ $t('admin.ui.telegram.cancel') }}</button>
    </div>
  </div>
</template>
