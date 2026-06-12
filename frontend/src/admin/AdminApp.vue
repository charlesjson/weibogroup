<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import AccountForm from './AccountForm.vue';
import AccountCard from './AccountCard.vue';
import AccountGroupList from './AccountGroupList.vue';
import UsersView from './UsersView.vue';
import StatsChart from './StatsChart.vue';
import ExportPanel from './ExportPanel.vue';
import KeywordStats from './KeywordStats.vue';
import JobsLog from './JobsLog.vue';
import WordCloud from './WordCloud.vue';
import KeywordAlertForm from './KeywordAlertForm.vue';
import TelegramConfig from './TelegramConfig.vue';
import UserStats from './UserStats.vue';
import { fetchJson } from '../utils/api';
import type { Account, Group, AdminStats } from '../types';

const accounts = ref<Account[]>([]);
const groupsByAccount = ref<Map<string, Group[]>>(new Map());
const stats = ref<AdminStats | null>(null);
const errorMsg = ref('');
const activeTab = ref<'accounts' | 'users' | 'stats' | 'keywords' | 'wordcloud' | 'export' | 'jobs' | 'alerts' | 'telegram' | 'userstats'>('accounts');
const selectedAccountId = ref('');

const selectedAccount = computed(() => accounts.value.find((a) => a.accountId === selectedAccountId.value) ?? null);
const selectedGroups = computed(() => (selectedAccountId.value ? groupsByAccount.value.get(selectedAccountId.value) ?? [] : []));

async function loadGroups(account: Account): Promise<void> {
  const data = await fetchJson<{ groups: Group[] }>(`/api/accounts/${encodeURIComponent(account.accountId)}/groups`);
  groupsByAccount.value.set(account.accountId, data.groups ?? []);
}

async function loadAll(): Promise<void> {
  const [accountData, statsData] = await Promise.all([
    fetchJson<{ accounts: Account[] }>('/api/accounts'),
    fetchJson<AdminStats>('/api/admin/stats'),
  ]);
  accounts.value = accountData.accounts ?? [];
  stats.value = statsData;
  await Promise.all(accounts.value.map(loadGroups));
  if (!selectedAccount.value) selectedAccountId.value = accounts.value[0]?.accountId ?? '';
}

async function onAddAccount(payload: { accountId: string; profileDir: string; label: string }): Promise<void> {
  try {
    await fetchJson('/api/admin/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    errorMsg.value = '';
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  }
}

async function onSetTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tracked }),
  });
  const account = accounts.value.find((a) => a.accountId === accountId);
  if (account) await loadGroups(account);
  groupsByAccount.value = new Map(groupsByAccount.value);
}

async function onDeleteMessages(accountId: string, groupId: string | null): Promise<void> {
  const account = accounts.value.find((a) => a.accountId === accountId);
  const label = groupId
    ? (groupsByAccount.value.get(accountId)?.find((g) => g.groupId === groupId)?.name ?? groupId)
    : (account?.screenName ?? account?.label ?? accountId);
  if (!confirm(`确认删除「${label}」的已抓取消息？`)) return;
  const deletePath = groupId
    ? `/api/admin/accounts/${encodeURIComponent(accountId)}/messages?groupId=${encodeURIComponent(groupId)}`
    : `/api/admin/accounts/${encodeURIComponent(accountId)}/messages`;
  await fetchJson(deletePath, { method: 'DELETE' });
  await loadAll();
}

onMounted(async () => {
  try {
    await loadAll();
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error);
  }
});
</script>

<template>
  <div class="admin-shell">
    <!-- Header -->
    <div class="admin-topbar">
      <div class="admin-header">
        <h1>微博群组管理后台</h1>
        <nav class="page-nav">
          <a href="/" class="nav-link">消息</a>
          <a href="/admin" class="nav-link active">管理</a>
        </nav>
      </div>

      <!-- Stats bar -->
      <div v-if="stats" class="stats-bar">
        <div class="stat-chip">
          <span class="stat-num">{{ stats.trackedGroups }}</span>
          <span class="stat-lbl">追踪群组</span>
        </div>
        <div class="stat-chip">
          <span class="stat-num">{{ stats.totalMessages.toLocaleString() }}</span>
          <span class="stat-lbl">条消息</span>
        </div>
        <div class="stat-chip">
          <span class="stat-num">{{ stats.totalMembers.toLocaleString() }}</span>
          <span class="stat-lbl">成员记录</span>
        </div>
        <div class="stat-chip">
          <span class="stat-num">{{ stats.scrapedUsers.toLocaleString() }}</span>
          <span class="stat-lbl">已抓取用户</span>
        </div>
      </div>

      <!-- Tabs -->
      <div class="tab-bar">
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'accounts' }"
          @click="activeTab = 'accounts'"
        >账号管理</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'users' }"
          @click="activeTab = 'users'"
        >用户数据库</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'stats' }"
          @click="activeTab = 'stats'"
        >消息统计</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'userstats' }"
          @click="activeTab = 'userstats'"
        >用户发言</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'keywords' }"
          @click="activeTab = 'keywords'"
        >关键词统计</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'wordcloud' }"
          @click="activeTab = 'wordcloud'"
        >词云</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'export' }"
          @click="activeTab = 'export'"
        >导出数据</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'jobs' }"
          @click="activeTab = 'jobs'"
        >抓取日志</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'alerts' }"
          @click="activeTab = 'alerts'"
        >关键词提醒</button>
        <button
          class="tab-btn"
          :class="{ active: activeTab === 'telegram' }"
          @click="activeTab = 'telegram'"
        >Telegram</button>
      </div>

      <AccountForm v-if="activeTab === 'accounts'" @submit="onAddAccount" />
    </div>

    <!-- Tab content -->
    <div v-if="errorMsg" class="error-state">加载失败：{{ errorMsg }}</div>

    <template v-else-if="activeTab === 'accounts'">
      <div v-if="!accounts.length" class="empty-state">还没有账号，先添加一个账号</div>
      <template v-else>
        <div class="account-card-grid">
          <AccountCard
            v-for="account in accounts"
            :key="account.accountId"
            :account="account"
            :groups="groupsByAccount.get(account.accountId) ?? []"
            :selected="account.accountId === selectedAccountId"
            @select="selectedAccountId = account.accountId"
          />
        </div>

        <section v-if="selectedAccount" class="account-detail">
          <header class="detail-head">
            <div>
              <div class="detail-title">{{ selectedAccount.screenName ?? selectedAccount.label ?? selectedAccount.accountId }}</div>
              <div class="detail-sub">{{ selectedAccount.accountId }} · {{ selectedGroups.length }} 个群组</div>
            </div>
            <button type="button" class="danger-button" @click="onDeleteMessages(selectedAccount.accountId, null)">
              删除账号消息
            </button>
          </header>

          <AccountGroupList
            :account="selectedAccount"
            :groups="selectedGroups"
            @set-tracked="(groupId, tracked) => onSetTracked(selectedAccount!.accountId, groupId, tracked)"
            @delete-messages="onDeleteMessages"
          />
        </section>
      </template>
    </template>

    <div v-else-if="activeTab === 'users'" class="users-panel">
      <UsersView :accounts="accounts" />
    </div>

    <div v-else-if="activeTab === 'userstats'" class="users-panel">
      <UserStats :accounts="accounts" :groups-by-account="groupsByAccount" />
    </div>

    <div v-else-if="activeTab === 'stats'" class="users-panel">
      <StatsChart :accounts="accounts" :groups-by-account="groupsByAccount" />
    </div>

    <div v-else-if="activeTab === 'keywords'" class="users-panel">
      <KeywordStats :accounts="accounts" :groups-by-account="groupsByAccount" />
    </div>

    <div v-else-if="activeTab === 'wordcloud'" class="users-panel">
      <WordCloud :accounts="accounts" :groups-by-account="groupsByAccount" />
    </div>

    <div v-else-if="activeTab === 'export'" class="users-panel">
      <ExportPanel :accounts="accounts" :groups-by-account="groupsByAccount" />
    </div>

    <div v-else-if="activeTab === 'jobs'" class="users-panel">
      <JobsLog :accounts="accounts" />
    </div>

    <div v-else-if="activeTab === 'alerts'" class="users-panel">
      <KeywordAlertForm />
    </div>

    <div v-else-if="activeTab === 'telegram'" class="users-panel">
      <TelegramConfig :accounts="accounts" />
    </div>
  </div>
</template>

<style scoped>
.admin-shell {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 16px;
  height: 100vh;
  overflow: hidden;
  padding: 24px 20px 32px;
  max-width: 1180px;
  margin: 0 auto;
}

.admin-topbar {
  border: 1px solid var(--color-line);
  border-radius: 18px;
  background:
    radial-gradient(circle at top right, rgb(15 107 92 / 10%), transparent 30%),
    rgb(255 255 255 / 92%);
  box-shadow: var(--shadow-card);
  padding: 20px 24px;
  display: grid;
  gap: 14px;
}

.admin-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.page-nav { display: flex; gap: 3px; }

.nav-link {
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--color-muted);
  text-decoration: none;
  padding: 3px 11px;
  font-size: 12px;
  font-weight: 500;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}

.nav-link:hover:not(.active) { background: var(--color-wash); color: var(--color-ink); }
.nav-link.active { border-color: var(--color-accent); background: var(--color-accent-soft); color: var(--color-accent); font-weight: 600; }

/* Stats bar */
.stats-bar {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.stat-chip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  background: rgb(255 255 255 / 84%);
  border: 1px solid var(--color-line);
  border-radius: 14px;
  padding: 12px 16px;
  min-width: 118px;
  gap: 4px;
}

.stat-num { font-size: 22px; font-weight: 800; color: var(--color-accent); letter-spacing: -0.03em; }
.stat-lbl { font-size: 11px; color: var(--color-muted); }

/* Tab bar */
.tab-bar {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  padding: 4px;
  border: 1px solid var(--color-line);
  border-radius: 16px;
  background: rgb(243 247 240 / 82%);
}

.tab-btn {
  border: none;
  border-radius: 12px;
  background: transparent;
  color: var(--color-muted);
  padding: 9px 14px;
  font-size: 13px;
  font-weight: 600;
  transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease;
}

.tab-btn:hover { color: var(--color-ink); background: rgb(255 255 255 / 72%); }
.tab-btn.active { color: var(--color-accent); background: white; box-shadow: 0 6px 14px rgb(20 32 24 / 10%); }

/* Content areas */
.account-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 12px;
}

.account-detail {
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: rgb(255 255 255 / 92%);
  box-shadow: var(--shadow-card);
  padding: 18px 22px;
  display: grid;
  align-content: start;
  gap: 14px;
  min-height: 620px;
  overflow: auto;
}

.detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.detail-title { font-weight: 700; font-size: 15px; }
.detail-sub { color: var(--color-muted); font-size: 12px; margin-top: 2px; }

.detail-head .danger-button {
  border: none;
  border-radius: 7px;
  background: var(--color-danger);
  color: white;
  padding: 8px 14px;
  font-weight: 600;
  font-size: 13px;
  transition: background 140ms ease;
  white-space: nowrap;
}

.detail-head .danger-button:hover { background: var(--color-danger-h); }

.users-panel {
  border: 1px solid var(--color-line);
  border-radius: 18px;
  background: rgb(255 255 255 / 92%);
  box-shadow: var(--shadow-card);
  padding: 18px 22px;
  min-height: 620px;
  height: 100%;
  overflow: auto;
}

.empty-state {
  display: grid;
  min-height: 620px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}

.error-state {
  display: grid;
  min-height: 620px;
  place-items: center;
  color: var(--color-danger);
  font-size: 13px;
}
</style>
