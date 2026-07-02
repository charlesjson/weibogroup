<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Account } from '../../types';
import { resolveChatTarget } from '../../utils/telegram';
import { createRoute, updateRoute, type RoutePayload } from '../../api/telegram';
import {
  DEFAULT_TEMPLATE,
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
const template = ref(DEFAULT_TEMPLATE);
const enabled = ref(true);
const filterAccounts = ref<string[]>([]);
const filterGroups = ref('');
const advancedOpen = ref(false);
const saving = ref(false);
const fieldId = computed(() => props.route ? `route-${props.route.id}` : `bot-${props.botId}-new-route`);

function resetFrom(route: RouteEntry | null): void {
  label.value = route?.label ?? '';
  targetChats.value = route?.targetChats ?? '';
  conditions.value = route ? composeRouteConditions(route) : '';
  template.value = route?.messageTemplate || DEFAULT_TEMPLATE;
  enabled.value = route ? route.enabled === 1 : true;
  filterAccounts.value = route ? splitMultiValue(route.filterAccounts) : [];
  filterGroups.value = route?.filterGroups || '';
  // Auto-expand advanced options only when this route actually uses them.
  advancedOpen.value = Boolean(route && (
    (route.messageTemplate && route.messageTemplate !== DEFAULT_TEMPLATE)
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
    emit('feedback', '请输入规则名称');
    return;
  }
  if (!splitMultiValue(targetChats.value).length) {
    emit('feedback', '请至少配置一个推送目标群组或频道');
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
    emit('feedback', '规则已保存');
    emit('saved');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '保存规则失败');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="editor">
    <div class="panel-title">{{ route ? '编辑规则' : '新增规则' }}</div>
    <div class="editor-grid">
      <label class="field-label" :for="`${fieldId}-label`">规则名称</label>
      <div class="field-body">
        <div class="row field-inline">
          <input :id="`${fieldId}-label`" v-model="label" class="tg-input wide" placeholder="例如：苹果频道 / 指定人监控" />
          <label class="checkbox"><input v-model="enabled" type="checkbox" /> 启用规则</label>
        </div>
      </div>

      <label class="field-label" :for="`${fieldId}-targets`">推送目标</label>
      <div class="field-body">
        <textarea
          :id="`${fieldId}-targets`"
          v-model="targetChats"
          class="tg-input area"
          placeholder="每行一个目标，支持：&#10;  https://t.me/mychannel&#10;  @mychannel&#10;  -1001234567890&#10;  客服群 (from t.me/mychannel)"
        ></textarea>
        <div v-if="targetPreview.length" class="target-preview">
          <div v-if="targetDeliverable.length" class="preview-line ok">
            <strong>将推送到 {{ targetDeliverable.length }} 个目标：</strong>
            <span v-for="(t, i) in targetDeliverable" :key="`ok-${i}`" class="chip">{{ t.chatId }}</span>
          </div>
          <div v-for="(t, i) in targetWarnings" :key="`warn-${i}`" class="preview-line warn">
            ⚠️ 「{{ t.raw }}」{{ t.warning }}
          </div>
        </div>
        <div class="muted">t.me 链接 / @频道 / 数字 chat id，可加备注。Bot 需已在目标群/频道内；给用户推送需数字 id 且对方先 /start。</div>
      </div>

      <label class="field-label" :for="`${fieldId}-conditions`">命中条件</label>
      <div class="field-body">
        <textarea
          :id="`${fieldId}-conditions`"
          v-model="conditions"
          class="tg-input area"
          placeholder="每行一个：关键词，或 from:8014516591 / from:昵称 监控指定发言人。留空只响应全局关键词。"
        ></textarea>
      </div>

      <div class="field-label"></div>
      <div class="field-body">
        <button type="button" class="link-toggle" @click="advancedOpen = !advancedOpen">
          {{ advancedOpen ? '▾' : '▸' }} 高级选项（消息模板、限定账号/群组）
        </button>
      </div>

      <template v-if="advancedOpen">
        <label class="field-label" :for="`${fieldId}-template`">消息模板</label>
        <div class="field-body">
          <textarea :id="`${fieldId}-template`" v-model="template" class="tg-input area" placeholder="消息模板"></textarea>
        </div>

        <label class="field-label" :for="`${fieldId}-accounts`">限定账号</label>
        <div class="field-body">
          <select :id="`${fieldId}-accounts`" v-model="filterAccounts" class="tg-input area-select" multiple>
            <option v-for="account in accounts" :key="account.accountId" :value="account.accountId">
              {{ account.screenName ?? account.label ?? account.accountId }}
            </option>
          </select>
        </div>

        <label class="field-label" :for="`${fieldId}-groups`">限定群组</label>
        <div class="field-body">
          <input :id="`${fieldId}-groups`" v-model="filterGroups" class="tg-input" placeholder="群名，逗号或换行分隔" />
        </div>
      </template>
    </div>
    <div class="row actions">
      <button class="tg-btn" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存规则' }}</button>
      <button class="tg-btn ghost" @click="emit('cancel')">取消</button>
    </div>
  </div>
</template>
