<script setup lang="ts">
import { ref, onMounted } from 'vue';
import AccountForm from './AccountForm.vue';
import AccountCard from './AccountCard.vue';
import { fetchJson } from '../utils/api';
import type { Account, Group } from '../types';

const accounts = ref<Account[]>([]);
const groupsByAccount = ref<Map<string, Group[]>>(new Map());
const errorMsg = ref('');

async function loadGroups(account: Account): Promise<void> {
  const data = await fetchJson<{ groups: Group[] }>(`/api/accounts/${encodeURIComponent(account.accountId)}/groups`);
  groupsByAccount.value.set(account.accountId, data.groups ?? []);
}

async function loadAll(): Promise<void> {
  const data = await fetchJson<{ accounts: Account[] }>('/api/accounts');
  accounts.value = data.accounts ?? [];
  await Promise.all(accounts.value.map(loadGroups));
}

async function onAddAccount(payload: { accountId: string; profileDir: string; label: string }): Promise<void> {
  await fetchJson('/api/admin/accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  await loadAll();
}

async function onSetTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tracked }),
  });
  const account = accounts.value.find((a) => a.accountId === accountId);
  if (account) await loadGroups(account);
  // trigger reactivity by re-assigning
  groupsByAccount.value = new Map(groupsByAccount.value);
}

async function onDeleteMessages(accountId: string, groupId: string | null): Promise<void> {
  const account = accounts.value.find((a) => a.accountId === accountId);
  const label = groupId
    ? (groupsByAccount.value.get(accountId)?.find((g) => g.groupId === groupId)?.name ?? groupId)
    : (account?.screenName ?? account?.label ?? accountId);
  if (!confirm(`确认删除「${label}」的已抓取消息？`)) return;
  const params = new URLSearchParams({ accountId });
  if (groupId) params.set('groupId', groupId);
  await fetchJson(`/api/admin/messages?${params.toString()}`, { method: 'DELETE' });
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
        <h1>微博群组管理后台</h1>
        <nav class="page-nav">
          <a href="/" class="nav-link">消息</a>
          <a href="/admin" class="nav-link active">管理</a>
        </nav>
      </div>
      <AccountForm @submit="onAddAccount" />
    </div>

    <div class="admin-grid">
      <div v-if="errorMsg" class="error-state">加载失败：{{ errorMsg }}</div>
      <div v-else-if="!accounts.length" class="empty-state">还没有账号，先添加一个账号</div>
      <AccountCard
        v-for="account in accounts"
        :key="account.accountId"
        :account="account"
        :groups="groupsByAccount.get(account.accountId) ?? []"
        @set-tracked="(groupId, tracked) => onSetTracked(account.accountId, groupId, tracked)"
        @delete-messages="onDeleteMessages"
      />
    </div>
  </div>
</template>

<style scoped>
.admin-shell {
  display: grid;
  gap: 16px;
  min-height: 100vh;
  padding: 20px;
  max-width: 860px;
  margin: 0 auto;
}

.admin-topbar {
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: rgb(255 255 255 / 92%);
  box-shadow: var(--shadow-card);
  padding: 20px 24px;
  display: grid;
  gap: 12px;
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

.admin-grid { display: grid; gap: 14px; }

.empty-state {
  display: grid;
  min-height: 200px;
  place-items: center;
  color: var(--color-muted);
  font-size: 13px;
}

.error-state {
  display: grid;
  min-height: 200px;
  place-items: center;
  color: var(--color-danger);
  font-size: 13px;
}
</style>
