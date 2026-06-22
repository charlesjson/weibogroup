<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { fetchJson } from '../utils/api';
import type { Account } from '../types';

defineProps<{ accounts: Account[] }>();

interface BotEntry {
  id: number;
  label: string;
  botToken: string;
  enabled: number;
  createdAt: number;
  updatedAt: number;
}

interface RouteEntry {
  id: number;
  botId: number;
  label: string;
  targetChats: string;
  keywords: string;
  messageTemplate: string;
  enabled: number;
  filterAccounts: string;
  filterGroups: string;
  filterSenderUids: string;
  filterSenderNames: string;
  commandManaged: number;
  createdAt: number;
  updatedAt: number;
}

interface JobEntry {
  id: number;
  routeId: number | null;
  routeLabel: string | null;
  botId: number;
  botLabel: string | null;
  targetChat: string;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
  alertJson: string;
}

const DEFAULT_TEMPLATE =
  '🔔 <b>{{keywords}}</b>\n\n<b>发送者：</b>{{sender}}\n<b>群组：</b>{{group}}\n<b>时间：</b>{{time}}\n\n{{content}}';

const bots = ref<BotEntry[]>([]);
const routes = ref<RouteEntry[]>([]);
const jobs = ref<JobEntry[]>([]);
const loading = ref(false);
const jobsLoading = ref(false);
const jobsVisible = ref(false);
const jobsLoaded = ref(false);
const saving = ref(false);
const feedback = ref('');

const routeFormBotId = ref<number | null>(null);
const routeEditingId = ref<number | null>(null);
const routeLabel = ref('');
const routeTargetChats = ref('');
const routeConditions = ref('');
const routeTemplate = ref(DEFAULT_TEMPLATE);
const routeEnabled = ref(true);
const routeFilterAccounts = ref<string[]>([]);
const routeFilterGroups = ref('');

const routesByBot = computed(() => {
  const grouped = new Map<number, RouteEntry[]>();
  for (const route of routes.value) {
    const bucket = grouped.get(route.botId) ?? [];
    bucket.push(route);
    grouped.set(route.botId, bucket);
  }
  return grouped;
});

const botCount = computed(() => bots.value.length);
const routeCount = computed(() => routes.value.length);

function splitMultiValue(value: string): string[] {
  return value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}

function joinMultiValue(values: string[]): string {
  return values.map((value) => value.trim()).filter(Boolean).join(',');
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const value of values) {
    const key = value.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

function parseRouteConditionsInput(value: string): {
  keywords: string[];
  senderUids: string[];
  senderNames: string[];
} {
  const keywords: string[] = [];
  const senderUids: string[] = [];
  const senderNames: string[] = [];

  for (const item of splitMultiValue(value)) {
    const match = item.match(/^from\s*[:：]\s*(.+)$/i);
    if (!match) {
      keywords.push(item);
      continue;
    }
    const sender = match[1].trim();
    if (!sender) continue;
    if (/^\d+$/.test(sender)) senderUids.push(sender);
    else senderNames.push(sender);
  }

  return {
    keywords: dedupe(keywords),
    senderUids: dedupe(senderUids),
    senderNames: dedupe(senderNames),
  };
}

function composeRouteConditions(route: RouteEntry): string {
  const items = [
    ...splitMultiValue(route.keywords),
    ...splitMultiValue(route.filterSenderUids).map((value) => `from:${value}`),
    ...splitMultiValue(route.filterSenderNames).map((value) => `from:${value}`),
  ];
  return items.join('\n');
}

function formatTime(epoch: number): string {
  const d = new Date(epoch * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function summarize(value: string, emptyText: string): string {
  const items = splitMultiValue(value);
  if (!items.length) return emptyText;
  if (items.length === 1) return items[0];
  return `${items[0]} 等 ${items.length} 项`;
}

function summarizeConditions(route: RouteEntry): string {
  const items = splitMultiValue(composeRouteConditions(route));
  if (!items.length) return '仅全局关键词';
  if (items.length === 1) return items[0];
  return `${items[0]} 等 ${items.length} 项`;
}

function jobSummary(job: JobEntry): string {
  try {
    const payload = JSON.parse(job.alertJson) as { senderName?: string; groupName?: string; content?: string };
    const sender = payload.senderName || '未知发送人';
    const group = payload.groupName || '未知群组';
    const content = String(payload.content || '').replace(/\s+/g, ' ').trim();
    return `${sender} · ${group} · ${content.slice(0, 48) || '空消息'}`;
  } catch {
    return '无法解析告警载荷';
  }
}

async function loadConfig(): Promise<void> {
  loading.value = true;
  try {
    const [botData, routeData] = await Promise.all([
      fetchJson<{ bots: BotEntry[] }>('/api/admin/telegram-bots'),
      fetchJson<{ routes: RouteEntry[] }>('/api/admin/telegram-routes'),
    ]);
    bots.value = botData.bots ?? [];
    routes.value = routeData.routes ?? [];
    feedback.value = '';
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '加载 Telegram 配置失败';
  } finally {
    loading.value = false;
  }
}

async function loadJobs(force = false): Promise<void> {
  if (jobsLoading.value) return;
  if (jobsLoaded.value && !force) return;
  jobsLoading.value = true;
  try {
    const jobData = await fetchJson<{ jobs: JobEntry[] }>('/api/admin/telegram-jobs?limit=30');
    jobs.value = jobData.jobs ?? [];
    jobsLoaded.value = true;
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '加载最近投递结果失败';
  } finally {
    jobsLoading.value = false;
  }
}

async function toggleJobs(): Promise<void> {
  jobsVisible.value = !jobsVisible.value;
  if (jobsVisible.value) await loadJobs();
}

function openCreateRoute(botId: number): void {
  routeFormBotId.value = botId;
  routeEditingId.value = null;
  routeLabel.value = '';
  routeTargetChats.value = '';
  routeConditions.value = '';
  routeTemplate.value = DEFAULT_TEMPLATE;
  routeEnabled.value = true;
  routeFilterAccounts.value = [];
  routeFilterGroups.value = '';
}

function openEditRoute(route: RouteEntry): void {
  routeFormBotId.value = route.botId;
  routeEditingId.value = route.id;
  routeLabel.value = route.label;
  routeTargetChats.value = route.targetChats;
  routeConditions.value = composeRouteConditions(route);
  routeTemplate.value = route.messageTemplate || DEFAULT_TEMPLATE;
  routeEnabled.value = route.enabled === 1;
  routeFilterAccounts.value = splitMultiValue(route.filterAccounts);
  routeFilterGroups.value = route.filterGroups || '';
}

function cancelRouteForm(): void {
  routeFormBotId.value = null;
  routeEditingId.value = null;
}

async function saveRoute(): Promise<void> {
  if (!routeFormBotId.value) return;
  if (!routeLabel.value.trim()) {
    feedback.value = '请输入规则名称';
    return;
  }
  if (!splitMultiValue(routeTargetChats.value).length) {
    feedback.value = '请至少配置一个推送目标群组或频道';
    return;
  }
  saving.value = true;
  try {
    const parsedConditions = parseRouteConditionsInput(routeConditions.value);
    const payload = {
      botId: routeFormBotId.value,
      label: routeLabel.value.trim(),
      targetChats: routeTargetChats.value.trim(),
      keywords: joinMultiValue(parsedConditions.keywords),
      messageTemplate: routeTemplate.value.trim(),
      enabled: routeEnabled.value,
      filterAccounts: joinMultiValue(routeFilterAccounts.value),
      filterGroups: routeFilterGroups.value.trim(),
      filterSenderUids: joinMultiValue(parsedConditions.senderUids),
      filterSenderNames: joinMultiValue(parsedConditions.senderNames),
    };
    if (routeEditingId.value) {
      await fetchJson(`/api/admin/telegram-routes/${routeEditingId.value}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } else {
      await fetchJson('/api/admin/telegram-routes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    }
    cancelRouteForm();
    feedback.value = '规则已保存';
    await loadConfig();
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '保存规则失败';
  } finally {
    saving.value = false;
  }
}

async function removeRoute(routeId: number): Promise<void> {
  if (!confirm('确定删除这条推送规则？')) return;
  try {
    await fetchJson(`/api/admin/telegram-routes/${routeId}`, { method: 'DELETE' });
    if (routeEditingId.value === routeId) cancelRouteForm();
    await loadConfig();
  } catch (error) {
    feedback.value = error instanceof Error ? error.message : '删除规则失败';
  }
}

onMounted(loadConfig);
</script>

<template>
  <div class="tg-config">
    <div class="tg-hero">
      <div class="hero-copy">
        <div class="tg-kicker">Telegram 路由配置</div>
        <h2>viewer 只配置命中规则、Bot 归属和推送目标</h2>
        <p>Bot Token、代理和启停请在独立的 Telegram Bot 管理页维护。这里负责配置哪些关键词或指定发言人命中哪个 Bot，并推送到哪个频道或群组。</p>
      </div>
      <div class="hero-side">
        <div class="tg-stats">
          <div><strong>{{ botCount }}</strong><span>Bot</span></div>
          <div><strong>{{ routeCount }}</strong><span>规则</span></div>
        </div>
        <a class="manage-link" href="/">打开 Bot 管理</a>
      </div>
    </div>

    <div v-if="feedback" class="feedback">{{ feedback }}</div>

    <section class="panel delivery-panel">
      <div class="section-head">
        <div>
          <div class="panel-title">最近投递结果</div>
          <div class="muted">默认折叠。需要时再展开查看最近 Telegram 投递状态。</div>
        </div>
        <div class="row actions">
          <button class="tg-btn ghost" :disabled="jobsLoading" @click="toggleJobs">
            {{ jobsVisible ? '收起' : '查看最近投递结果' }}
          </button>
          <button v-if="jobsVisible" class="tg-btn ghost" :disabled="jobsLoading" @click="loadJobs(true)">
            {{ jobsLoading ? '刷新中…' : '刷新' }}
          </button>
        </div>
      </div>

      <div v-if="jobsVisible" class="job-area">
        <div v-if="jobsLoading" class="muted">加载中…</div>
        <div v-else-if="!jobs.length" class="muted">最近还没有 Telegram 投递记录。</div>
        <div v-else class="job-list">
          <div v-for="job in jobs" :key="job.id" class="job-row">
            <div>
              <strong>#{{ job.id }}</strong>
              <span class="tag">{{ job.status }}</span>
              <span class="muted">{{ job.botLabel || `Bot ${job.botId}` }} · {{ job.routeLabel || '未命名规则' }} · {{ job.targetChat }}</span>
            </div>
            <div class="muted">{{ jobSummary(job) }}</div>
            <div class="muted">
              创建 {{ formatTime(job.createdAt) }}
              <span v-if="job.sentAt"> · 发送 {{ formatTime(job.sentAt) }}</span>
              <span v-if="job.attempts > 0"> · 重试 {{ job.attempts }} 次</span>
              <span v-if="job.lastError"> · 错误：{{ job.lastError }}</span>
            </div>
          </div>
        </div>
      </div>
    </section>

    <div v-if="loading" class="empty">加载中…</div>
    <div v-else-if="!bots.length" class="empty">
      还没有配置 Telegram Bot。先去
      <a href="/">Bot 管理页</a>
      添加 Bot，再回来配置推送规则。
    </div>

    <div v-else class="bot-list">
      <section v-for="bot in bots" :key="bot.id" class="panel bot-card">
        <div class="bot-header">
          <div>
            <div class="panel-title">
              {{ bot.label }}
              <span :class="['tag', bot.enabled ? 'tag-ok' : 'tag-off']">{{ bot.enabled ? '启用' : '停用' }}</span>
            </div>
            <div class="muted">{{ bot.botToken }}</div>
            <div class="muted">规则 {{ routesByBot.get(bot.id)?.length ?? 0 }} · 创建于 {{ formatTime(bot.createdAt) }}</div>
          </div>
          <div class="row actions">
            <button class="tg-btn" @click="openCreateRoute(bot.id)">新增规则</button>
          </div>
        </div>

        <div v-if="!(routesByBot.get(bot.id)?.length)" class="muted empty-inline">这个 Bot 还没有推送规则。</div>
        <div v-else class="route-list">
          <div v-for="route in routesByBot.get(bot.id) ?? []" :key="route.id" class="route-card">
            <div class="route-top">
              <div>
                <strong>{{ route.label }}</strong>
                <span v-if="route.filterSenderUids || route.filterSenderNames" class="tag">指定人监控</span>
                <span v-if="route.enabled !== 1" class="tag tag-off">停用</span>
              </div>
              <div class="row actions">
                <button class="tg-btn ghost" @click="openEditRoute(route)">编辑规则</button>
                <button class="tg-btn danger" @click="removeRoute(route.id)">删除</button>
              </div>
            </div>
            <div class="route-meta">
              <span><strong>目标</strong>{{ summarize(route.targetChats, '未配置') }}</span>
              <span><strong>条件</strong>{{ summarizeConditions(route) }}</span>
              <span><strong>账号</strong>{{ summarize(route.filterAccounts, '全部账号') }}</span>
              <span><strong>群组</strong>{{ summarize(route.filterGroups, '全部群组') }}</span>
            </div>
          </div>
        </div>

        <div v-if="routeFormBotId === bot.id" class="editor">
          <div class="panel-title">{{ routeEditingId ? '编辑规则' : '新增规则' }}</div>
          <div class="editor-grid">
            <label class="field-label" for="route-label">规则名称</label>
            <div class="field-body">
              <div class="row field-inline">
                <input id="route-label" v-model="routeLabel" class="tg-input wide" placeholder="例如：苹果频道 / 指定人监控" />
                <label class="checkbox"><input v-model="routeEnabled" type="checkbox" /> 启用规则</label>
              </div>
            </div>

            <label class="field-label" for="route-targets">推送目标</label>
            <div class="field-body">
              <textarea id="route-targets" v-model="routeTargetChats" class="tg-input area" placeholder="每行一个 chat id 或 @channel"></textarea>
            </div>

            <label class="field-label" for="route-conditions">命中条件</label>
            <div class="field-body">
              <textarea
                id="route-conditions"
                v-model="routeConditions"
                class="tg-input area"
                placeholder="每行一个条件：普通行表示关键词；使用 from:8014516591 或 from:昵称 表示监控指定发言人"
              ></textarea>
              <div class="muted">示例：`苹果`、`iPhone`、`from:8014516591`、`from:陈陈想吃西瓜`。留空表示只响应全局关键词。</div>
            </div>

            <label class="field-label" for="route-template">消息模板</label>
            <div class="field-body">
              <textarea id="route-template" v-model="routeTemplate" class="tg-input area" placeholder="消息模板"></textarea>
            </div>

            <label class="field-label" for="route-accounts">限定账号</label>
            <div class="field-body">
              <select id="route-accounts" v-model="routeFilterAccounts" class="tg-input area-select" multiple>
                <option v-for="account in accounts" :key="account.accountId" :value="account.accountId">
                  {{ account.screenName ?? account.label ?? account.accountId }}
                </option>
              </select>
            </div>

            <label class="field-label" for="route-groups">限定群组</label>
            <div class="field-body">
              <input id="route-groups" v-model="routeFilterGroups" class="tg-input" placeholder="群名，逗号或换行分隔" />
            </div>
          </div>
          <div class="row actions">
            <button class="tg-btn" :disabled="saving" @click="saveRoute">{{ saving ? '保存中…' : '保存规则' }}</button>
            <button class="tg-btn ghost" @click="cancelRouteForm">取消</button>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.tg-config { display: grid; gap: 16px; }

.tg-hero,
.panel {
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: var(--color-panel);
  padding: 16px;
}

.tg-hero {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: flex-start;
}

.hero-copy {
  display: grid;
  gap: 8px;
  max-width: 760px;
}

.hero-copy h2 {
  margin: 0;
  font-size: 24px;
}

.hero-copy p {
  margin: 0;
  color: var(--color-muted);
  line-height: 1.6;
}

.hero-side {
  display: grid;
  gap: 12px;
  justify-items: end;
}

.tg-kicker {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.12em;
  color: var(--color-muted);
}

.tg-stats {
  display: flex;
  gap: 16px;
}

.tg-stats div {
  display: grid;
  justify-items: center;
  min-width: 72px;
}

.tg-stats strong { font-size: 24px; }

.manage-link {
  color: var(--color-accent);
  text-decoration: none;
  font-weight: 600;
}

.section-head,
.bot-header,
.route-top {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
}

.panel-title { font-size: 18px; font-weight: 700; }

.row {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}

.actions { justify-content: flex-end; }

.bot-list,
.route-list,
.editor,
.job-list,
.job-area {
  display: grid;
  gap: 12px;
}

.editor-grid {
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr);
  gap: 12px 16px;
  align-items: start;
}

.bot-card { gap: 12px; }

.route-card,
.job-row {
  border: 1px solid var(--color-line);
  border-radius: 12px;
  padding: 12px;
  background: var(--color-wash);
  display: grid;
  gap: 8px;
}

.route-meta {
  display: grid;
  gap: 4px;
  color: var(--color-muted);
}

.tg-input {
  border: 1px solid var(--color-line);
  border-radius: 10px;
  padding: 10px 12px;
  min-width: 0;
  background: var(--color-panel);
}

.tg-input.wide { flex: 1 1 320px; }

.area {
  min-height: 88px;
  width: 100%;
}

.area-select { min-height: 88px; }

.field-label {
  color: var(--color-ink);
  font-size: 13px;
  font-weight: 700;
  padding-top: 10px;
}

.field-body {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.field-inline {
  justify-content: space-between;
}

.tg-btn {
  border: none;
  border-radius: 10px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  padding: 10px 14px;
  cursor: pointer;
}

.tg-btn.ghost {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.tg-btn.danger { background: var(--color-warn); }

.muted {
  color: var(--color-muted);
  font-size: 13px;
}

.tag {
  display: inline-block;
  margin-left: 8px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 12px;
}

.tag-ok {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.tag-off {
  background: var(--color-wash);
  color: var(--color-danger);
}

.feedback {
  color: var(--color-danger);
  font-size: 14px;
}

.empty {
  padding: 24px;
  text-align: center;
  color: var(--color-muted);
  border: 1px dashed var(--color-line);
  border-radius: 14px;
  background: var(--color-wash);
}

.empty-inline {
  padding: 4px 0;
}

.checkbox {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--color-ink);
}

.stack {
  display: grid;
  gap: 6px;
  color: var(--color-ink);
}

.stack.wide { flex: 1 1 320px; }

@media (max-width: 720px) {
  .tg-hero,
  .hero-side,
  .section-head,
  .bot-header,
  .route-top {
    flex-direction: column;
    align-items: stretch;
  }

  .editor-grid {
    grid-template-columns: 1fr;
    gap: 8px;
  }

  .field-label {
    padding-top: 0;
  }

  .hero-side {
    justify-items: start;
  }

  .actions {
    justify-content: flex-start;
  }
}
</style>
