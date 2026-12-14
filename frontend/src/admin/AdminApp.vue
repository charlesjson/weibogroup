<script setup lang="ts">
import {
  defineAsyncComponent,
  provide,
  ref,
  computed,
  onMounted,
  onUnmounted,
  watch,
  watchEffect,
} from 'vue';
import { useI18n, type Composer } from 'vue-i18n';
import AccountCard from './AccountCard.vue';
import AccountGroupList from './AccountGroupList.vue';
import ConfirmDialog from './ConfirmDialog.vue';
import { requestConfirm, requestPrompt } from './confirm-dialog';
import LocaleSwitcher from '../components/LocaleSwitcher.vue';
import ThemeSwitcher from '../components/ThemeSwitcher.vue';
import UserSessionMenu from '../auth/UserSessionMenu.vue';
import { groupDirectoryKey } from '../composables/group-directory';
import { useWebSocket } from '../composables/useWebSocket';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';
import { formatNumber, formatTime } from '../utils/format';
import {
  archiveAccount,
  deleteAccountMessages,
  getAdminStats,
  listAccountGroups,
  listManagedAccounts,
  permanentlyDeleteAccount,
  restoreAccount,
  setGroupTracked,
  updateAccount,
} from '../api/accounts';
import type { Account, Group, AdminStats, ManagedAccount } from '../types';
import type { AuthUser } from '../api/auth';
import AdminIcon from './AdminIcon.vue';
import {
  DEFAULT_TAB,
  TAB_PATHS,
  isAdminOnlyTab,
  navigationFor,
  navigationItem,
  statisticsPath,
  statisticsSection,
  type StatisticsSection,
  type TabId,
  type AdminNavigationGroup,
  type AdminNavigationItem,
} from './navigation';

const AddAccountModal: typeof import('./AddAccountModal.vue').default = defineAsyncComponent(
  () => import('./AddAccountModal.vue'),
);
const UsersView: typeof import('./UsersView.vue').default = defineAsyncComponent(
  () => import('./UsersView.vue'),
);
const StatisticsView: typeof import('./StatisticsView.vue').default = defineAsyncComponent(
  () => import('./StatisticsView.vue'),
);
const ExportPanel: typeof import('./ExportPanel.vue').default = defineAsyncComponent(
  () => import('./ExportPanel.vue'),
);
const JobsLog: typeof import('./JobsLog.vue').default = defineAsyncComponent(() => import('./JobsLog.vue'));
const AiSummarySchedules: typeof import('./AiSummarySchedules.vue').default = defineAsyncComponent(
  () => import('./AiSummarySchedules.vue'),
);
const AiJobsLog: typeof import('./AiJobsLog.vue').default = defineAsyncComponent(
  () => import('./AiJobsLog.vue'),
);
const NotificationCenter: typeof import('./NotificationCenter.vue').default = defineAsyncComponent(
  () => import('./NotificationCenter.vue'),
);
const ApiTokenManager: typeof import('./ApiTokenManager.vue').default = defineAsyncComponent(
  () => import('./ApiTokenManager.vue'),
);
const LlmSettings: typeof import('./LlmSettings.vue').default = defineAsyncComponent(
  () => import('./LlmSettings.vue'),
);
const ApplicationUserManager: typeof import('./ApplicationUserManager.vue').default = defineAsyncComponent(
  () => import('./ApplicationUserManager.vue'),
);
const AccountSecurity: typeof import('./AccountSecurity.vue').default = defineAsyncComponent(
  () => import('./AccountSecurity.vue'),
);
const TrashManager: typeof import('./TrashManager.vue').default = defineAsyncComponent(
  () => import('./TrashManager.vue'),
);
const MessageFilterManager: typeof import('./MessageFilterManager.vue').default = defineAsyncComponent(
  () => import('./MessageFilterManager.vue'),
);
const SpecialFollowManager: typeof import('./SpecialFollowManager.vue').default = defineAsyncComponent(
  () => import('./SpecialFollowManager.vue'),
);

const props = defineProps<{ currentUser: AuthUser }>();

const accounts = ref<ManagedAccount[]>([]);
const groupsByAccount = ref<Map<string, Group[]>>(new Map());
const stats = ref<AdminStats | null>(null);
const errorMsg = ref<string>('');
const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });
const appVersion: string = __APP_VERSION__;
const PATH_TABS = new Map<string, TabId>(
  Object.entries(TAB_PATHS).map(([tab, path]) => [path, tab as TabId]),
);
const NAV_GROUPS = computed<AdminNavigationGroup[]>(() => navigationFor(props.currentUser.role));
const TABS = computed<AdminNavigationItem[]>(() => NAV_GROUPS.value.flatMap((group) => group.items));
function isLazyTab(tab: TabId): boolean {
  return Boolean(navigationItem(tab).lazy);
}
const activeTab = ref<TabId>(tabFromPath(window.location.pathname));
const activeStatisticsSection = ref<StatisticsSection>(
  statisticsSection(window.location.pathname, window.location.search),
);
const sidebarOpen = ref<boolean>(false);
const selectedAccountId = ref<string>('');
const rescanTarget = ref<Account | null>(null);
function openLogin(target: Account | null = null) {
  rescanTarget.value = target;
  showAddAccount.value = true;
}
const showAddAccount = ref<boolean>(false);
const accountEditLabel = ref<string>('');
const accountEditProfileDir = ref<string>('');
const accountEditEnabled = ref<boolean>(true);
const accountEditBusy = ref<boolean>(false);
const accountEditFeedback = ref<string>('');
const accountEditFailed = ref<boolean>(false);
const accountLifecycleBusy = ref<boolean>(false);
const accountLifecycleFeedback = ref<string>('');
const accountLifecycleFailed = ref<boolean>(false);
const adminDataLoaded = ref<boolean>(false);
let adminDataRequest: Promise<void> | null = null;
const groupRequests = new Map<string, Promise<void>>();

function normalizeAdminPath(pathname: string): string {
  return pathname.replace(/\/+$/, '') || '/admin';
}

function isAdminRootPath(normalized: string): boolean {
  return normalized === '/admin' || normalized === '/admin.html';
}

function tabFromPath(pathname: string): TabId {
  const normalized: string = normalizeAdminPath(pathname);
  if (isAdminRootPath(normalized)) return DEFAULT_TAB;
  if (normalized === '/admin/userstats' || normalized === '/admin/keywords') return 'stats';
  const tab: TabId = PATH_TABS.get(normalized) ?? DEFAULT_TAB;
  return isAdminOnlyTab(tab) && props.currentUser.role !== 'admin' ? DEFAULT_TAB : tab;
}

function tabHref(tab: TabId): string {
  return tab === 'stats' ? statisticsPath(activeStatisticsSection.value) : TAB_PATHS[tab];
}

function setActiveTab(tab: TabId, mode: 'push' | 'replace' | 'silent' = 'push'): void {
  activeTab.value = tab;
  if (mode === 'silent') return;
  const path: string = tabHref(tab);
  const current: string = window.location.pathname + window.location.search + window.location.hash;
  if (current === path) return;
  window.history[mode === 'replace' ? 'replaceState' : 'pushState']({ adminTab: tab }, '', path);
}

function syncTabFromLocation(): void {
  activeStatisticsSection.value = statisticsSection(window.location.pathname, window.location.search);
  activeTab.value = tabFromPath(window.location.pathname);
  if (activeTab.value === 'stats') setActiveTab('stats', 'replace');
  sidebarOpen.value = false;
}

function setStatisticsSection(section: StatisticsSection): void {
  activeStatisticsSection.value = section;
  setActiveTab('stats');
}

function onTabClick(e: MouseEvent, tab: TabId): void {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  setActiveTab(tab);
  sidebarOpen.value = false;
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') sidebarOpen.value = false;
}

function onTabKeydown(e: KeyboardEvent, tab: TabId): void {
  const keys: string[] = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
  if (!keys.includes(e.key)) return;
  e.preventDefault();
  const index: number = TABS.value.findIndex((item) => item.id === tab);
  let next: number = index;
  if (e.key === 'ArrowDown') next = (index + 1) % TABS.value.length;
  else if (e.key === 'ArrowUp') next = (index - 1 + TABS.value.length) % TABS.value.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = TABS.value.length - 1;
  setActiveTab(TABS.value[next].id);
  const el: HTMLElement = document.querySelectorAll<HTMLElement>('.tab-bar .tab-btn')[next];
  el?.focus();
}

const selectedAccount = computed<ManagedAccount | null>(
  () => accounts.value.find((a) => a.accountId === selectedAccountId.value) ?? null,
);
const activeAccounts = computed<ManagedAccount[]>(() =>
  accounts.value.filter((account) => account.archivedAt == null),
);
const archivedAccounts = computed<ManagedAccount[]>(() =>
  accounts.value.filter((account) => account.archivedAt != null),
);
const selectedGroups = computed<Group[]>(() =>
  selectedAccountId.value ? (groupsByAccount.value.get(selectedAccountId.value) ?? []) : [],
);

// Refresh only the selected account's live group data. Replacing accounts here
// would reset the settings draft through watch(selectedAccount).
let statusPollTimer: number | undefined;
let statusEventTimer: number | undefined;
let groupMutationBusy: boolean = false;
const statusRefresh: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
  createLatestTask({
    load: async (signal) => {
      const accountId: string = selectedAccountId.value;
      return { accountId, groups: await listAccountGroups(accountId, signal) };
    },
    commit: ({ accountId, groups }) => {
      groupsByAccount.value.set(accountId, groups);
    },
    error: () => {
      /* Preserve the last good state; the next timer/event retries. */
    },
  });
function canRefreshStatus(): boolean {
  return (
    activeTab.value === 'accounts' &&
    !document.hidden &&
    !groupMutationBusy &&
    Boolean(selectedAccountId.value) &&
    groupsByAccount.value.has(selectedAccountId.value)
  );
}
function refreshStatus(): void {
  if (canRefreshStatus()) void statusRefresh.refresh();
}
function cancelStatusRefresh(): void {
  statusRefresh.cancel();
  window.clearTimeout(statusEventTimer);
  statusEventTimer = undefined;
}
function onStatusVisibility(): void {
  if (document.hidden) cancelStatusRefresh();
  else refreshStatus();
}
watch([selectedAccountId, activeTab], () => {
  cancelStatusRefresh();
  refreshStatus();
});
const liveStatus = useWebSocket((event) => {
  if (event.accountId !== selectedAccountId.value || !canRefreshStatus()) return;
  if (event.type !== 'group-updated' && event.type !== 'account-status') return;
  if (statusEventTimer != null) return;
  statusEventTimer = window.setTimeout(() => {
    statusEventTimer = undefined;
    refreshStatus();
  }, 1000);
});

watch(
  selectedAccount,
  (account) => {
    accountEditLabel.value = account?.label ?? '';
    accountEditProfileDir.value = account?.profileDir ?? '';
    accountEditEnabled.value = Number(account?.enabled ?? 1) !== 0;
    accountEditFeedback.value = '';
    accountEditFailed.value = false;
    accountLifecycleFeedback.value = '';
    accountLifecycleFailed.value = false;
  },
  { immediate: true },
);

async function loadGroups(account: Account): Promise<void> {
  cancelStatusRefresh();
  groupsByAccount.value.delete(account.accountId);
  await ensureGroups(account.accountId);
}
async function ensureGroups(accountId: string): Promise<void> {
  if (!accountId || groupsByAccount.value.has(accountId)) return;
  const pending: Promise<void> | undefined = groupRequests.get(accountId);
  if (pending) return pending;
  const request: Promise<void> = listAccountGroups(accountId)
    .then((groups) => {
      groupsByAccount.value.set(accountId, groups);
    })
    .finally(() => {
      groupRequests.delete(accountId);
    });
  groupRequests.set(accountId, request);
  return request;
}
provide(groupDirectoryKey, { groups: groupsByAccount, ensure: ensureGroups });
watch(selectedAccountId, (id) => {
  if (activeTab.value === 'accounts')
    void ensureGroups(id).catch((err) => {
      errorMsg.value = localizedError(err);
    });
});

async function loadAll(): Promise<void> {
  await loadAccountsAndStats();
  if (selectedAccount.value) await loadGroups(selectedAccount.value);
}

async function loadAccountsAndStats(): Promise<void> {
  const [accountData, statsData]: [ManagedAccount[], AdminStats] = await Promise.all([
    listManagedAccounts('all'),
    getAdminStats(),
  ]);
  accounts.value = accountData;
  stats.value = statsData;
  if (!selectedAccount.value)
    selectedAccountId.value =
      activeAccounts.value[0]?.accountId ?? archivedAccounts.value[0]?.accountId ?? '';
}

async function loadAdminDataOnce(): Promise<void> {
  if (adminDataLoaded.value) return;
  if (adminDataRequest) return adminDataRequest;
  const request: Promise<void> = loadAccountsAndStats()
    .then(() => {
      adminDataLoaded.value = true;
    })
    .finally(() => {
      if (adminDataRequest === request) adminDataRequest = null;
    });
  adminDataRequest = request;
  return request;
}

async function loadAdminDataForActiveTab(): Promise<void> {
  try {
    await loadAdminDataOnce();
    if (activeTab.value === 'accounts') await ensureGroups(selectedAccountId.value);
  } catch (error: unknown) {
    if (isLazyTab(activeTab.value)) return;
    errorMsg.value = localizedError(error);
  }
}

async function onAccountAdded(accountId: string): Promise<void> {
  showAddAccount.value = false;
  errorMsg.value = '';
  selectedAccountId.value = accountId;
  await loadAll();
}

async function onSetTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
  groupMutationBusy = true;
  cancelStatusRefresh();
  try {
    await setGroupTracked(accountId, groupId, tracked);
    const account: (typeof accounts.value)[number] | undefined = accounts.value.find(
      (a) => a.accountId === accountId,
    );
    if (account) await loadGroups(account);
    groupsByAccount.value = new Map(groupsByAccount.value);
  } finally {
    groupMutationBusy = false;
  }
}

async function saveSelectedAccount(): Promise<void> {
  const account: typeof selectedAccount.value = selectedAccount.value;
  if (!account || account.archivedAt != null) return;
  accountEditBusy.value = true;
  accountEditFeedback.value = '';
  accountEditFailed.value = false;
  try {
    await updateAccount(account.accountId, {
      label: accountEditLabel.value.trim(),
      profileDir: accountEditProfileDir.value.trim() || account.profileDir,
      enabled: accountEditEnabled.value,
    });
    await loadAccountsAndStats();
    selectedAccountId.value = account.accountId;
    accountEditFeedback.value = t('admin.ui.accountSaved');
  } catch (error: unknown) {
    accountEditFeedback.value = localizedError(error, 'admin.ui.accountSaveFailed');
    accountEditFailed.value = true;
  } finally {
    accountEditBusy.value = false;
  }
}

async function runAccountLifecycleAction(
  task: () => Promise<string | void>,
  fallbackErrorKey?: string,
): Promise<void> {
  if (accountLifecycleBusy.value) return;
  accountLifecycleBusy.value = true;
  accountLifecycleFeedback.value = '';
  accountLifecycleFailed.value = false;
  try {
    const feedback: string | void = await task();
    if (feedback) accountLifecycleFeedback.value = feedback;
  } catch (error: unknown) {
    accountLifecycleFailed.value = true;
    accountLifecycleFeedback.value = localizedError(error, fallbackErrorKey);
  } finally {
    accountLifecycleBusy.value = false;
  }
}

async function archiveSelectedAccount(): Promise<void> {
  const account: typeof selectedAccount.value = selectedAccount.value;
  if (!account || account.archivedAt != null) return;
  const label: string = account.screenName ?? account.label ?? account.accountId;
  if (!(await requestConfirm(t('admin.ui.confirmArchiveAccount', { label })))) return;
  await runAccountLifecycleAction(async () => {
    await archiveAccount(account.accountId);
    await loadAll();
    selectedAccountId.value = account.accountId;
    return t('admin.ui.accountArchived');
  }, 'admin.ui.accountArchiveFailed');
}

async function restoreSelectedAccount(): Promise<void> {
  const account: typeof selectedAccount.value = selectedAccount.value;
  if (!account || account.archivedAt == null) return;
  await runAccountLifecycleAction(async () => {
    await restoreAccount(account.accountId);
    await loadAll();
    selectedAccountId.value = account.accountId;
    return t('admin.ui.accountRestored');
  }, 'admin.ui.accountRestoreFailed');
}

async function permanentlyDeleteSelectedAccount(): Promise<void> {
  const account: typeof selectedAccount.value = selectedAccount.value;
  if (!account || account.archivedAt == null) return;
  const { accountId, purgeConfirmation } = account;
  if (!purgeConfirmation) {
    accountLifecycleFailed.value = true;
    accountLifecycleFeedback.value = t('admin.ui.refreshPurgeConfirmation');
    return;
  }
  const confirmation: string | null = await requestPrompt({
    message: t('admin.ui.confirmPermanentAccountDelete', { accountId }),
    placeholder: accountId,
    expectedValue: accountId,
    danger: true,
  });
  if (confirmation !== accountId) return;
  await runAccountLifecycleAction(async () => {
    await permanentlyDeleteAccount(accountId, purgeConfirmation);
    selectedAccountId.value = '';
    await loadAll();
  }, 'admin.ui.accountDeleteFailed');
}

async function onDeleteMessages(accountId: string, groupId: string | null): Promise<void> {
  const account: (typeof accounts.value)[number] | undefined = accounts.value.find(
    (a) => a.accountId === accountId,
  );
  const label: string = groupId
    ? (groupsByAccount.value.get(accountId)?.find((g) => g.groupId === groupId)?.name ?? groupId)
    : (account?.screenName ?? account?.label ?? accountId);
  if (!(await requestConfirm(t('admin.confirmDelete', { label })))) return;
  await runAccountLifecycleAction(async () => {
    await deleteAccountMessages(accountId, groupId);
    groupsByAccount.value.delete(accountId);
    await loadAll();
    return t('admin.messagesDeleted');
  });
}

onMounted(async () => {
  statusPollTimer = window.setInterval(() => {
    if (!liveStatus.value) refreshStatus();
  }, 15_000);
  document.addEventListener('visibilitychange', onStatusVisibility);
  const mountedTab: TabId = tabFromPath(window.location.pathname);
  const normalizedPath: string = normalizeAdminPath(window.location.pathname);
  const requestedTab: TabId | undefined = PATH_TABS.get(normalizedPath);
  const administratorTabDenied: boolean =
    requestedTab != null && isAdminOnlyTab(requestedTab) && props.currentUser.role !== 'admin';
  const shouldReplacePath: boolean =
    isAdminRootPath(normalizedPath) || !PATH_TABS.has(normalizedPath) || administratorTabDenied;
  setActiveTab(mountedTab, shouldReplacePath ? 'replace' : 'silent');
  window.addEventListener('popstate', syncTabFromLocation);
  window.addEventListener('keydown', onGlobalKeydown);
  if (!isLazyTab(mountedTab)) {
    await loadAdminDataForActiveTab();
  }
});
onUnmounted(() => {
  window.clearInterval(statusPollTimer);
  cancelStatusRefresh();
  document.removeEventListener('visibilitychange', onStatusVisibility);
  window.removeEventListener('popstate', syncTabFromLocation);
  window.removeEventListener('keydown', onGlobalKeydown);
});
watchEffect(() => {
  document.title = t('admin.title');
});
watch(activeTab, (tab) => {
  if (isLazyTab(tab)) {
    errorMsg.value = '';
    return;
  }
  void loadAdminDataForActiveTab();
});
</script>

<template>
  <div class="admin-shell">
    <div v-if="sidebarOpen" class="admin-backdrop" @click="sidebarOpen = false"></div>
    <div class="admin-topbar">
      <div class="admin-header">
        <button
          type="button"
          class="sidebar-hamburger"
          :aria-label="$t('admin.ui.openNav')"
          :title="$t('admin.ui.openNav')"
          @click="sidebarOpen = true"
        >
          ☰
        </button>
        <div class="header-copy">
          <div class="eyebrow">
            {{ $t('admin.eyebrow') }}
            <span class="app-version">{{ $t('common.version', { version: appVersion }) }}</span>
          </div>
          <h1>{{ $t('admin.title') }}</h1>
          <p class="header-sub">{{ $t('admin.subtitle') }}</p>
        </div>
        <nav class="page-nav">
          <a href="/" class="nav-link">{{ $t('common.messages') }}</a>
          <a href="/admin" class="nav-link active">{{ $t('common.admin') }}</a>
          <ThemeSwitcher />
          <LocaleSwitcher />
        </nav>
      </div>

      <div v-if="stats" class="stats-bar">
        <div class="stat-chip">
          <span class="stat-num">{{ stats.trackedGroups }}</span>
          <span class="stat-lbl">{{ $t('admin.trackedGroups') }}</span>
        </div>
        <div class="stat-chip">
          <span class="stat-num">{{ formatNumber(stats.totalMessages) }}</span>
          <span class="stat-lbl">{{ $t('admin.messages') }}</span>
        </div>
        <div class="stat-chip">
          <span class="stat-num">{{ formatNumber(stats.totalMembers) }}</span>
          <span class="stat-lbl">{{ $t('admin.members') }}</span>
        </div>
        <div class="stat-chip">
          <span class="stat-num">{{ formatNumber(stats.scrapedUsers) }}</span>
          <span class="stat-lbl">{{ $t('admin.scrapedUsers') }}</span>
        </div>
      </div>
    </div>

    <div class="admin-body">
      <aside class="admin-sidebar" :class="{ 'sidebar-open': sidebarOpen }">
        <div class="sidebar-card">
          <div class="sidebar-title">{{ $t('admin.navigation') }}</div>
          <div
            class="tab-bar"
            role="tablist"
            aria-orientation="vertical"
            :aria-label="$t('admin.navigationLabel')"
          >
            <section v-for="group in NAV_GROUPS" :key="group.id" class="nav-group">
              <div class="nav-group-label">{{ $t(group.labelKey) }}</div>
              <a
                v-for="tab in group.items"
                :key="tab.id"
                class="tab-btn"
                :class="{ active: activeTab === tab.id }"
                :href="tabHref(tab.id)"
                role="tab"
                :aria-selected="activeTab === tab.id"
                :tabindex="activeTab === tab.id ? 0 : -1"
                @click="onTabClick($event, tab.id)"
                @keydown="onTabKeydown($event, tab.id)"
                ><AdminIcon :name="tab.icon" /><span>{{ $t(tab.labelKey) }}</span></a
              >
            </section>
          </div>
        </div>

        <div v-if="activeTab === 'accounts'" class="sidebar-card">
          <div class="sidebar-title">{{ $t('admin.addAccount') }}</div>
          <div class="sidebar-copy">{{ $t('admin.addAccountHelp') }}</div>
          <button type="button" class="add-account-btn" @click="openLogin()">
            {{ $t('admin.addAccountButton') }}
          </button>
        </div>

        <div class="sidebar-card sidebar-session-card">
          <UserSessionMenu in-admin inverted @open-security="setActiveTab('security')" />
        </div>
      </aside>

      <main class="admin-main">
        <div v-if="errorMsg" class="error-state">{{ $t('common.loadFailed', { error: errorMsg }) }}</div>

        <template v-else-if="activeTab === 'accounts'">
          <div v-if="!accounts.length" class="empty-state">{{ $t('admin.noAccounts') }}</div>
          <div v-else class="accounts-layout">
            <section class="accounts-rail">
              <div class="section-headline">
                <div>
                  <div class="section-kicker">{{ $t('admin.accounts') }}</div>
                  <h2>{{ $t('admin.accounts') }}</h2>
                </div>
                <span class="section-count">{{ accounts.length }}</span>
              </div>
              <div class="account-card-grid">
                <AccountCard
                  v-for="account in activeAccounts"
                  :key="account.accountId"
                  :account="account"
                  :groups="groupsByAccount.get(account.accountId)"
                  :selected="account.accountId === selectedAccountId"
                  @select="selectedAccountId = account.accountId"
                  @rescan="openLogin(account)"
                />
              </div>
              <div v-if="archivedAccounts.length" class="archived-accounts">
                <div class="section-kicker">{{ $t('admin.ui.archivedAccounts') }}</div>
                <div class="account-card-grid">
                  <AccountCard
                    v-for="account in archivedAccounts"
                    :key="account.accountId"
                    :account="account"
                    :groups="[]"
                    :selected="account.accountId === selectedAccountId"
                    @select="selectedAccountId = account.accountId"
                    @rescan="openLogin(account)"
                  />
                </div>
              </div>
            </section>

            <section v-if="selectedAccount" class="account-detail">
              <header class="detail-head">
                <div>
                  <div class="section-kicker">{{ $t('admin.detail') }}</div>
                  <div class="detail-title">
                    {{ selectedAccount.screenName ?? selectedAccount.label ?? selectedAccount.accountId }}
                  </div>
                  <div class="detail-sub">
                    {{ selectedAccount.accountId }} ·
                    {{ $t('admin.groupCount', { count: selectedGroups.length }) }}
                  </div>
                </div>
                <div class="detail-actions">
                  <template v-if="selectedAccount.archivedAt == null">
                    <button
                      type="button"
                      class="secondary-action"
                      :disabled="accountLifecycleBusy"
                      @click="archiveSelectedAccount"
                    >
                      {{ $t('admin.ui.archiveAccount') }}
                    </button>
                    <button
                      type="button"
                      class="danger-button"
                      @click="onDeleteMessages(selectedAccount.accountId, null)"
                    >
                      {{ $t('admin.deleteAccountMessages') }}
                    </button>
                  </template>
                  <template v-else>
                    <button
                      type="button"
                      class="secondary-action"
                      :disabled="accountLifecycleBusy"
                      @click="restoreSelectedAccount"
                    >
                      {{ $t('admin.ui.restoreAccount') }}
                    </button>
                    <button
                      type="button"
                      class="danger-button"
                      :disabled="accountLifecycleBusy"
                      @click="permanentlyDeleteSelectedAccount"
                    >
                      {{ $t('admin.ui.permanentlyDeleteAccount') }}
                    </button>
                  </template>
                </div>
              </header>

              <div
                v-if="accountLifecycleFeedback"
                class="account-settings-feedback admin-feedback"
                :class="{ error: accountLifecycleFailed }"
                role="status"
              >
                {{ accountLifecycleFeedback }}
              </div>

              <form
                v-if="selectedAccount.archivedAt == null"
                class="account-settings"
                @submit.prevent="saveSelectedAccount"
              >
                <div class="section-kicker">{{ $t('admin.ui.accountSettings') }}</div>
                <div class="account-settings-grid">
                  <label class="settings-field">
                    <span>{{ $t('admin.ui.accountLabel') }}</span>
                    <input v-model="accountEditLabel" class="admin-control" type="text" autocomplete="off" />
                  </label>
                  <label class="settings-field">
                    <span>{{ $t('admin.ui.accountProfileDir') }}</span>
                    <input
                      v-model="accountEditProfileDir"
                      class="admin-control"
                      type="text"
                      autocomplete="off"
                      spellcheck="false"
                    />
                  </label>
                  <label class="settings-toggle">
                    <input v-model="accountEditEnabled" type="checkbox" />
                    <span>{{
                      accountEditEnabled ? $t('admin.ui.telegram.enabled') : $t('admin.ui.telegram.disabled')
                    }}</span>
                  </label>
                  <button type="submit" class="save-account-btn admin-btn" :disabled="accountEditBusy">
                    {{ accountEditBusy ? $t('admin.ui.telegram.saving') : $t('admin.ui.saveAccount') }}
                  </button>
                  <div
                    v-if="accountEditFeedback"
                    class="account-settings-feedback admin-feedback"
                    :class="{ error: accountEditFailed }"
                    role="status"
                    aria-live="polite"
                  >
                    {{ accountEditFeedback }}
                  </div>
                </div>
              </form>

              <div v-else class="archived-notice admin-form-card">
                <strong>{{ $t('admin.ui.accountArchivedTitle') }}</strong>
                <span>{{
                  $t('admin.ui.accountArchivedAt', { time: formatTime(selectedAccount.archivedAt) })
                }}</span>
                <span>{{ $t('admin.ui.accountArchivedHelp') }}</span>
              </div>

              <AccountGroupList
                v-if="selectedAccount.archivedAt == null"
                :account="selectedAccount"
                :groups="selectedGroups"
                @set-tracked="
                  (groupId, tracked) => onSetTracked(selectedAccount!.accountId, groupId, tracked)
                "
                @delete-messages="onDeleteMessages"
              />
            </section>
          </div>
        </template>

        <ApplicationUserManager
          v-else-if="activeTab === 'applicationUsers' && currentUser.role === 'admin'"
          :current-user="currentUser"
        />

        <AccountSecurity v-else-if="activeTab === 'security'" :current-user="currentUser" />

        <div v-else-if="activeTab === 'users'" class="users-panel">
          <UsersView :accounts="activeAccounts" />
        </div>

        <div v-else-if="activeTab === 'stats'" class="users-panel">
          <StatisticsView
            :accounts="activeAccounts"
            :groups-by-account="groupsByAccount"
            :section="activeStatisticsSection"
            @update:section="setStatisticsSection"
          />
        </div>

        <div v-else-if="activeTab === 'export'" class="users-panel">
          <ExportPanel :accounts="activeAccounts" :groups-by-account="groupsByAccount" />
        </div>

        <div v-else-if="activeTab === 'jobs'" class="users-panel">
          <JobsLog :accounts="activeAccounts" />
        </div>

        <div v-else-if="activeTab === 'aiSchedules'" class="users-panel">
          <AiSummarySchedules :accounts="activeAccounts" :groups-by-account="groupsByAccount" />
        </div>

        <div v-else-if="activeTab === 'aiJobs'" class="users-panel">
          <AiJobsLog />
        </div>

        <div v-else-if="activeTab === 'trash'" class="users-panel">
          <TrashManager :accounts="accounts" :groups-by-account="groupsByAccount" />
        </div>

        <div v-else-if="activeTab === 'messageFilters'" class="users-panel">
          <MessageFilterManager />
        </div>

        <div v-else-if="activeTab === 'specialFollows'" class="users-panel">
          <SpecialFollowManager :accounts="activeAccounts" />
        </div>

        <div v-else-if="activeTab === 'telegram'" class="users-panel">
          <NotificationCenter :accounts="activeAccounts" />
        </div>

        <ApiTokenManager v-else-if="activeTab === 'apiTokens'" />

        <LlmSettings v-else-if="activeTab === 'llmSettings' && currentUser.role === 'admin'" />
      </main>
    </div>

    <AddAccountModal
      :target="rescanTarget"
      :open="showAddAccount"
      @close="showAddAccount = false"
      @added="onAccountAdded"
    />
    <ConfirmDialog />
  </div>
</template>

<style scoped>
.admin-shell {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 18px;
  height: 100vh;
  overflow: hidden;
  width: min(100%, calc(100vw - clamp(16px, 3vw, 72px)));
  padding: clamp(16px, 1.4vw, 26px) clamp(14px, 1.5vw, 28px) clamp(20px, 1.8vw, 34px);
  margin: 0 auto;
}

.admin-topbar {
  background: var(--color-panel);
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  padding: 18px 22px;
  display: grid;
  gap: 14px;
  box-shadow: var(--shadow-card);
}

.admin-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
}

.sidebar-hamburger {
  display: none;
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 15px;
  cursor: pointer;
}

.sidebar-hamburger:active {
  background: var(--color-wash);
}

.header-copy {
  display: grid;
  gap: 5px;
}
.header-copy h1 {
  font-size: 26px;
}
.eyebrow {
  font-family: var(--font-family-mono);
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.18em;
  color: var(--color-accent);
  font-weight: 600;
}
.app-version {
  margin-left: 8px;
  color: var(--color-muted);
  letter-spacing: 0;
  text-transform: none;
}
.header-sub {
  color: var(--color-muted);
  font-size: 12.5px;
}

.page-nav {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.nav-link {
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
  text-decoration: none;
  padding: 3px 10px;
  font-size: 11.5px;
  font-weight: 500;
  transition:
    background 140ms ease,
    color 140ms ease;
}

.nav-link:hover:not(.active) {
  background: var(--color-wash);
  color: var(--color-ink);
}
.nav-link.active {
  background: var(--color-ink);
  color: var(--color-panel);
}

/* One bordered strip with hairline-divided cells, mono numerals in ink. */
.stats-bar {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0;
  border: 1px solid var(--color-line);
  background: var(--color-surface);
}

.stat-chip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  border-right: 1px solid color-mix(in srgb, var(--color-line) 70%, transparent);
  padding: 13px 16px;
  min-width: 0;
  gap: 4px;
}

.stat-chip:last-child {
  border-right: 0;
}

.stat-num {
  font-family: var(--font-family-mono);
  font-size: 20px;
  font-weight: 600;
  color: var(--color-ink);
  letter-spacing: -0.04em;
}
.stat-lbl {
  font-size: 10.5px;
  color: var(--color-muted);
  letter-spacing: 0.05em;
}

.admin-body {
  display: flex;
  gap: 18px;
  min-height: 0;
}

.admin-sidebar {
  width: clamp(220px, 14vw, 280px);
  flex: 0 0 clamp(220px, 14vw, 280px);
  min-height: 0;
  display: grid;
  align-content: start;
  gap: 14px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.users-panel,
.accounts-rail,
.account-detail,
.error-state,
.empty-state {
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
}

/* Sidebar cards are ink — the one dark constant of the Reading Room language. */
.sidebar-card {
  display: grid;
  gap: 12px;
  padding: 14px 12px;
  border: 1px solid var(--rail-border);
  border-radius: var(--radius-md);
  background: var(--rail-bg);
}

.sidebar-session-card {
  padding: 8px;
}

.sidebar-title {
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--rail-muted);
  padding: 0 4px;
}

.sidebar-copy {
  color: var(--rail-muted);
  font-size: 12px;
  line-height: 1.6;
  padding: 0 4px;
}

.add-account-btn {
  border: none;
  border-radius: 10px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  padding: 10px 14px;
  font-weight: 700;
  font-size: 13px;
  cursor: pointer;
  transition: background 140ms ease;
}

.add-account-btn:hover {
  background: var(--color-accent-h);
}

.tab-bar {
  display: grid;
  gap: 10px;
}

.nav-group {
  display: grid;
  gap: 2px;
}
.nav-group-label {
  padding: 0 12px 4px;
  color: color-mix(in srgb, var(--rail-muted) 80%, transparent);
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.12em;
}

.tab-btn {
  display: flex;
  align-items: center;
  gap: 9px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--rail-text);
  padding: 9px 12px;
  font-size: 12.5px;
  font-weight: 500;
  text-align: left;
  text-decoration: none;
  transition:
    background 140ms ease,
    color 140ms ease,
    box-shadow 140ms ease;
}

.tab-btn:hover {
  color: var(--color-ink);
  background: var(--rail-hover);
}
.tab-btn.active {
  color: var(--color-ink);
  font-weight: 600;
  background: var(--rail-active);
  box-shadow:
    inset 3px 0 0 var(--color-accent),
    var(--shadow-card);
}
.tab-btn.active :deep(svg) {
  color: var(--color-accent);
}

.admin-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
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
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--color-muted);
  margin-bottom: 4px;
}

.section-count {
  font-family: var(--font-family-mono);
  color: var(--color-accent);
  font-weight: 600;
  font-size: 13px;
  padding-top: 2px;
}

.account-card-grid {
  display: grid;
  gap: 10px;
  align-content: start;
  overflow: auto;
  padding-right: 2px;
}

.archived-accounts {
  display: grid;
  gap: 7px;
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--color-line);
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

.detail-title {
  font-family: var(--font-family-display);
  font-weight: 500;
  font-size: 26px;
  line-height: 1.15;
  letter-spacing: 0.01em;
}
.detail-sub {
  color: var(--color-muted);
  font-size: 12px;
  margin-top: 2px;
}
.detail-actions {
  display: flex;
  gap: 8px;
  align-items: center;
}

.secondary-action {
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 8px 14px;
  font-weight: 600;
  font-size: 13px;
  white-space: nowrap;
}

.detail-head .danger-button {
  border: none;
  border-radius: 7px;
  background: var(--color-danger);
  color: var(--color-accent-ink);
  padding: 8px 14px;
  font-weight: 600;
  font-size: 13px;
  transition: background 140ms ease;
  white-space: nowrap;
}

.detail-head .danger-button:hover {
  background: var(--color-danger-h);
}
.detail-head button:disabled {
  opacity: 0.5;
  cursor: wait;
}

.archived-notice {
  display: grid;
  gap: 5px;
  color: var(--color-muted);
  font-size: 12px;
}
.archived-notice strong {
  color: var(--color-ink);
  font-size: 14px;
}

.account-settings {
  display: grid;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}

.account-settings-grid {
  display: grid;
  grid-template-columns: minmax(160px, 1fr) minmax(220px, 2fr) auto auto;
  gap: 10px;
  align-items: end;
}

.settings-field {
  display: grid;
  gap: 5px;
  min-width: 0;
}

.settings-field span,
.settings-toggle span {
  font-size: 12px;
  color: var(--color-muted);
  font-weight: 600;
}

.settings-field input {
  min-width: 0;
}

.settings-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 34px;
  white-space: nowrap;
}

.save-account-btn {
  white-space: nowrap;
}

.account-settings-feedback {
  grid-column: 1 / -1;
  min-height: auto;
}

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
    padding-bottom: calc(16px + env(safe-area-inset-bottom));
  }

  .admin-body {
    flex-direction: column;
  }

  .sidebar-hamburger {
    display: flex;
    margin-top: 2px;
  }

  .admin-sidebar {
    position: fixed;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 60;
    width: min(320px, 85vw);
    flex-basis: auto;
    overflow-y: auto;
    padding: 18px 14px calc(18px + env(safe-area-inset-bottom));
    background: var(--color-panel);
    border-right: 1px solid var(--color-line);
    transform: translateX(-105%);
    transition: transform 220ms ease;
  }

  .admin-sidebar.sidebar-open {
    transform: translateX(0);
  }

  .admin-backdrop {
    position: fixed;
    inset: 0;
    z-index: 59;
    background: rgb(0 0 0 / 45%);
  }

  .admin-main,
  .accounts-layout,
  .users-panel,
  .account-detail,
  .accounts-rail {
    min-height: auto;
    overflow: visible;
  }

  .accounts-layout {
    grid-template-columns: 1fr;
  }

  .account-settings-grid {
    grid-template-columns: 1fr;
    align-items: stretch;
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
