<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import AccountRail from './AccountRail.vue';
import GroupColumn from './GroupColumn.vue';
import TopBar from './TopBar.vue';
import MessageList from './MessageList.vue';
import Composer from './Composer.vue';
import { useAccounts } from '../composables/useAccounts';
import { useGroups } from '../composables/useGroups';
import { useMessages } from '../composables/useMessages';
import { useWebSocket } from '../composables/useWebSocket';
import { readUrlState, syncUrlToState } from '../composables/useUrlState';
import type { Account, Group, Message, SearchResult } from '../types';

const { accounts, loadAccounts } = useAccounts();
const { groups, loadGroups, setTracked } = useGroups();
const { messages, historyHint, reset, fetchWindow, loadOlder, loadNewer } = useMessages();

const activeAccountId = ref<string | null>(null);
const activeGroupId = ref<string | null>(null);
const focusMessageId = ref<string | null>(null);
const searchQuery = ref('');
const errorMsg = ref('');
let searchTimer: ReturnType<typeof setTimeout> | null = null;
const messageListRef = ref<InstanceType<typeof MessageList> | null>(null);

const activeAccount = computed<Account | undefined>(() => accounts.value.find((a) => a.accountId === activeAccountId.value));
const activeGroup = computed<Group | undefined>(() => groups.value.find((g) => g.groupId === activeGroupId.value));

const topbarTitle = computed(() => activeGroup.value?.name ?? '请选择群组');
const topbarMeta = computed(() => {
  const acc = activeAccount.value;
  const grp = activeGroup.value;
  if (!acc || !grp) return '';
  return `${acc.screenName ?? acc.label ?? acc.accountId} · ${grp.messageCount ?? 0} 条消息`;
});

function syncToUrl(): void {
  syncUrlToState(activeAccountId.value, activeGroupId.value, focusMessageId.value);
}

async function loadMessages(): Promise<void> {
  const accountId = activeAccountId.value;
  const groupId = activeGroupId.value;
  if (!accountId || !groupId) return;
  await fetchWindow(accountId, groupId, { focusMessageId: focusMessageId.value, searchQuery: searchQuery.value });
}

async function refreshAccounts(): Promise<void> {
  await loadAccounts();
  if (!activeAccountId.value && accounts.value[0]) activeAccountId.value = accounts.value[0].accountId;
  if (activeAccountId.value) {
    await loadGroups(activeAccountId.value);
    if (!activeGroupId.value || !groups.value.some((g) => g.groupId === activeGroupId.value)) {
      activeGroupId.value = groups.value[0]?.groupId ?? null;
    }
  }
  syncToUrl();
}

async function selectAccount(accountId: string): Promise<void> {
  activeAccountId.value = accountId;
  activeGroupId.value = null;
  reset();
  await loadGroups(accountId);
  activeGroupId.value = groups.value[0]?.groupId ?? null;
  syncToUrl();
  await loadMessages();
}

async function selectGroup(groupId: string): Promise<void> {
  activeGroupId.value = groupId;
  reset();
  focusMessageId.value = null;
  syncToUrl();
  await loadMessages();
}

async function onSetTracked(groupId: string, tracked: boolean): Promise<void> {
  if (!activeAccountId.value) return;
  await setTracked(activeAccountId.value, groupId, tracked);
  await refreshAccounts();
  await loadMessages();
}

async function onLoadOlder(): Promise<void> {
  const accountId = activeAccountId.value;
  const groupId = activeGroupId.value;
  if (!accountId || !groupId) return;
  await loadOlder(accountId, groupId);
}

async function onLoadNewer(forceBottom = false): Promise<void> {
  const accountId = activeAccountId.value;
  const groupId = activeGroupId.value;
  if (!accountId || !groupId || searchQuery.value) return;
  if (forceBottom) messageListRef.value?.stickToBottom();
  await loadNewer(accountId, groupId);
  if (forceBottom) await loadGroups(accountId);
}

async function onAnchorClick(message: Message): Promise<void> {
  const anchor = document.querySelector<HTMLElement>(`#message-${CSS.escape(String(message.messageId))}`);
  if (anchor) {
    anchor.scrollIntoView({ block: 'center', behavior: 'smooth' });
    anchor.classList.add('message-highlight');
    setTimeout(() => anchor.classList.remove('message-highlight'), 3000);
    return;
  }
  activeAccountId.value = message.accountId;
  activeGroupId.value = message.groupId;
  focusMessageId.value = String(message.messageId);
  reset();
  syncToUrl();
  await refreshAccounts();
  await loadMessages();
}

async function onNavigateSearch(result: SearchResult, sourceQuery = ''): Promise<void> {
  if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
  const isFromSearch = sourceQuery.trim().toLowerCase().startsWith('from:');
  if (!isFromSearch) searchQuery.value = '';
  activeAccountId.value = result.accountId;
  activeGroupId.value = result.groupId;
  focusMessageId.value = String(result.messageId);
  reset();
  syncToUrl();
  await refreshAccounts();
  if (isFromSearch) searchQuery.value = sourceQuery;
  await loadMessages();
}

function onSearchQueryChange(q: string): void {
  searchQuery.value = q;
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    if (focusMessageId.value && q.trim()) {
      focusMessageId.value = null;
      syncToUrl();
    }
    reset();
    await loadMessages();
  }, 250);
}

function onFocusConsumed(): void {
  focusMessageId.value = null;
  syncToUrl();
}

useWebSocket((event) => {
  if (event.accountId !== activeAccountId.value) return;
  if (activeGroupId.value && event.groupId !== activeGroupId.value) {
    void loadGroups(activeAccountId.value!).catch(() => undefined);
    return;
  }
  if (!searchQuery.value) void onLoadNewer(false);
});

onMounted(async () => {
  try {
    const { accountId, groupId, messageId } = readUrlState();
    if (accountId) activeAccountId.value = accountId;
    if (groupId) activeGroupId.value = groupId;
    if (messageId) focusMessageId.value = messageId;
    await refreshAccounts();
    await loadMessages();
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error);
  }
});
</script>

<template>
  <div v-if="errorMsg" class="error-banner">加载失败：{{ errorMsg }}</div>
  <div v-else class="app-shell">
    <AccountRail
      :accounts="accounts"
      :active-account-id="activeAccountId"
      @select="selectAccount"
    />
    <div class="workspace">
      <TopBar
        :title="topbarTitle"
        :meta="topbarMeta"
        :account-id="activeAccountId"
        :group-id="activeGroupId"
        @navigate="onNavigateSearch"
        @query-change="onSearchQueryChange"
      />
      <div class="main-grid">
        <GroupColumn
          :groups="groups"
          :active-group-id="activeGroupId"
          @select="selectGroup"
          @set-tracked="onSetTracked"
        />
        <div class="message-column">
          <MessageList
            ref="messageListRef"
            :messages="messages"
            :focus-message-id="focusMessageId"
            :history-hint="historyHint"
            @load-older="onLoadOlder"
            @load-newer="onLoadNewer"
            @anchor-click="onAnchorClick"
            @focus-consumed="onFocusConsumed"
          />
          <Composer
            :account-id="activeAccountId"
            :group-id="activeGroupId"
            :group-name="activeGroup?.name ?? ''"
            @sent="onLoadNewer(true)"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.error-banner {
  display: grid;
  place-items: center;
  min-height: 200px;
  color: var(--color-danger);
  font-size: 13px;
}

.app-shell {
  display: grid;
  grid-template-columns: 264px minmax(0, 1fr);
  gap: 14px;
  height: 100vh;
  padding: 14px;
}

.workspace {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: rgb(255 255 255 / 94%);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}

.main-grid {
  display: grid;
  grid-template-columns: 232px minmax(0, 1fr);
  min-height: 0;
}

.message-column {
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  min-height: 0;
}
</style>
