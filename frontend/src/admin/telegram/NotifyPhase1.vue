<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchJson } from '../../utils/api';
import type { BotEntry } from './model';

const props = defineProps<{ bots: BotEntry[] }>();
const emit = defineEmits<{ feedback: [message: string] }>();
const { t } = useI18n({ useScope: 'global' });

interface TargetRow {
  id: number; platform: string; channelConfigId: number; chatId: string; chatType: string;
  displayName: string; username: string; source: string; enabled: number;
}
interface GrantRow {
  id: number; platform: string; channelConfigId: number; chatId: string; userId: string;
  userName: string; level: string; source: string; enabled: number;
}
interface RuleRow {
  id: number; platform: string; channelConfigId: number; targetId: number; targetChat: string;
  name: string; keywords: string[]; matchType: string; enabled: number; hitCount: number;
}

const selectedBotId = ref<number>(0);
const targets = ref<TargetRow[]>([]);
const grants = ref<GrantRow[]>([]);
const rules = ref<RuleRow[]>([]);
const targetInput = ref('');
const authLevel = ref('admin');
const authCode = ref('');
const grantChatId = ref('');
const grantLevel = ref('viewer');
const ruleTargetId = ref<number>(0);
const editingRuleId = ref<number | null>(null);
const ruleName = ref('');
const ruleKeywords = ref('');
const ruleMatchType = ref('contains');
const loading = ref(false);

const selectedBot = computed(() => props.bots.find((bot) => bot.id === selectedBotId.value) ?? props.bots[0]);

function jsonHeaders(): HeadersInit {
  return { 'content-type': 'application/json' };
}

async function loadAll(): Promise<void> {
  const bot = selectedBot.value;
  if (!bot) return;
  selectedBotId.value = bot.id;
  loading.value = true;
  try {
    const [targetData, grantData, ruleData] = await Promise.all([
      fetchJson<{ targets: TargetRow[] }>('/api/admin/targets?platform=telegram&channelId=' + bot.id),
      fetchJson<{ grants: GrantRow[] }>('/api/admin/whitelist?platform=telegram&channelId=' + bot.id),
      fetchJson<{ rules: RuleRow[] }>('/api/admin/rules?platform=telegram&channelId=' + bot.id),
    ]);
    targets.value = targetData.targets ?? [];
    grants.value = grantData.grants ?? [];
    rules.value = ruleData.rules ?? [];
    if (!ruleTargetId.value && targets.value[0]) ruleTargetId.value = targets.value[0].id;
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : String(error));
  } finally {
    loading.value = false;
  }
}

async function addTargetsFromInput(): Promise<void> {
  const bot = selectedBot.value;
  if (!bot || !targetInput.value.trim()) return;
  const parsed = await fetchJson<{ targets: string[] }>('/api/admin/targets/parse', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ lines: targetInput.value.split(/[\n,]/) }),
  });
  for (const chatId of parsed.targets ?? []) {
    await fetchJson('/api/admin/targets', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ platform: 'telegram', channelConfigId: bot.id, chatId, source: 'manual' }),
    });
  }
  targetInput.value = '';
  await loadAll();
}

async function toggleTarget(target: TargetRow): Promise<void> {
  await fetchJson('/api/admin/targets/' + target.id, {
    method: 'PATCH',
    headers: jsonHeaders(),
    body: JSON.stringify({ enabled: target.enabled !== 1 }),
  });
  await loadAll();
}

async function deleteTarget(target: TargetRow): Promise<void> {
  await fetchJson('/api/admin/targets/' + target.id, { method: 'DELETE' });
  if (ruleTargetId.value === target.id) ruleTargetId.value = 0;
  await loadAll();
}

async function createAuthCode(): Promise<void> {
  const result = await fetchJson<{ code: string }>('/api/admin/auth-codes', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ level: authLevel.value, maxUses: 1 }),
  });
  authCode.value = result.code;
}

async function addGrant(): Promise<void> {
  const bot = selectedBot.value;
  if (!bot || !grantChatId.value.trim()) return;
  await fetchJson('/api/admin/whitelist', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ platform: 'telegram', channelConfigId: bot.id, chatId: grantChatId.value.trim(), level: grantLevel.value }),
  });
  grantChatId.value = '';
  await loadAll();
}

async function updateGrantLevel(grant: GrantRow, level: string): Promise<void> {
  await fetchJson('/api/admin/whitelist/' + grant.id, {
    method: 'PATCH',
    headers: jsonHeaders(),
    body: JSON.stringify({ level }),
  });
  await loadAll();
}

async function toggleGrant(grant: GrantRow): Promise<void> {
  await fetchJson('/api/admin/whitelist/' + grant.id, {
    method: 'PATCH',
    headers: jsonHeaders(),
    body: JSON.stringify({ enabled: grant.enabled !== 1 }),
  });
  await loadAll();
}

async function deleteGrant(grant: GrantRow): Promise<void> {
  await fetchJson('/api/admin/whitelist/' + grant.id, { method: 'DELETE' });
  await loadAll();
}

async function createRule(): Promise<void> {
  const bot = selectedBot.value;
  if (!bot || !ruleTargetId.value) return;
  const payload = {
    platform: 'telegram',
    channelConfigId: bot.id,
    targetId: ruleTargetId.value,
    name: ruleName.value,
    keywords: ruleKeywords.value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean),
    matchType: ruleMatchType.value,
    enabled: true,
  };
  await fetchJson(editingRuleId.value ? '/api/admin/rules/' + editingRuleId.value : '/api/admin/rules', {
    method: editingRuleId.value ? 'PATCH' : 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify(payload),
  });
  cancelEditRule();
  await loadAll();
}

function editRule(rule: RuleRow): void {
  editingRuleId.value = rule.id;
  ruleTargetId.value = rule.targetId;
  ruleName.value = rule.name;
  ruleKeywords.value = rule.keywords.join('\n');
  ruleMatchType.value = rule.matchType;
}

function cancelEditRule(): void {
  editingRuleId.value = null;
  ruleName.value = '';
  ruleKeywords.value = '';
}

async function toggleRule(rule: RuleRow): Promise<void> {
  await fetchJson('/api/admin/rules/' + rule.id, {
    method: 'PATCH',
    headers: jsonHeaders(),
    body: JSON.stringify({ enabled: rule.enabled !== 1 }),
  });
  await loadAll();
}

async function deleteRule(rule: RuleRow): Promise<void> {
  if (!confirm(t('admin.ui.telegram.phase1.deleteRuleConfirm', { id: rule.id }))) return;
  await fetchJson('/api/admin/rules/' + rule.id, { method: 'DELETE' });
  await loadAll();
}

onMounted(loadAll);
</script>

<template>
  <section class="panel">
    <div class="panel-title">{{ $t('admin.ui.telegram.phase1.title') }}</div>
    <div class="row">
      <select v-model.number="selectedBotId" class="tg-input" @change="loadAll">
        <option v-for="bot in bots" :key="bot.id" :value="bot.id">{{ bot.label }}</option>
      </select>
      <button class="tg-btn ghost" :disabled="loading" @click="loadAll">{{ $t('admin.ui.telegram.phase1.refresh') }}</button>
    </div>

    <div class="editor-grid">
      <label class="field-label">{{ $t('admin.ui.telegram.phase1.targets') }}</label>
      <div class="field-body">
        <input v-model="targetInput" class="tg-input wide" :placeholder="$t('admin.ui.telegram.phase1.targetPlaceholder')" @keyup.enter="addTargetsFromInput" />
        <div class="chip-list">
          <span v-for="target in targets" :key="target.id" class="allow-chip">
            {{ target.chatId }} · {{ target.source }} · {{ target.enabled ? $t('admin.ui.telegram.phase1.enabled') : $t('admin.ui.telegram.phase1.disabled') }}
            <button class="mini-link" @click="toggleTarget(target)">{{ target.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable') }}</button>
            <button class="mini-link" @click="deleteTarget(target)">{{ $t('admin.ui.telegram.phase1.delete') }}</button>
          </span>
        </div>
      </div>

      <label class="field-label">{{ $t('admin.ui.telegram.phase1.whitelist') }}</label>
      <div class="field-body">
        <div class="row">
          <input v-model="grantChatId" class="tg-input" placeholder="chat_id" />
          <select v-model="grantLevel" class="tg-input"><option>viewer</option><option>admin</option><option>owner</option></select>
          <button class="tg-btn ghost" @click="addGrant">{{ $t('admin.ui.telegram.phase1.add') }}</button>
        </div>
        <div class="row">
          <select v-model="authLevel" class="tg-input"><option>viewer</option><option>admin</option><option>owner</option></select>
          <button class="tg-btn ghost" @click="createAuthCode">{{ $t('admin.ui.telegram.phase1.generateCode') }}</button>
          <code v-if="authCode">{{ authCode }}</code>
        </div>
        <div class="chip-list">
          <span v-for="grant in grants" :key="grant.id" class="allow-chip">
            {{ grant.chatId }} / {{ grant.userId || 'chat' }} ·
            <select :value="grant.level" class="mini-select" @change="updateGrantLevel(grant, ($event.target as HTMLSelectElement).value)">
              <option>viewer</option><option>admin</option><option>owner</option>
            </select>
            · {{ grant.enabled ? $t('admin.ui.telegram.phase1.enabled') : $t('admin.ui.telegram.phase1.disabled') }}
            <button class="mini-link" @click="toggleGrant(grant)">{{ grant.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable') }}</button>
            <button class="mini-link" @click="deleteGrant(grant)">{{ $t('admin.ui.telegram.phase1.delete') }}</button>
          </span>
        </div>
      </div>

      <label class="field-label">{{ $t('admin.ui.telegram.phase1.rules') }}</label>
      <div class="field-body">
        <div class="row">
          <select v-model.number="ruleTargetId" class="tg-input">
            <option v-for="target in targets" :key="target.id" :value="target.id">{{ target.chatId }}</option>
          </select>
          <input v-model="ruleName" class="tg-input" :placeholder="$t('admin.ui.telegram.phase1.ruleName')" />
          <select v-model="ruleMatchType" class="tg-input"><option>contains</option><option>exact</option><option>regex</option></select>
        </div>
        <textarea v-model="ruleKeywords" class="tg-input wide" rows="3" :placeholder="$t('admin.ui.telegram.phase1.keywordsPlaceholder')"></textarea>
        <button class="tg-btn ghost" @click="createRule">{{ editingRuleId ? $t('admin.ui.telegram.phase1.updateRule') : $t('admin.ui.telegram.phase1.createRule') }}</button>
        <button v-if="editingRuleId" class="tg-btn ghost" @click="cancelEditRule">{{ $t('admin.ui.telegram.phase1.cancelEdit') }}</button>
        <div class="route-list">
          <div v-for="rule in rules" :key="rule.id" class="route-row">
            <span>#{{ rule.id }} {{ rule.enabled ? '✅' : '🔇' }} {{ rule.name || rule.keywords.join('、') }} → {{ rule.targetChat }} · {{ $t('admin.ui.telegram.phase1.hits') }} {{ rule.hitCount }}</span>
            <button class="tg-btn ghost" @click="editRule(rule)">{{ $t('admin.ui.telegram.phase1.edit') }}</button>
            <button class="tg-btn ghost" @click="toggleRule(rule)">{{ rule.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable') }}</button>
            <button class="tg-btn ghost" @click="deleteRule(rule)">{{ $t('admin.ui.telegram.phase1.delete') }}</button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
