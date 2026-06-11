<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { fetchJson } from '../utils/api';
import type { Account } from '../types';

defineProps<{ accounts: Account[] }>();

interface BotEntry {
  id: number;
  label: string;
  botToken: string;
  chatId: string;
  targetChats: string;
  keywords: string;
  messageTemplate: string;
  enabled: number;
  proxyType: string;
  proxyHost: string;
  proxyPort: number;
  proxyUsername: string;
  filterAccounts: string;
  filterGroups: string;
  createdAt: number;
  updatedAt: number;
}

interface TestResult {
  ok: boolean;
  botUsername?: string;
  botName?: string;
  reason?: 'token' | 'network';
  error?: string;
}

const DEFAULT_TEMPLATE =
  '🔔 <b>{{keywords}}</b>\n\n<b>发送者：</b>{{sender}}\n<b>群组：</b>{{group}}\n<b>时间：</b>{{time}}\n\n{{content}}';

const bots = ref<BotEntry[]>([]);
const loading = ref(false);
const saving = ref(false);
const feedback = ref('');

const addLabel = ref('');
const addToken = ref('');

const editingId = ref<number | null>(null);
const editLabel = ref('');
const editToken = ref('');
const editTargetChats = ref('');
const editKeywords = ref('');
const editMessageTemplate = ref(DEFAULT_TEMPLATE);
const editProxyType = ref('');
const editProxyHost = ref('');
const editProxyPort = ref('');
const editProxyUser = ref('');
const editProxyPass = ref('');
const editFilterAccounts = ref<string[]>([]);
const editFilterGroups = ref('');

const testingId = ref<number | null>(null);
const modalOpen = ref(false);
const modalTitle = ref('');
const modalBody = ref('');

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await fetchJson<{ bots: BotEntry[] }>('/api/admin/telegram-bots');
    bots.value = data.bots ?? [];
  } catch {
    feedback.value = '加载 Telegram Bot 失败';
  } finally {
    loading.value = false;
  }
}

function clearAddForm(): void {
  addLabel.value = '';
  addToken.value = '';
}

function splitMultiValue(value: string): string[] {
  return value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}

function joinMultiValue(values: string[]): string {
  return values.map((item) => item.trim()).filter(Boolean).join(',');
}

function showModal(title: string, body: string): void {
  modalTitle.value = title;
  modalBody.value = body;
  modalOpen.value = true;
}

async function add(): Promise<void> {
  if (!addLabel.value.trim()) { feedback.value = '请输入名称'; return; }
  if (!addToken.value.trim()) { feedback.value = '请输入 Bot Token'; return; }
  saving.value = true;
  feedback.value = '';
  try {
    await fetchJson('/api/admin/telegram-bots', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        label: addLabel.value.trim(),
        botToken: addToken.value.trim(),
      }),
    });
    clearAddForm();
    feedback.value = '添加成功';
    await load();
  } catch (err) {
    feedback.value = err instanceof Error ? err.message : '添加失败';
  } finally {
    saving.value = false;
  }
}

function startEdit(bot: BotEntry): void {
  editingId.value = bot.id;
  editLabel.value = bot.label;
  editToken.value = '';
  editTargetChats.value = bot.targetChats || bot.chatId || '';
  editKeywords.value = bot.keywords || '';
  editMessageTemplate.value = bot.messageTemplate || DEFAULT_TEMPLATE;
  editProxyType.value = bot.proxyType || '';
  editProxyHost.value = bot.proxyHost || '';
  editProxyPort.value = String(bot.proxyPort || '');
  editProxyUser.value = bot.proxyUsername || '';
  editProxyPass.value = '';
  editFilterAccounts.value = splitMultiValue(bot.filterAccounts);
  editFilterGroups.value = bot.filterGroups || '';
}

function cancelEdit(): void {
  editingId.value = null;
}

async function saveEdit(): Promise<void> {
  if (!editingId.value) return;
  if (!editLabel.value.trim()) { feedback.value = '请输入名称'; return; }
  if (!splitMultiValue(editTargetChats.value).length) { feedback.value = '请至少填写一个推送目标群组或频道'; return; }
  if (editProxyType.value && !editProxyHost.value.trim()) { feedback.value = '请输入代理地址'; return; }
  saving.value = true;
  feedback.value = '';
  try {
    const payload: Record<string, string> = {
      label: editLabel.value.trim(),
      botToken: editToken.value.trim(),
      targetChats: editTargetChats.value.trim(),
      chatId: splitMultiValue(editTargetChats.value)[0] || '',
      keywords: editKeywords.value.trim(),
      messageTemplate: editMessageTemplate.value.trim(),
      proxyType: editProxyType.value,
      proxyHost: editProxyHost.value.trim(),
      proxyPort: editProxyPort.value.trim(),
      proxyUsername: editProxyUser.value.trim(),
      filterAccounts: joinMultiValue(editFilterAccounts.value),
      filterGroups: editFilterGroups.value.trim(),
    };
    if (editProxyPass.value) payload.proxyPassword = editProxyPass.value;
    await fetchJson(`/api/admin/telegram-bots/${encodeURIComponent(editingId.value)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    editingId.value = null;
    feedback.value = '保存成功';
    await load();
  } catch (err) {
    feedback.value = err instanceof Error ? err.message : '保存失败';
  } finally {
    saving.value = false;
  }
}

async function testBot(bot: BotEntry): Promise<void> {
  testingId.value = bot.id;
  try {
    const result = await fetchJson<TestResult>(`/api/admin/telegram-bots/${encodeURIComponent(bot.id)}/test`, {
      method: 'POST',
    });
    if (result.ok) {
      showModal('测试成功', `Token 有效。\nBot: ${result.botName || '未命名'}${result.botUsername ? ` (@${result.botUsername})` : ''}`);
      return;
    }
    if (result.reason === 'token') {
      showModal('测试失败', `Token 错误，Telegram 已拒绝该凭据。\n${result.error || ''}`.trim());
      return;
    }
    showModal('测试失败', `网络连接 Telegram 失败。\n${result.error || '请检查服务器网络或代理配置。'}`.trim());
  } catch (err) {
    showModal('测试失败', err instanceof Error ? err.message : '请求失败');
  } finally {
    testingId.value = null;
  }
}

async function remove(id: number): Promise<void> {
  if (!confirm('确定删除这个 Bot？')) return;
  feedback.value = '';
  try {
    await fetchJson(`/api/admin/telegram-bots/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (editingId.value === id) editingId.value = null;
    await load();
  } catch (err) {
    feedback.value = err instanceof Error ? err.message : '删除失败';
  }
}

function summarizeList(value: string, emptyText: string): string {
  const items = splitMultiValue(value);
  if (!items.length) return emptyText;
  if (items.length === 1) return items[0];
  return `${items[0]} 等 ${items.length} 项`;
}

function formatTime(epoch: number): string {
  const d = new Date(epoch * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

onMounted(load);
</script>

<template>
  <div class="tg-config">
    <div class="tg-intro">
      <p>这里配置 Telegram Bot 后，collector 抓到命中该 Bot 关键词的群聊消息时，会推送到你指定的 Telegram 群组或频道。</p>
      <p>添加时只需要名称和 Bot Token。推送关键词、目标群组/频道、消息格式在列表里的“编辑”里配置。</p>
    </div>

    <div class="tg-section-title">添加 Bot</div>
    <form class="tg-form" @submit.prevent="add">
      <label class="tg-label">
        名称
        <input v-model="addLabel" type="text" class="tg-input" placeholder="如：风控通知 Bot" />
      </label>
      <label class="tg-label">
        Bot Token
        <input v-model="addToken" type="text" class="tg-input" placeholder="粘贴 Bot Token…" autocomplete="off" />
      </label>
      <div class="tg-actions">
        <button type="submit" class="tg-btn" :disabled="saving">{{ saving ? '添加中…' : '添加' }}</button>
        <span v-if="feedback" class="tg-feedback" :class="{ error: !feedback.includes('成功') }">{{ feedback }}</span>
      </div>
    </form>

    <div class="tg-section-title">已配置的 Bot · {{ bots.length }}</div>

    <div v-if="loading" class="tg-empty">加载中…</div>
    <div v-else-if="!bots.length" class="tg-empty">还没有配置 Bot</div>
    <div v-else class="tg-list">
      <div v-for="bot in bots" :key="bot.id" class="bot-card">
        <div class="bot-top">
          <div class="bot-main">
            <div class="bot-label">{{ bot.label }}</div>
            <div class="bot-meta">
              <span>目标：{{ summarizeList(bot.targetChats || bot.chatId, '未配置' ) }}</span>
              <span>关键词：{{ summarizeList(bot.keywords, '使用全局关键词') }}</span>
              <span>创建于 {{ formatTime(bot.createdAt) }}</span>
            </div>
          </div>
          <div class="bot-actions">
            <button class="bot-btn" @click="startEdit(bot)">编辑</button>
            <button class="bot-btn" :disabled="testingId === bot.id" @click="testBot(bot)">
              {{ testingId === bot.id ? '测试中…' : '测试' }}
            </button>
          </div>
        </div>

        <div v-if="editingId === bot.id" class="bot-edit">
          <label class="tg-label">
            名称
            <input v-model="editLabel" type="text" class="tg-input" placeholder="名称" />
          </label>

          <label class="tg-label">
            Bot Token
            <input v-model="editToken" type="text" class="tg-input" placeholder="留空表示不修改 Token" autocomplete="off" />
          </label>

          <label class="tg-label">
            推送关键词
            <textarea v-model="editKeywords" class="tg-input tg-textarea" placeholder="每行一个关键词，或用逗号分隔。留空表示该 Bot 接收所有已命中的消息。"></textarea>
          </label>

          <label class="tg-label">
            推送目标群组 / 频道
            <textarea v-model="editTargetChats" class="tg-input tg-textarea" placeholder="每行一个 Chat ID 或频道用户名，例如 -1001234567890 或 @my_channel"></textarea>
          </label>

          <label class="tg-label">
            推送格式
            <textarea v-model="editMessageTemplate" class="tg-input tg-template" placeholder="支持 {{keywords}} {{sender}} {{group}} {{time}} {{content}}"></textarea>
          </label>
          <div class="tg-hint" v-pre>变量： <code>{{keywords}}</code> <code>{{sender}}</code> <code>{{group}}</code> <code>{{time}}</code> <code>{{content}}</code></div>

          <details class="tg-proxy-details" :open="!!editProxyType">
            <summary class="tg-proxy-summary">代理设置（可选）</summary>
            <div class="tg-proxy-body">
              <div class="tg-row">
                <select v-model="editProxyType" class="tg-select">
                  <option value="">无代理</option>
                  <option value="http">HTTP</option>
                  <option value="socks5">SOCKS5</option>
                </select>
                <template v-if="editProxyType">
                  <input v-model="editProxyHost" type="text" class="tg-input tg-flex-2" placeholder="地址" />
                  <input v-model="editProxyPort" type="text" class="tg-input tg-port" placeholder="端口" />
                </template>
              </div>
              <div v-if="editProxyType" class="tg-row">
                <input v-model="editProxyUser" type="text" class="tg-input tg-flex-1" placeholder="用户名（可选）" autocomplete="off" />
                <input v-model="editProxyPass" type="password" class="tg-input tg-flex-1" placeholder="密码（可选，留空则保留原值）" autocomplete="off" />
              </div>
            </div>
          </details>

          <details class="tg-proxy-details" :open="editFilterAccounts.length > 0 || !!editFilterGroups">
            <summary class="tg-proxy-summary">限制微博来源（可选）</summary>
            <div class="tg-proxy-body">
              <label class="tg-label">
                限定账号
                <select v-model="editFilterAccounts" class="tg-input" multiple>
                  <option v-for="a in accounts" :key="a.accountId" :value="a.accountId">
                    {{ a.screenName ?? a.label ?? a.accountId }}
                  </option>
                </select>
              </label>
              <label class="tg-label">
                限定群组
                <input v-model="editFilterGroups" type="text" class="tg-input" placeholder="用逗号分隔群名，留空表示全部" />
              </label>
            </div>
          </details>

          <div class="tg-actions">
            <button class="tg-btn" :disabled="saving" @click="saveEdit">{{ saving ? '保存中…' : '保存' }}</button>
            <button class="bot-btn" @click="cancelEdit">取消</button>
            <button class="bot-btn del" @click="remove(bot.id)">删除</button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="modalOpen" class="modal-backdrop" @click.self="modalOpen = false">
      <div class="modal-box">
        <button class="modal-close" aria-label="关闭" @click="modalOpen = false">×</button>
        <div class="modal-title">{{ modalTitle }}</div>
        <pre class="modal-body">{{ modalBody }}</pre>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tg-config { display: grid; gap: 14px; }
.tg-intro { font-size: 13px; color: var(--color-muted); line-height: 1.7; }
.tg-intro p { margin: 0; }
.tg-section-title { font-weight: 700; font-size: 14px; }
.tg-form { display: grid; gap: 10px; padding: 12px; border: 1px solid var(--color-line); border-radius: 10px; background: white; }
.tg-row { display: flex; gap: 8px; }
.tg-label { display: grid; gap: 4px; font-size: 12px; font-weight: 600; color: var(--color-muted); }
.tg-input { border: 1px solid var(--color-line); border-radius: 7px; padding: 7px 10px; font-size: 13px; background: white; color: var(--color-ink); font-family: monospace; outline: none; transition: border-color 140ms ease; }
.tg-input:focus { border-color: var(--color-accent); box-shadow: 0 0 0 3px rgb(15 107 92 / 10%); }
.tg-textarea { min-height: 84px; resize: vertical; }
.tg-template { min-height: 132px; resize: vertical; }
.tg-select { border: 1px solid var(--color-line); border-radius: 7px; padding: 7px 10px; font-size: 13px; background: white; color: var(--color-ink); outline: none; }
.tg-flex-1 { flex: 1; min-width: 0; }
.tg-flex-2 { flex: 2; min-width: 0; }
.tg-port { width: 80px; flex: none; }
.tg-proxy-details { font-size: 13px; }
.tg-proxy-summary { color: var(--color-muted); cursor: pointer; }
.tg-proxy-body { display: grid; gap: 8px; margin-top: 8px; }
.tg-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.tg-btn { border: none; border-radius: 7px; background: var(--color-accent); color: white; padding: 7px 16px; font-weight: 600; font-size: 13px; cursor: pointer; transition: background 140ms; white-space: nowrap; }
.tg-btn:hover:not(:disabled) { background: var(--color-accent-h); }
.tg-btn:disabled { opacity: 0.5; cursor: default; }
.tg-feedback { font-size: 12px; color: var(--color-accent); }
.tg-feedback.error { color: var(--color-danger); }
.tg-empty { text-align: center; color: var(--color-muted); font-size: 13px; padding: 20px 0; }
.tg-list { display: grid; gap: 10px; }
.tg-hint { font-size: 12px; color: var(--color-muted); }
.tg-hint code { background: var(--color-wash); border-radius: 4px; padding: 1px 5px; }
.bot-card { border: 1px solid var(--color-line); border-radius: 10px; background: white; display: grid; gap: 12px; padding: 14px 16px; }
.bot-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.bot-main { display: grid; gap: 6px; min-width: 0; }
.bot-label { font-weight: 700; font-size: 14px; }
.bot-meta { font-size: 12px; color: var(--color-muted); display: flex; gap: 12px; flex-wrap: wrap; }
.bot-actions { display: flex; gap: 8px; }
.bot-btn { border: 1px solid var(--color-line); border-radius: 6px; padding: 6px 12px; font-size: 12px; font-weight: 500; background: white; color: var(--color-ink); cursor: pointer; transition: background 120ms; white-space: nowrap; }
.bot-btn:hover:not(:disabled) { background: var(--color-wash); }
.bot-btn:disabled { opacity: 0.5; cursor: default; }
.bot-btn.del { color: var(--color-danger); border-color: var(--color-danger); }
.bot-btn.del:hover { background: #fef2f2; }
.bot-edit { display: grid; gap: 10px; padding-top: 12px; border-top: 1px solid var(--color-line); }
select[multiple].tg-input { min-height: 96px; padding: 4px 6px; }
select[multiple].tg-input option { padding: 3px 6px; border-radius: 3px; }
.modal-backdrop { position: fixed; inset: 0; background: rgb(15 23 42 / 45%); display: grid; place-items: center; padding: 20px; z-index: 40; }
.modal-box { position: relative; width: min(520px, 100%); background: white; border-radius: 16px; padding: 20px 20px 16px; box-shadow: 0 20px 60px rgb(15 23 42 / 25%); display: grid; gap: 10px; }
.modal-close { position: absolute; top: 10px; right: 10px; width: 32px; height: 32px; border: none; border-radius: 999px; background: transparent; color: var(--color-muted); font-size: 20px; cursor: pointer; }
.modal-title { font-size: 16px; font-weight: 700; color: var(--color-ink); }
.modal-body { margin: 0; font-family: inherit; white-space: pre-wrap; font-size: 13px; line-height: 1.6; color: var(--color-muted); }
@media (max-width: 720px) {
  .bot-top { flex-direction: column; }
  .bot-actions { width: 100%; }
  .bot-btn { flex: 1; }
  .tg-row { flex-direction: column; }
}
</style>
