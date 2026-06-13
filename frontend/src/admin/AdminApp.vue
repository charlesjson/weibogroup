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
    <div class="admin-topbar">
      <div class="admin-header">
        <div class="header-copy">
          <div class="eyebrow">Control Room</div>
          <h1>微博群组管理后台</h1>
          <p class="header-sub">账号、抓取、检索、提醒和 Telegram 推送在同一套后台里管理。</p>
        </div>
        <nav class="page-nav">
          <a href="/" class="nav-link">消息</a>
          <a href="/admin" class="nav-link active">管理</a>
        </nav>
      </div>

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
    </div>

    <div class="admin-body">
      <aside class="admin-sidebar">
        <div class="sidebar-card">
          <div class="sidebar-title">导航</div>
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
            >Telegram 配置</button>
          </div>
        </div>

        <div v-if="activeTab === 'accounts'" class="sidebar-card">
          <div class="sidebar-title">添加账号</div>
          <div class="sidebar-copy">录入一个账号和浏览器 Profile 目录后，就能开始同步群组和消息。</div>
          <AccountForm @submit="onAddAccount" />
        </div>
      </aside>

      <main class="admin-main">
        <div v-if="errorMsg" class="error-state">加载失败：{{ errorMsg }}</div>

        <template v-else-if="activeTab === 'accounts'">
          <div v-if="!accounts.length" class="empty-state">还没有账号，先在左侧添加一个账号。</div>
          <div v-else class="accounts-layout">
            <section class="accounts-rail">
              <div class="section-headline">
                <div>
                  <div class="section-kicker">Accounts</div>
                  <h2>账号列表</h2>
                </div>
                <span class="section-count">{{ accounts.length }}</span>
              </div>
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
            </section>

            <section v-if="selectedAccount" class="account-detail">
              <header class="detail-head">
                <div>
                  <div class="section-kicker">Detail</div>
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
          </div>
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
      </main>
    </div>
  </div>
</template>

<style scoped>
.admin-shell {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 18px;
  height: 100vh;
  overflow: hidden;
  padding: 22px 20px 28px;
  max-width: 1420px;
  margin: 0 auto;
}

.admin-topbar {
  background:
    radial-gradient(circle at top right, rgb(15 107 92 / 14%), transparent 28%),
    linear-gradient(135deg, rgb(255 255 255 / 96%), rgb(244 249 245 / 92%));
  border: 1px solid rgb(201 214 206 / 90%);
  border-radius: 24px;
  box-shadow: var(--shadow-card);
  padding: 22px 24px;
  display: grid;
  gap: 18px;
}

.admin-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
}

.header-copy { display: grid; gap: 6px; }
.eyebrow {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.16em;
  color: var(--color-accent);
  font-weight: 700;
}
.header-sub {
  color: var(--color-muted);
  font-size: 13px;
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

.stats-bar {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}

.stat-chip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  background: rgb(255 255 255 / 78%);
  border: 1px solid rgb(214 225 218 / 90%);
  border-radius: 18px;
  padding: 14px 16px;
  min-width: 0;
  gap: 5px;
}

.stat-num { font-size: 22px; font-weight: 800; color: var(--color-accent); letter-spacing: -0.03em; }
.stat-lbl { font-size: 11px; color: var(--color-muted); text-transform: uppercase; letter-spacing: 0.08em; }

.admin-body {
  display: flex;
  gap: 18px;
  min-height: 0;
}

.admin-sidebar {
  width: 260px;
  flex: 0 0 260px;
  display: grid;
  align-content: start;
  gap: 14px;
}

.sidebar-card,
.users-panel,
.accounts-rail,
.account-detail,
.error-state,
.empty-state {
  border: 1px solid rgb(214 223 217 / 95%);
  border-radius: 22px;
  background: rgb(255 255 255 / 94%);
  box-shadow: var(--shadow-card);
}

.sidebar-card {
  display: grid;
  gap: 12px;
  padding: 16px;
}

.sidebar-title {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--color-muted);
}

.sidebar-copy {
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.6;
}

.tab-bar {
  display: grid;
  gap: 6px;
}

.tab-btn {
  border: 1px solid transparent;
  border-radius: 14px;
  background: transparent;
  color: var(--color-muted);
  padding: 11px 14px;
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease, border-color 140ms ease;
}

.tab-btn:hover { color: var(--color-ink); background: rgb(247 250 247 / 96%); border-color: rgb(221 230 223 / 90%); }
.tab-btn.active {
  color: var(--color-accent);
  background: linear-gradient(135deg, rgb(220 239 232 / 96%), rgb(245 250 247 / 92%));
  border-color: rgb(157 203 188 / 95%);
  box-shadow: inset 0 0 0 1px rgb(15 107 92 / 10%);
}

.admin-main {
  min-width: 0;
  min-height: 0;
  display: grid;
}

.accounts-layout {
  min-height: 0;
  display: grid;
  grid-template-columns: 320px minmax(0, 1fr);
  gap: 18px;
}

.accounts-rail {
  padding: 16px;
  min-height: 0;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 14px;
}

.section-headline {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.section-kicker {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--color-muted);
  margin-bottom: 4px;
}

.section-count {
  display: inline-flex;
  min-width: 34px;
  height: 34px;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-accent);
  font-weight: 800;
}

.account-card-grid {
  display: grid;
  gap: 10px;
  align-content: start;
  overflow: auto;
  padding-right: 2px;
}

.account-detail {
  padding: 20px 22px;
  display: grid;
  align-content: start;
  gap: 18px;
  min-height: 0;
  overflow: auto;
}

.detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.detail-title { font-weight: 800; font-size: 28px; line-height: 1.1; letter-spacing: -0.03em; }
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
  padding: 18px 22px;
  min-height: 0;
  overflow: auto;
}

.empty-state {
  display: grid;
  min-height: 0;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
  padding: 28px;
}

.error-state {
  display: grid;
  min-height: 0;
  place-items: center;
  color: var(--color-danger);
  font-size: 13px;
  padding: 28px;
}

@media (max-width: 1180px) {
  .stats-bar {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .accounts-layout {
    grid-template-columns: 280px minmax(0, 1fr);
  }
}

@media (max-width: 960px) {
  .admin-shell {
    height: auto;
    min-height: 100vh;
    overflow: visible;
    padding: 16px;
  }

  .admin-body {
    flex-direction: column;
  }

  .admin-sidebar {
    width: auto;
    flex-basis: auto;
  }

  .admin-main,
  .accounts-layout,
  .users-panel,
  .account-detail,
  .accounts-rail {
    min-height: auto;
  }

  .accounts-layout {
    grid-template-columns: 1fr;
  }

  .account-card-grid {
    overflow: visible;
  }

  .detail-head,
  .admin-header {
    flex-direction: column;
    align-items: flex-start;
  }

  .stats-bar {
    grid-template-columns: 1fr 1fr;
  }
}

@media (max-width: 640px) {
  .stats-bar {
    grid-template-columns: 1fr;
  }

  .detail-title {
    font-size: 22px;
  }
}
</style>
