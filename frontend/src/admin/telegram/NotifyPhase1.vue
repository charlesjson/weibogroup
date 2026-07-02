<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchJson } from '../../utils/api';
import { formatTime } from './model';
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
interface AuthCodeRow {
  id: number; code: string; level: string; note: string; maxUses: number; usedCount: number;
  expiresAt: number; createdBy: string; createdAt: number;
}
interface RuleRow {
  id: number; platform: string; channelConfigId: number; targetId: number; targetChat: string;
  name: string; keywords: string[]; matchType: string; enabled: number; hitCount: number;
}
interface ChannelRow {
  id: number; platform: string; label: string; enabled: number; botToken: string;
  applicationId?: string; apiBase?: string; defaultTarget?: string; remarks?: string;
}

const selectedPlatform = ref<'telegram' | 'discord'>('telegram');
const selectedBotId = ref<number>(0);
const discordChannels = ref<ChannelRow[]>([]);
const targets = ref<TargetRow[]>([]);
const grants = ref<GrantRow[]>([]);
const rules = ref<RuleRow[]>([]);
const authCodes = ref<AuthCodeRow[]>([]);
const discordLabel = ref('');
const discordToken = ref('');
const discordApplicationId = ref('');
const discordApiBase = ref('');
const discordDefaultTarget = ref('');
const discordRemarks = ref('');
const targetInput = ref('');
const authLevel = ref('admin');
const authCode = ref('');
const authMaxUses = ref(1);
const authExpiresHours = ref(24);
const authNote = ref('');
const grantChatId = ref('');
const grantLevel = ref('viewer');
const ruleTargetId = ref<number>(0);
const editingRuleId = ref<number | null>(null);
const ruleName = ref('');
const ruleKeywords = ref('');
const ruleMatchType = ref('contains');
const loading = ref(false);

const telegramChannels = computed<ChannelRow[]>(() => props.bots.map((bot) => ({
  id: bot.id, platform: 'telegram', label: bot.label, enabled: bot.enabled, botToken: bot.botToken,
})));
const channels = computed(() => selectedPlatform.value === 'discord' ? discordChannels.value : telegramChannels.value);
const selectedBot = computed(() => channels.value.find((bot) => bot.id === selectedBotId.value) ?? channels.value[0]);

function jsonHeaders(): HeadersInit {
  return { 'content-type': 'application/json' };
}

function isAuthCodeExpired(code: AuthCodeRow): boolean {
  return code.expiresAt <= Math.floor(Date.now() / 1000);
}

async function loadAll(): Promise<void> {
  if (selectedPlatform.value === 'discord') {
    const channelData = await fetchJson<{ channels: ChannelRow[] }>('/api/admin/channels?platform=discord');
    discordChannels.value = channelData.channels ?? [];
  }
  const bot = selectedBot.value;
  if (!bot) return;
  selectedBotId.value = bot.id;
  loading.value = true;
  try {
    const [targetData, grantData, ruleData, authCodeData] = await Promise.all([
      fetchJson<{ targets: TargetRow[] }>('/api/admin/targets?platform=' + selectedPlatform.value + '&channelId=' + bot.id),
      fetchJson<{ grants: GrantRow[] }>('/api/admin/whitelist?platform=' + selectedPlatform.value + '&channelId=' + bot.id),
      fetchJson<{ rules: RuleRow[] }>('/api/admin/rules?platform=' + selectedPlatform.value + '&channelId=' + bot.id),
      fetchJson<{ codes: AuthCodeRow[] }>('/api/admin/auth-codes'),
    ]);
    targets.value = targetData.targets ?? [];
    grants.value = grantData.grants ?? [];
    rules.value = ruleData.rules ?? [];
    authCodes.value = authCodeData.codes ?? [];
    if (!ruleTargetId.value && targets.value[0]) ruleTargetId.value = targets.value[0].id;
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : String(error));
  } finally {
    loading.value = false;
  }
}

async function createDiscordChannel(): Promise<void> {
  if (!discordLabel.value.trim() || !discordToken.value.trim()) return;
  await fetchJson('/api/admin/channels', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({
      platform: 'discord',
      label: discordLabel.value.trim(),
      botToken: discordToken.value.trim(),
      applicationId: discordApplicationId.value.trim(),
      apiBase: discordApiBase.value.trim(),
      defaultTarget: discordDefaultTarget.value.trim(),
      remarks: discordRemarks.value.trim(),
    }),
  });
  discordLabel.value = '';
  discordToken.value = '';
  discordApplicationId.value = '';
  discordApiBase.value = '';
  discordDefaultTarget.value = '';
  discordRemarks.value = '';
  selectedPlatform.value = 'discord';
  await loadAll();
}

async function addTargetsFromInput(): Promise<void> {
  const bot = selectedBot.value;
  if (!bot || !targetInput.value.trim()) return;
  const parsed = await fetchJson<{ targets: string[] }>('/api/admin/targets/parse', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ platform: selectedPlatform.value, lines: targetInput.value.split(/[\n,]/) }),
  });
  for (const chatId of parsed.targets ?? []) {
    await fetchJson('/api/admin/targets', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ platform: selectedPlatform.value, channelConfigId: bot.id, chatId, source: 'manual' }),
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
  const expiresIn = Math.max(1, Number(authExpiresHours.value || 24));
  const result = await fetchJson<{ code: string }>('/api/admin/auth-codes', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({
      level: authLevel.value,
      maxUses: Math.max(1, Number(authMaxUses.value || 1)),
      expiresAt: Math.floor(Date.now() / 1000) + expiresIn * 3600,
      note: authNote.value,
    }),
  });
  authCode.value = result.code;
  authNote.value = '';
  await loadAll();
}

async function revokeAuthCode(code: AuthCodeRow): Promise<void> {
  await fetchJson('/api/admin/auth-codes/' + code.id, { method: 'DELETE' });
  await loadAll();
}

async function addGrant(): Promise<void> {
  const bot = selectedBot.value;
  if (!bot || !grantChatId.value.trim()) return;
  await fetchJson('/api/admin/whitelist', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ platform: selectedPlatform.value, channelConfigId: bot.id, chatId: grantChatId.value.trim(), level: grantLevel.value }),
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
    platform: selectedPlatform.value,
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
      <select v-model="selectedPlatform" class="tg-input" @change="selectedBotId = 0; loadAll()">
        <option value="telegram">Telegram</option>
        <option value="discord">Discord</option>
      </select>
      <select v-model.number="selectedBotId" class="tg-input" @change="loadAll">
        <option v-for="bot in channels" :key="bot.platform + ':' + bot.id" :value="bot.id">{{ bot.label }}</option>
      </select>
      <button class="tg-btn ghost" :disabled="loading" @click="loadAll">{{ $t('admin.ui.telegram.phase1.refresh') }}</button>
    </div>

    <div v-if="selectedPlatform === 'discord'" class="editor-grid">
      <label class="field-label">Discord</label>
      <div class="field-body">
        <div class="row">
          <input v-model="discordLabel" class="tg-input" :placeholder="$t('admin.ui.telegram.phase1.discordLabel')" />
          <input v-model="discordToken" class="tg-input" :placeholder="$t('admin.ui.telegram.phase1.discordToken')" />
          <input v-model="discordApplicationId" class="tg-input" :placeholder="$t('admin.ui.telegram.phase1.discordApplicationId')" />
        </div>
        <div class="row">
          <input v-model="discordApiBase" class="tg-input" :placeholder="$t('admin.ui.telegram.phase1.discordApiBase')" />
          <input v-model="discordDefaultTarget" class="tg-input" :placeholder="$t('admin.ui.telegram.phase1.discordDefaultTarget')" />
          <input v-model="discordRemarks" class="tg-input" :placeholder="$t('admin.ui.telegram.phase1.discordRemarks')" />
          <button class="tg-btn ghost" @click="createDiscordChannel">{{ $t('admin.ui.telegram.phase1.addDiscord') }}</button>
        </div>
        <div class="chip-list">
          <span v-for="channel in discordChannels" :key="channel.id" class="allow-chip">
            {{ channel.label }} · {{ channel.applicationId || 'app?' }} · {{ channel.enabled ? $t('admin.ui.telegram.phase1.enabled') : $t('admin.ui.telegram.phase1.disabled') }}
          </span>
        </div>
      </div>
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
          <input v-model.number="authMaxUses" class="tg-input short" type="number" min="1" max="50" :aria-label="$t('admin.ui.telegram.phase1.maxUses')" />
          <input v-model.number="authExpiresHours" class="tg-input short" type="number" min="1" max="720" :aria-label="$t('admin.ui.telegram.phase1.expiresHours')" />
          <input v-model="authNote" class="tg-input wide" :placeholder="$t('admin.ui.telegram.phase1.codeNote')" />
          <button class="tg-btn ghost" @click="createAuthCode">{{ $t('admin.ui.telegram.phase1.generateCode') }}</button>
          <code v-if="authCode">{{ authCode }}</code>
        </div>
        <div class="muted">{{ $t('admin.ui.telegram.phase1.codeHelp') }}</div>
        <div class="route-list">
          <div v-for="code in authCodes" :key="code.id" class="route-row auth-code-row">
            <span>
              #{{ code.id }} <code>{{ code.code }}</code> · {{ code.level }} ·
              {{ code.usedCount }}/{{ code.maxUses }} · {{ formatTime(code.expiresAt) }}
              <span v-if="isAuthCodeExpired(code)" class="tag">{{ $t('admin.ui.telegram.phase1.expired') }}</span>
              <span v-if="code.note" class="muted">· {{ code.note }}</span>
            </span>
            <button class="tg-btn ghost" @click="revokeAuthCode(code)">{{ $t('admin.ui.telegram.phase1.revoke') }}</button>
          </div>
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
