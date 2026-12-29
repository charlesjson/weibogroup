<script setup lang="ts">
import {
  defineAsyncComponent,
  ref,
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  onBeforeUnmount,
  watch,
  watchEffect,
  provide,
} from 'vue';
import { createOutbox, outboxKey } from '../composables/useOutbox';
import { useI18n } from 'vue-i18n';
import AccountRail from './AccountRail.vue';
import GroupColumn from './GroupColumn.vue';
import TopBar from './TopBar.vue';
import MessageList from './MessageList.vue';
import Composer from './Composer.vue';
import ViewerDialogs from './ViewerDialogs.vue';
import type AiPanelComponent from './AiPanel.vue';
import type { ContextMenuReaction } from './ContextMenu.vue';
import { useAccounts } from '../composables/useAccounts';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import { useDirectMessages } from '../composables/useDirectMessages';
import { useGroupReading } from '../composables/useGroupReading';
import { useGroups } from '../composables/useGroups';
import { useMessageSelection } from '../composables/useMessageSelection';
import { useMessages } from '../composables/useMessages';
import { useSpecialFollows } from '../composables/useSpecialFollows';
import { useTheme } from '../composables/useTheme';
import { useWebSocket } from '../composables/useWebSocket';
import { buildMessageUrl, readUrlState, syncUrlToState } from '../composables/useUrlState';
import { formatSearchSyntaxError, validateSearchQuery } from '../utils/search-syntax';
import { useLightbox } from '../composables/useLightbox';
import { useViewerColumns } from '../composables/useViewerColumns';
import { proxiedAvatarUrl } from '../utils/assets';
import { markGroupRead } from '../api/accounts';
import {
  getGroupNotificationSetting,
  jumpToMessage,
  messageContext,
  messagesByKeys,
  recallMessage,
  sendMessageAttitude,
  setConversationPin,
  setGroupNotificationSetting,
} from '../api/messages';
import {
  getMessageFilterSettings,
  updateMessageFilterSettings,
  type MessageFilterMatchType,
} from '../api/message-filters';
import { loadWeiboEmojiManifest } from '../utils/weibo-emoji';
import { localizedError } from '../utils/api';
import { copyToClipboard } from '../utils/clipboard';
import {
  buildEffectiveSearchQuery,
  defaultSearchFilters,
  isRelevanceSearch,
} from '../composables/useSearch';
import type {
  Account,
  ConversationPinTargetType,
  ConversationTab,
  DirectMessageContact,
  DirectMessageItem,
  Group,
  Message,
  SearchFilterOptions,
  SearchMode,
  SearchSortOrder,
  ViewerEvent,
  SearchResult,
} from '../types';

const AddAccountModal = defineAsyncComponent(() => import('../admin/AddAccountModal.vue'));
const DirectMessageThread = defineAsyncComponent(() => import('./DirectMessageThread.vue'));
const NewDmModal = defineAsyncComponent(() => import('./NewDmModal.vue'));
const CommandPalette = defineAsyncComponent(() => import('./CommandPalette.vue'));
const AiPanel = defineAsyncComponent(() => import('./AiPanel.vue'));
const ContextMenu = defineAsyncComponent(() => import('./ContextMenu.vue'));
const ImageLightbox = defineAsyncComponent(() => import('../components/ImageLightbox.vue'));

const { accounts, loadAccounts, handleAccountStatus, reorderAccounts }: ReturnType<typeof useAccounts> =
  useAccounts();
const { groups, loadGroups, setTracked, reorderGroups }: ReturnType<typeof useGroups> = useGroups();
const {
  messages,
  newestId,
  setMessages,
  historyHint,
  initialLoading,
  searchMetadata,
  hasMoreSearchResults,
  loadingMoreSearch,
  reset,
  setHint,
  fetchWindow,
  loadOlder,
  loadNewer,
  loadMoreSearch,
  refreshQuotes,
  handleHistoryJobUpdate,
}: ReturnType<typeof useMessages> = useMessages();
const outbox: ReturnType<typeof createOutbox> = createOutbox((id) =>
  accounts.value.find((account) => account.accountId === id),
);
provide(outboxKey, outbox);
onUnmounted(outbox.dispose);
watchEffect(() => outbox.reconcile(messages.value));
const displayedMessages = computed<Message[]>(() => {
  if (outbox.entries.length === 0) return messages.value;
  const scoped = outbox.entries.filter(
    (entry) => entry.accountId === activeAccountId.value && entry.groupId === activeGroupId.value,
  );
  return scoped.length ? [...messages.value, ...scoped] : messages.value;
});
watch(
  () => outbox.entries.length,
  (count, previous) => {
    if (count > previous) messageListRef.value?.stickToBottom();
  },
);

const { lightboxUrl, closeLightbox }: ReturnType<typeof useLightbox> = useLightbox();
const { cycleTheme } = useTheme();
const { t }: import('vue-i18n').Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const activeAccountId = ref<string | null>(null);
const activeGroupId = ref<string | null>(null);
const activeMode = ref<'group' | 'dm'>('group');
const conversationTab = ref<ConversationTab>('all');
const commandPaletteOpen = ref<boolean>(false);
const pinnedGroupIds = ref<Set<string>>(new Set());
const pinnedDmUids = ref<Set<string>>(new Set());
const mutedGroupIds = ref<Set<string>>(new Set());
const loadedGroupMuteKeys = new Set<string>();
const pinBusy = ref<boolean>(false);
const focusMessageId = ref<string | null>(null);
const replyToMessage = ref<Message | null>(null);
const browsingContext = ref<boolean>(false);
// `searchQuery` is the committed query currently displayed in the message
// pane. While the user is typing, SearchBox owns the dropdown query and this
// separate value keeps realtime/history loading from treating stale pane data
// as the new search results before Enter is pressed.
const searchQuery = ref<string>('');
const searchActive = ref<boolean>(false);
const pendingSearchQuery = ref<string>('');
const searchFilters = ref<SearchFilterOptions>(defaultSearchFilters());
const lastSearchSnapshot = ref<{ query: string; filters: SearchFilterOptions } | null>(null);
const effectiveActiveSearchQuery = computed<string>(() =>
  searchActive.value ? buildEffectiveSearchQuery(searchQuery.value, searchFilters.value) : '',
);
const lastSearchDisplayQuery = computed<string>(() =>
  lastSearchSnapshot.value
    ? buildEffectiveSearchQuery(lastSearchSnapshot.value.query, lastSearchSnapshot.value.filters)
    : '',
);
const activeRelevanceSearch = computed<boolean>(
  () => searchActive.value && isRelevanceSearch(searchFilters.value),
);
const activeSearchFallbackText = computed<string>(() => {
  const meta = searchMetadata.value;
  if (!meta?.fallbackReason) return '';
  if (meta.fallbackReason === 'provider_error' && meta.fallbackDetail) {
    return t(`viewer.searchFallbackDetail.${meta.fallbackDetail}`);
  }
  return t(`viewer.searchFallback.${meta.fallbackReason}`);
});
const errorMsg = ref<string>('');
const accountRailCollapsed = ref<boolean>(false);
const appShellRef = ref<HTMLElement | null>(null);
const {
  accountWidth,
  groupWidth,
  accountMin,
  accountMax,
  groupMin,
  groupMax,
  resizing: columnResizing,
  startResize: startColumnResize,
  moveResize: moveColumnResize,
  finishResize: finishColumnResize,
  resetWidth: resetColumnWidth,
  resizeWithKeyboard: resizeColumnWithKeyboard,
} = useViewerColumns(appShellRef, accountRailCollapsed);
const rescanTarget = ref<Account | null>(null);
const mobileNav = ref<'accounts' | 'groups' | null>(null);
const aiPanelOpen = ref<boolean>(false);
const aiPanelMounted = ref<boolean>(false);
let pendingSummarizeUnread: boolean = false;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let accountLoadGen: number = 0;
let pendingScopeReadyKey: string | null = null;
// Date lookups resolve before fetchWindow starts, so the message loader cannot discard them.
let dateJumpGeneration: number = 0;
watch(
  [activeAccountId, activeGroupId, focusMessageId, searchActive, searchQuery, pendingSearchQuery],
  () => {
    dateJumpGeneration++;
  },
  { flush: 'sync' },
);
const messageListRef = ref<InstanceType<typeof MessageList> | null>(null);
const topBarRef = ref<InstanceType<typeof TopBar> | null>(null);
const aiPanelRef = ref<InstanceType<typeof AiPanelComponent> | null>(null);
const composerRef = ref<InstanceType<typeof Composer> | null>(null);
watch(aiPanelRef, (panel) => {
  if (panel && pendingSummarizeUnread) {
    pendingSummarizeUnread = false;
    void panel.summarizeUnread();
  }
});
const translate = (key: string, params?: Record<string, unknown>): string =>
  params ? t(key, params) : t(key);

const toast = ref<{ message: string; isError: boolean } | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function showToast(message: string, isError = false): void {
  toast.value = { message, isError };
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = null;
    toastTimer = null;
  }, 2200);
}

const activeAccount = computed<Account | undefined>(() =>
  accounts.value.find((a) => a.accountId === activeAccountId.value),
);
const activeGroup = computed<Group | undefined>(() =>
  groups.value.find((g) => g.groupId === activeGroupId.value),
);

const { confirmDialog, openConfirmDialog, closeConfirmDialog, submitConfirmDialog } = useConfirmDialog({
  defaultConfirmLabel: () => t('common.confirm'),
  onError: (error) => showToast(localizedError(error), true),
});

const {
  selectionMode,
  selectedMessageIds,
  exportFormat,
  selectedMessages,
  refetchingSelectedLive,
  cancelSelection,
  toggleMessageSelection,
  selectLoadedMessages,
  exportSelectedMessages,
  refetchGroupMessagesLiveAction,
  onRefetchSelectedMessagesLive,
} = useMessageSelection({
  activeAccountId,
  activeGroupId,
  messages,
  setMessages,
  refreshQuotes,
  showToast,
  t: translate,
});

const {
  dmContacts,
  dmContactsLoading,
  dmContactsError,
  activeDmContact,
  dmMessages,
  dmMessagesLoading,
  dmMessagesError,
  dmNextMaxId,
  dmCanBackfill,
  dmSelfUid,
  dmSearchQuery,
  newDmModalOpen,
  blockedDmUids,
  publicDmBlocked,
  blockBusy,
  publicDmBusy,
  dmTarget,
  dmText,
  dmSending,
  dmError,
  loadDmContacts,
  selectDmContact,
  openDmForUser,
  openDmForMessageSender,
  openNewDmModal,
  closeNewDmModal,
  toggleDmBlock,
  onTogglePublicDmBlock,
  onDestroyAllPublicDms,
  openDmDialog,
  closeDmDialog,
  submitDmDialog,
  syncPinnedDmContact,
  resetDmAccountState,
  refreshActiveDmThread,
  loadMoreActiveDmThread,
  searchActiveDmThread,
  onActiveDmSent,
  refetchDmMessageLive,
  recallDmMessage,
  deleteDmMessage,
} = useDirectMessages({
  activeAccountId,
  activeMode,
  pinnedDmUids,
  closeMobileNav: () => {
    mobileNav.value = null;
  },
  showToast,
  openConfirmDialog,
  t: translate,
});

const {
  specialFollowUids,
  specialFollowUnreadByGroup,
  unreadSpecialFollows,
  unreadSpecialFollowTotal,
  browsingSpecialFollows,
  loadSpecialFollowSummary,
  loadGroupSpecialFollowUnread,
  onJumpSpecialFollow,
  resetSpecialFollowJump,
  clearBrowsingSpecialFollows,
} = useSpecialFollows({
  activeAccountId,
  activeGroupId,
  activeGroup,
  messages,
  browsingContext,
  resetMessages: reset,
  fetchFocusWindow: (accountId, groupId, focusId) =>
    fetchWindow(accountId, groupId, { focusMessageId: focusId }),
  revealUnread: (id) => messageListRef.value?.revealUnread(id) ?? false,
  setHint,
  formatNotFound: (id) => t('viewer.messageNotFound', { error: id }),
});

watch(
  [activeAccountId, activeGroupId, searchActive, effectiveActiveSearchQuery],
  () => {
    cancelSelection();
    closeContextMenu();
  },
  { flush: 'sync' },
);

// Confirmed sends get a bounded reconciliation path independent of WebSocket
// delivery. Local IDs never enter history cursors or message API requests.
watch(
  () => [
    activeAccountId.value,
    activeGroupId.value,
    searchActive.value,
    pendingSearchQuery.value,
    ...outbox.entries.map((entry) => entry.confirmedMessageId ?? ''),
  ],
  (_value, _old, onCleanup) => {
    const accountId: string | null = activeAccountId.value,
      groupId: string | null = activeGroupId.value;
    if (!accountId || !groupId || searchActive.value || pendingSearchQuery.value) return;
    const ids: string[] = outbox.entries
      .filter((e) => e.accountId === accountId && e.groupId === groupId)
      .flatMap((e) => (e.confirmedMessageId ? [e.confirmedMessageId] : []));
    if (!ids.length) return;
    let cancelled: boolean = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => {
      cancelled = true;
      clearTimeout(timer);
    });
    const delays: number[] = [1200, 2000, 4000, 8000, 16000, 30000];
    const synchronized = new Set<string>();
    async function reconcile(attempt: number) {
      const pendingKeys = ids
        .filter((messageId) => !synchronized.has(messageId))
        .map((messageId) => ({ accountId: accountId!, groupId: groupId!, messageId }));
      if (!pendingKeys.length || cancelled) return;
      try {
        const records: Message[] = await messagesByKeys(pendingKeys);
        if (cancelled) return;
        const exact: Message[] = records.filter(
          (m) =>
            m.accountId === accountId &&
            m.groupId === groupId &&
            ids.includes(String(m.messageId)),
        );
        if (exact.length) {
          // Do not advance the history cursor directly to the sent ID: that
          // could skip other participants' intervening messages.
          outbox.hydrate(exact);
          for (const row of exact) synchronized.add(String(row.messageId));
          void onLoadNewer(false);
        }
      } catch {
        /* The visible accepted message remains until synchronization. */
      }
      if (!cancelled && synchronized.size < ids.length && attempt + 1 < delays.length)
        timer = setTimeout(() => void reconcile(attempt + 1), delays[attempt + 1]);
    }
    timer = setTimeout(() => void reconcile(0), delays[0]);
  },
);

interface ContextMenuAction {
  id: string;
  label: string;
  disabled?: boolean;
  danger?: boolean;
  action: () => void | Promise<void>;
}

const QUICK_REACTION_PRESETS: Array<{ emoji: string; value: string }> = [
  { emoji: '👍', value: '赞' },
  { emoji: '😄', value: '哈哈' },
  { emoji: '❤️', value: '心' },
  { emoji: '🐶', value: 'doge' },
  { emoji: '🍉', value: '吃瓜' },
  { emoji: '😭', value: '泪' },
];

const contextMenu = ref<{
  x: number;
  y: number;
  items: ContextMenuAction[];
  reactions?: ContextMenuReaction[];
  onReact?: (value: string, cancel: boolean) => void | Promise<void>;
} | null>(null);

const readPosition: ReturnType<typeof useGroupReading> = useGroupReading({
  activeGroup,
  groups,
  initialLoading,
  messages,
  readingSearch: () =>
    Boolean(
      searchActive.value ||
        pendingSearchQuery.value ||
        focusMessageId.value ||
        browsingSpecialFollows.value,
    ),
  reveal: (id) => messageListRef.value?.revealUnread(id) ?? false,
  loadContext: (accountId, groupId, id) => {
    reset();
    browsingContext.value = true;
    return fetchWindow(accountId, groupId, { focusMessageId: id });
  },
  report: (error) => setHint(localizedError(error)),
});

const topbarTitle = computed<string>(() => {
  if (activeMode.value === 'dm' && activeDmContact.value) {
    return activeDmContact.value.screenName || activeDmContact.value.uid;
  }
  return activeGroup.value?.name ?? t('viewer.selectGroup');
});

const activeConversationAvatarUrl = computed<string | null>(() => {
  if (!activeAccountId.value) return null;
  if (activeMode.value === 'dm') {
    const raw = activeDmContact.value?.avatarUrl;
    return raw ? proxiedAvatarUrl(activeAccountId.value, raw) : null;
  }
  const raw = activeGroup.value?.avatarUrl;
  return raw ? proxiedAvatarUrl(activeAccountId.value, raw) : null;
});
const topbarMeta = computed<string>(() => {
  const acc: Account | undefined = activeAccount.value;
  if (!acc) return '';
  if (activeMode.value === 'dm' && activeDmContact.value) {
    const countText =
      activeDmContact.value.messageCount !== undefined
        ? ` · ${t('viewer.dmCountMeta', { count: activeDmContact.value.messageCount })}`
        : '';
    return `${acc.screenName ?? acc.label ?? acc.accountId} · UID ${activeDmContact.value.uid}${countText}`;
  }
  const grp: Group | undefined = activeGroup.value;
  if (!grp) return '';
  return `${acc.screenName ?? acc.label ?? acc.accountId} · ${t('viewer.messageCount', { count: grp.messageCount ?? 0 })}`;
});

function syncToUrl(): void {
  syncUrlToState(activeAccountId.value, activeGroupId.value, focusMessageId.value);
}

async function loadMessages(options: { focusSearch?: SearchResult['search'] } = {}): Promise<void> {
  const accountId: string | null = activeAccountId.value;
  const groupId: string | null = activeGroupId.value;
  if (!accountId || !groupId) return;
  resetSpecialFollowJump();
  browsingContext.value = Boolean(focusMessageId.value || searchActive.value);
  await fetchWindow(accountId, groupId, {
    focusMessageId: focusMessageId.value,
    searchQuery: searchActive.value ? effectiveActiveSearchQuery.value : '',
    searchOptions: searchActive.value ? searchFilters.value : null,
    ...options,
  });
}

function readPinnedStorage(kind: ConversationPinTargetType, accountId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`weibogroup-pinned-${kind}:${accountId}`);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
  } catch {
    return new Set();
  }
}

function writePinnedStorage(kind: ConversationPinTargetType, accountId: string, ids: Set<string>): void {
  try {
    localStorage.setItem(`weibogroup-pinned-${kind}:${accountId}`, JSON.stringify([...ids]));
  } catch {
    /* ignore storage quota errors */
  }
}

function syncPinnedFromStorage(accountId: string): void {
  pinnedGroupIds.value = readPinnedStorage('group', accountId);
  pinnedDmUids.value = readPinnedStorage('dm', accountId);
}

async function refreshGroupNotificationSetting(accountId: string, groupId: string): Promise<void> {
  const key = `${accountId}:${groupId}`;
  loadedGroupMuteKeys.add(key);
  try {
    const res = await getGroupNotificationSetting(accountId, groupId);
    if (activeAccountId.value !== accountId) return;
    const next = new Set(mutedGroupIds.value);
    if (res.muted) next.add(groupId);
    else next.delete(groupId);
    mutedGroupIds.value = next;
    if (contextMenu.value) {
      contextMenu.value = {
        ...contextMenu.value,
        items: contextMenu.value.items.map((item) =>
          item.id === `toggle-mute-group:${groupId}`
            ? { ...item, label: res.muted ? t('viewer.unmuteGroup') : t('viewer.muteGroup') }
            : item,
        ),
      };
    }
  } catch {
    loadedGroupMuteKeys.delete(key);
  }
}

async function toggleGroupMute(group: Group): Promise<void> {
  const accountId = activeAccountId.value;
  if (!accountId) return;
  const nextMuted = !mutedGroupIds.value.has(group.groupId);
  try {
    const res = await setGroupNotificationSetting(accountId, group.groupId, nextMuted);
    if (activeAccountId.value !== accountId) return;
    loadedGroupMuteKeys.add(`${accountId}:${group.groupId}`);
    const next = new Set(mutedGroupIds.value);
    if (res.muted) next.add(group.groupId);
    else next.delete(group.groupId);
    mutedGroupIds.value = next;
    showToast(t(res.muted ? 'viewer.groupMuted' : 'viewer.groupUnmuted'));
  } catch (error: unknown) {
    showToast(t('viewer.groupMuteFailed', { error: localizedError(error) }), true);
  }
}

async function togglePinConversation(targetType: ConversationPinTargetType, targetId: string): Promise<void> {
  const accountId = activeAccountId.value;
  if (!accountId || pinBusy.value) return;
  const currentlyPinned =
    targetType === 'group' ? pinnedGroupIds.value.has(targetId) : pinnedDmUids.value.has(targetId);
  const nextPinned = !currentlyPinned;
  pinBusy.value = true;
  try {
    const res = await setConversationPin(accountId, targetType, targetId, nextPinned);
    if (activeAccountId.value !== accountId) return;
    if (targetType === 'group') {
      const next = new Set(pinnedGroupIds.value);
      if (res.pinned) next.add(targetId);
      else next.delete(targetId);
      pinnedGroupIds.value = next;
      writePinnedStorage('group', accountId, next);
    } else {
      const next = new Set(pinnedDmUids.value);
      if (res.pinned) next.add(targetId);
      else next.delete(targetId);
      pinnedDmUids.value = next;
      writePinnedStorage('dm', accountId, next);
      syncPinnedDmContact(targetId, res.pinned);
    }
    showToast(t(res.pinned ? 'viewer.conversationPinned' : 'viewer.conversationUnpinned'));
  } catch (error: unknown) {
    showToast(t('viewer.pinConversationFailed', { error: localizedError(error) }), true);
  } finally {
    pinBusy.value = false;
  }
}

async function refreshAccounts(): Promise<void> {
  await loadAccounts();
  if (!activeAccountId.value && accounts.value[0]) activeAccountId.value = accounts.value[0].accountId;
  if (activeAccountId.value) {
    syncPinnedFromStorage(activeAccountId.value);
    await loadGroups(activeAccountId.value);
    if (!activeGroupId.value || !groups.value.some((g) => g.groupId === activeGroupId.value)) {
      activeGroupId.value = groups.value[0]?.groupId ?? null;
    }
    if (activeGroupId.value) {
      void refreshGroupNotificationSetting(activeAccountId.value, activeGroupId.value);
    }
    void loadDmContacts(activeAccountId.value);
  }
  syncToUrl();
}

function clearSearchState(clearInput = true): void {
  searchActive.value = false;
  searchQuery.value = '';
  pendingSearchQuery.value = '';
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  if (clearInput) topBarRef.value?.clearSearch();
}

function openAdminExportForCurrentGroup(): void {
  if (!activeAccountId.value || !activeGroupId.value) return;
  const params = new URLSearchParams({
    accountId: activeAccountId.value,
    groupId: activeGroupId.value,
  });
  window.location.href = `/admin/export?${params}`;
}

async function selectAccount(accountId: string): Promise<void> {
  const gen: number = ++accountLoadGen;
  resetDmAccountState();
  activeAccountId.value = accountId;
  activeGroupId.value = null;
  activeMode.value = 'group';
  mutedGroupIds.value = new Set();
  loadedGroupMuteKeys.clear();
  syncPinnedFromStorage(accountId);
  lastSearchSnapshot.value = null;
  searchFilters.value = defaultSearchFilters();
  clearSearchState();
  reset();
  await loadGroups(accountId);
  if (gen !== accountLoadGen) return; // a newer selectAccount call already ran
  const nextGroupId: string | null = groups.value[0]?.groupId ?? null;
  pendingScopeReadyKey = nextGroupId ? `${accountId}:${nextGroupId}` : null;
  activeGroupId.value = nextGroupId;
  syncToUrl();
  if (nextGroupId) {
    void refreshGroupNotificationSetting(accountId, nextGroupId);
  }
  void loadDmContacts(accountId);
  await loadMessages();
  if (window.matchMedia('(max-width: 960px)').matches) {
    mobileNav.value = 'groups';
  }
}

async function selectGroup(groupId: string): Promise<void> {
  activeMode.value = 'group';
  activeDmContact.value = null;
  if (activeAccountId.value && activeGroupId.value !== groupId) {
    pendingScopeReadyKey = `${activeAccountId.value}:${groupId}`;
  }
  activeGroupId.value = groupId;
  lastSearchSnapshot.value = null;
  clearSearchState();
  reset();
  focusMessageId.value = null;
  syncToUrl();
  mobileNav.value = null;
  if (activeAccountId.value && !loadedGroupMuteKeys.has(`${activeAccountId.value}:${groupId}`)) {
    void refreshGroupNotificationSetting(activeAccountId.value, groupId);
  }
  await loadMessages();
}

async function onReturnToLatest(): Promise<void> {
  if (!activeAccountId.value || !activeGroupId.value) return;
  lastSearchSnapshot.value = null;
  focusMessageId.value = null;
  browsingContext.value = false;
  syncToUrl();
  reset();
  messageListRef.value?.stickToBottom();
  await loadMessages();
}

async function onSetTracked(groupId: string, tracked: boolean): Promise<void> {
  if (!activeAccountId.value) return;
  await setTracked(activeAccountId.value, groupId, tracked);
  const savedGroupId: string | null = activeGroupId.value;
  await refreshAccounts();
  // refreshAccounts may reassign activeGroupId if the group was removed;
  // restore the original selection when the group is still present.
  if (savedGroupId && groups.value.some((g) => g.groupId === savedGroupId)) {
    activeGroupId.value = savedGroupId;
  }
  await loadMessages();
}

async function onReorderGroups(groupIds: string[]): Promise<void> {
  const accountId: string | null = activeAccountId.value;
  if (!accountId) return;
  const selectedGroupId: string | null = activeGroupId.value;
  try {
    await reorderGroups(accountId, groupIds);
    if (selectedGroupId && groups.value.some((group) => group.groupId === selectedGroupId)) {
      activeGroupId.value = selectedGroupId;
    }
    syncToUrl();
  } catch (error: unknown) {
    setHint(t('viewer.groupOrderFailed', { error: localizedError(error) }));
  }
}

async function onReorderAccounts(accountIds: string[]): Promise<void> {
  try {
    await reorderAccounts(accountIds);
    syncToUrl();
  } catch (error: unknown) {
    setHint(t('viewer.accountOrderFailed', { error: localizedError(error) }));
  }
}

async function onLoadOlder(): Promise<void> {
  const accountId: string | null = activeAccountId.value;
  const groupId: string | null = activeGroupId.value;
  if (!accountId) return;
  if (!groupId && !(searchActive.value && searchFilters.value.scope === 'account')) return;
  await loadOlder(accountId, groupId ?? '');
}

async function onLoadNewer(forceBottom = false): Promise<void> {
  const accountId: string | null = activeAccountId.value;
  const groupId: string | null = activeGroupId.value;
  if (!accountId || !groupId || searchActive.value || pendingSearchQuery.value) return;
  if (forceBottom) messageListRef.value?.stickToBottom();
  await loadNewer(accountId, groupId);
  if (forceBottom && !liveUpdates.value) await loadGroups(accountId);
}

async function onViewInContext(message: Message): Promise<void> {
  clearSearchState();
  activeAccountId.value = message.accountId;
  activeGroupId.value = message.groupId;
  focusMessageId.value = String(message.messageId);
  reset();
  syncToUrl();
  await loadMessages();
}

async function onAnchorClick(message: Message): Promise<void> {
  if (messageListRef.value?.focusMessageElement(String(message.messageId))) {
    return;
  }
  const accountChanged: boolean = message.accountId !== activeAccountId.value;
  const scopeChanged: boolean = accountChanged || message.groupId !== activeGroupId.value;
  if (scopeChanged) {
    pendingScopeReadyKey = `${message.accountId}:${message.groupId}`;
  }
  const gen: number = accountChanged ? ++accountLoadGen : accountLoadGen;
  activeAccountId.value = message.accountId;
  activeGroupId.value = message.groupId;
  focusMessageId.value = String(message.messageId);
  reset();
  syncToUrl();
  if (accountChanged) {
    await refreshAccounts();
    if (gen !== accountLoadGen) return;
    activeGroupId.value = message.groupId;
  }
  await loadMessages();
}

async function onNavigateSearch(
  result: SearchResult,
  snapshot?: { query: string; filters: SearchFilterOptions },
): Promise<void> {
  // Search-box navigation should load the selected message's context window;
  // retaining a `from:`/Boolean query would issue a fresh search page instead
  // and could leave an older result outside the loaded window.
  if (snapshot && buildEffectiveSearchQuery(snapshot.query, snapshot.filters)) {
    lastSearchSnapshot.value = { query: snapshot.query, filters: { ...snapshot.filters } };
  }
  clearSearchState(false);
  const accountChanged: boolean = result.accountId !== activeAccountId.value;
  const scopeChanged: boolean = accountChanged || result.groupId !== activeGroupId.value;
  if (scopeChanged) {
    pendingScopeReadyKey = `${result.accountId}:${result.groupId}`;
  }
  const gen: number = accountChanged ? ++accountLoadGen : accountLoadGen;
  activeAccountId.value = result.accountId;
  activeGroupId.value = result.groupId;
  focusMessageId.value = String(result.messageId);
  reset();
  syncToUrl();
  if (accountChanged) {
    await refreshAccounts();
    if (gen !== accountLoadGen) return;
    // Restore the intended group: refreshAccounts may have overwritten it if the group
    // wasn't found in the freshly-loaded list (e.g. cross-account search result)
    activeGroupId.value = result.groupId;
  }
  await loadMessages({ focusSearch: result.search });
}

function onSearchQueryChange(q: string): void {
  const trimmed: string = q.trim();
  if (trimmed) {
    // Typing only drives the SearchBox dropdown. The potentially expensive
    // full message page is loaded by onSearchQuerySubmit after Enter.
    pendingSearchQuery.value = q;
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    return;
  }

  pendingSearchQuery.value = '';
  if (!searchActive.value) return;
  searchQuery.value = '';
  if (buildEffectiveSearchQuery('', searchFilters.value)) return;
  searchActive.value = false;
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    reset();
    try {
      await loadMessages();
    } catch (error: unknown) {
      setHint(localizedError(error));
    }
  }, 250);
}

async function onSearchQueryClear(): Promise<void> {
  pendingSearchQuery.value = '';
  lastSearchSnapshot.value = null;
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  if (!searchActive.value) {
    searchQuery.value = '';
    return;
  }
  searchActive.value = false;
  searchQuery.value = '';
  reset();
  messageListRef.value?.stickToBottom();
  try {
    await loadMessages();
  } catch (error: unknown) {
    setHint(localizedError(error));
  }
}

async function onExitSearch(): Promise<void> {
  searchFilters.value = defaultSearchFilters();
  topBarRef.value?.clearSearch();
  await onSearchQueryClear();
}

async function onSearchQuerySubmit(q: string, filters?: SearchFilterOptions): Promise<void> {
  const nextFilters = filters ? { ...filters } : { ...searchFilters.value };
  if (nextFilters.from && nextFilters.to && nextFilters.to < nextFilters.from) {
    setHint(t('admin.ui.dateRangeInvalid'), 4000);
    return;
  }
  const effectiveQ = buildEffectiveSearchQuery(q, nextFilters);
  if (!effectiveQ) return;
  const validation = validateSearchQuery(effectiveQ);
  if (!validation.valid) {
    setHint(formatSearchSyntaxError(validation.error, t), 4000);
    return;
  }
  searchFilters.value = nextFilters;
  pendingSearchQuery.value = '';
  lastSearchSnapshot.value = null;
  searchQuery.value = q.trim();
  searchActive.value = true;
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  if (focusMessageId.value) {
    focusMessageId.value = null;
    syncToUrl();
  }
  reset();
  if (!isRelevanceSearch(nextFilters)) {
    messageListRef.value?.stickToBottom();
  }
  try {
    await loadMessages();
  } catch (error: unknown) {
    setHint(localizedError(error), 0);
  }
}

async function onLoadMoreSearch(): Promise<void> {
  if (!activeAccountId.value) return;
  await loadMoreSearch(activeAccountId.value, activeGroupId.value);
}

function updateActiveSearchFilters(patch: Partial<SearchFilterOptions>): void {
  const next: SearchFilterOptions = { ...searchFilters.value, ...patch };
  searchFilters.value = next;
  if (!searchActive.value) return;
  if (!buildEffectiveSearchQuery(searchQuery.value, next)) {
    void onExitSearch();
    return;
  }
  void onSearchQuerySubmit(searchQuery.value, next);
}

function onReturnToSearchResults(): void {
  const snap = lastSearchSnapshot.value;
  if (!snap) return;
  lastSearchSnapshot.value = null;
  topBarRef.value?.setSearchQuery(snap.query, true, snap.filters);
}

function onCommandPaletteSearch(q: string): void {
  activeMode.value = 'group';
  void nextTick(() => {
    topBarRef.value?.setSearchQuery(q, true);
  });
}

async function onJumpToDate(date: string): Promise<void> {
  const generation: number = ++dateJumpGeneration;
  const accountId: string | null = activeAccountId.value;
  const groupId: string | null = activeGroupId.value;
  if (!accountId || !groupId) return;

  const match: RegExpMatchArray | null = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    setHint(t('viewer.invalidDate'));
    return;
  }
  const year: number = Number(match[1]);
  const monthIndex: number = Number(match[2]) - 1;
  const day: number = Number(match[3]);
  const normalizedDate: string = `${year.toString().padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const params: URLSearchParams = new URLSearchParams({
    accountId,
    groupId,
    from: normalizedDate,
    to: normalizedDate,
  });
  let messageId: string | null;
  try {
    messageId = await jumpToMessage(params);
  } catch (error: unknown) {
    if (generation !== dateJumpGeneration) return;
    setHint(
      t('viewer.jumpFailed', {
        error: localizedError(error),
      }),
    );
    return;
  }
  if (generation !== dateJumpGeneration) return;
  if (!messageId) {
    setHint(t('viewer.noMessagesOnDate'));
    return;
  }
  focusMessageId.value = messageId;
  syncToUrl();
  reset();
  await loadMessages();
}

async function onJumpToMessageId(messageId: string): Promise<void> {
  const accountId: string | null = activeAccountId.value;
  const groupId: string | null = activeGroupId.value;
  if (!accountId || !groupId) return;
  if (!/^\d+$/u.test(messageId)) {
    setHint(t('viewer.invalidMessageId'));
    return;
  }
  clearSearchState();
  focusMessageId.value = messageId;
  syncToUrl();
  reset();
  messageListRef.value?.stickToBottom();
  try {
    await loadMessages();
  } catch (error: unknown) {
    focusMessageId.value = null;
    syncToUrl();
    setHint(t('viewer.messageNotFound', { error: localizedError(error) }));
    try {
      await loadMessages();
    } catch {
      /* best-effort fallback */
    }
  }
}

function onFocusConsumed(): void {
  focusMessageId.value = null;
  syncToUrl();
}

async function copyText(text: string): Promise<void> {
  try {
    await copyToClipboard(text);
    showToast(t('viewer.copied'));
  } catch {
    showToast(t('viewer.copyFailed'), true);
  }
}

function openContextMenu(
  event: MouseEvent,
  items: ContextMenuAction[],
  reactions?: ContextMenuReaction[],
  onReact?: (value: string, cancel: boolean) => void | Promise<void>,
): void {
  contextMenu.value = { x: event.clientX, y: event.clientY, items, reactions, onReact };
}

function closeContextMenu(): void {
  contextMenu.value = null;
}

function onContextMenuReact(value: string, cancel: boolean): void {
  const handler = contextMenu.value?.onReact;
  closeContextMenu();
  if (!handler) return;
  Promise.resolve(handler(value, cancel)).catch((error) => {
    setHint(localizedError(error));
  });
}

function onContextMenuSelect(id: string): void {
  const menu: typeof contextMenu.value = contextMenu.value;
  const item:
    | {
        id: string;
        label: string;
        disabled?: boolean | undefined;
        danger?: boolean | undefined;
        action: () => void | Promise<void>;
      }
    | undefined = menu?.items.find((candidate) => candidate.id === id);
  closeContextMenu();
  if (!item || item.disabled) return;
  Promise.resolve(item.action()).catch((error) => {
    setHint(localizedError(error));
  });
}

function onGroupContextMenu(event: MouseEvent, group: Group): void {
  const tracked: boolean = Boolean(Number(group.tracked));
  const pinned: boolean = pinnedGroupIds.value.has(group.groupId);
  const muted: boolean = mutedGroupIds.value.has(group.groupId);
  const items: ContextMenuAction[] = [
    { id: 'open-group', label: t('viewer.openGroup'), action: () => selectGroup(group.groupId) },
  ];
  if (group.unreadCount && group.unreadCount > 0) {
    items.push({
      id: 'mark-group-read',
      label: t('viewer.markGroupRead'),
      action: () => onMarkGroupAllRead(group),
    });
  }
  items.push(
    {
      id: `toggle-pin-group:${group.groupId}`,
      label: pinned ? t('viewer.unpinConversation') : t('viewer.pinConversation'),
      action: () => togglePinConversation('group', group.groupId),
    },
    {
      id: `toggle-mute-group:${group.groupId}`,
      label: muted ? t('viewer.unmuteGroup') : t('viewer.muteGroup'),
      action: () => toggleGroupMute(group),
    },
    {
      id: 'toggle-tracked',
      label: tracked ? t('viewer.stopTracking') : t('viewer.startTracking'),
      action: () => onSetTracked(group.groupId, !tracked),
    },
    { id: 'copy-group-name', label: t('viewer.copyGroupName'), action: () => copyText(group.name) },
    { id: 'copy-group-id', label: t('viewer.copyGroupId'), action: () => copyText(group.groupId) },
  );
  openContextMenu(event, items);
  if (activeAccountId.value && !loadedGroupMuteKeys.has(`${activeAccountId.value}:${group.groupId}`)) {
    void refreshGroupNotificationSetting(activeAccountId.value, group.groupId);
  }
}

function onDmContactContextMenu(event: MouseEvent, contact: DirectMessageContact): void {
  const pinned: boolean = Boolean(contact.pinned || pinnedDmUids.value.has(contact.uid));
  const blocked: boolean = Boolean(contact.blocked || blockedDmUids.value.has(contact.uid));
  const items: ContextMenuAction[] = [
    {
      id: `toggle-pin-dm:${contact.uid}`,
      label: pinned ? t('viewer.unpinConversation') : t('viewer.pinConversation'),
      action: () => togglePinConversation('dm', contact.uid),
    },
    {
      id: `toggle-block-dm:${contact.uid}`,
      label: blocked ? t('viewer.dmUnblockUser') : t('viewer.dmBlockUser'),
      danger: !blocked,
      action: () => toggleDmBlock(contact),
    },
    {
      id: 'copy-dm-uid',
      label: t('viewer.copySenderId'),
      action: () => copyText(contact.uid),
    },
  ];
  openContextMenu(event, items);
}

function onDmMessageContextMenu(event: MouseEvent, msg: DirectMessageItem, outgoing: boolean): void {
  const accountId = activeAccountId.value;
  if (!accountId) return;
  const msgId = String(msg.messageId);
  const isNumericId = /^\d+$/u.test(msgId);
  const items: ContextMenuAction[] = [];
  if (isNumericId) {
    items.push({
      id: 'refetch-dm-live',
      label: t('viewer.refetchMessageLive'),
      action: () => refetchDmMessageLive(accountId, msgId),
    });
  }
  if (outgoing && !msg.isRecalled && isNumericId) {
    items.push({
      id: 'recall-dm-message',
      label: t('viewer.dmRecallMessage'),
      danger: true,
      action: () => recallDmMessage(accountId, msgId),
    });
  }
  if (isNumericId) {
    items.push({
      id: 'delete-dm-message',
      label: t('viewer.dmDeleteMessage'),
      danger: true,
      action: () => deleteDmMessage(accountId, msgId),
    });
  }
  items.push(
    {
      id: 'copy-dm-text',
      label: t('viewer.copyMessageText'),
      disabled: !msg.content,
      action: () => copyText(msg.content ?? ''),
    },
    {
      id: 'copy-dm-id',
      label: t('viewer.copyMessageId'),
      action: () => copyText(msgId),
    },
  );
  openContextMenu(event, items);
}

async function replyToTargetMessage(message: Message): Promise<void> {
  const accountId: string = message.accountId;
  const groupId: string = message.groupId;
  const sameScope = (): boolean =>
    activeAccountId.value === accountId && activeGroupId.value === groupId && activeMode.value === 'group';
  let replyTarget: Message = message;
  const hasRawContent: boolean = typeof message.rawJson?.content === 'string';
  if (message.quote && !hasRawContent) {
    try {
      const params: URLSearchParams = new URLSearchParams({
        accountId,
        groupId,
        messageId: String(message.messageId),
        before: '0',
        after: '0',
        raw: '1',
      });
      const context: Message[] = await messageContext(params);
      const fetched: Message | undefined = context.find(
        (candidate) => String(candidate.messageId) === String(message.messageId),
      );
      if (fetched) replyTarget = { ...message, ...fetched };
    } catch {
      // Keep the already-rendered message usable if the raw context fetch fails.
    }
    if (!sameScope()) return;
  }
  if (!sameScope()) return;
  replyToMessage.value = replyTarget;
  await nextTick();
  if (sameScope()) composerRef.value?.focus();
}

async function sendQuickReaction(message: Message, value: string, cancel: boolean): Promise<void> {
  try {
    await sendMessageAttitude(
      message.accountId,
      message.groupId,
      String(message.messageId),
      value,
      cancel ? 2 : 1,
    );
    const emoji: string = QUICK_REACTION_PRESETS.find((r) => r.value === value)?.emoji ?? value;
    showToast(t(cancel ? 'viewer.reactionCanceled' : 'viewer.reactionSent', { emoji }));
  } catch (error: unknown) {
    showToast(t('viewer.reactionFailed', { error: localizedError(error) }), true);
  }
}

async function quickBlockInGroup(
  groupId: string,
  matchType: MessageFilterMatchType,
  rawPattern: string,
  note: string,
  successMsg: string,
): Promise<void> {
  const pattern = rawPattern.trim();
  if (!pattern || /[\r\n\0]/.test(pattern)) {
    showToast(t('viewer.quickBlockInvalidPattern'), true);
    return;
  }
  if (Array.from(pattern).length > 200) {
    showToast(t('viewer.quickBlockTooLong'), true);
    return;
  }
  try {
    const current = await getMessageFilterSettings();
    const norm = matchType === 'keyword' || matchType === 'sender_name' ? pattern.toLowerCase() : pattern;
    const rulePat = (r: { matchType: MessageFilterMatchType; pattern: string }) =>
      r.matchType === 'keyword' || r.matchType === 'sender_name' ? r.pattern.trim().toLowerCase() : r.pattern.trim();
    const alreadyCoversGroup = current.rules.some(
      (r) =>
        r.enabled &&
        r.matchType === matchType &&
        !r.systemOnly &&
        rulePat(r) === norm &&
        (!r.groupIds?.length || r.groupIds.includes(groupId)),
    );
    if (alreadyCoversGroup) {
      showToast(t('viewer.quickBlockAlreadyExists'));
      return;
    }
    let updated = false;
    const nextRules = current.rules.map((r) => {
      const sameExactScope =
        r.matchType === matchType &&
        !r.systemOnly &&
        rulePat(r) === norm &&
        r.groupIds?.length === 1 &&
        r.groupIds[0] === groupId;
      if (sameExactScope && !r.enabled) {
        updated = true;
        return { ...r, enabled: true };
      }
      return r;
    });
    if (!updated) {
      nextRules.push({
        id: '',
        enabled: true,
        matchType,
        pattern,
        systemOnly: false,
        groupIds: [groupId],
        note: note.slice(0, 120),
      });
    }
    await updateMessageFilterSettings({ rules: nextRules });
    showToast(successMsg);
    if (!searchActive.value) {
      reset();
      await loadMessages();
    }
  } catch (error: unknown) {
    showToast(t('viewer.quickBlockFailed', { error: localizedError(error) }), true);
  }
}

function quickBlockKeywordPrompt(message: Message, selectedText: string): void {
  const suggestion = (selectedText.trim() || message.content || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  const entered = window.prompt(t('viewer.quickBlockKeywordPrompt'), suggestion);
  if (entered === null) return;
  const kw = entered.trim();
  if (!kw) return;
  const grpName = activeGroup.value?.name || message.groupId;
  void quickBlockInGroup(
    message.groupId,
    'keyword',
    kw,
    t('viewer.quickBlockGroupNote', { group: grpName }),
    t('viewer.quickBlockKeywordDone', { keyword: kw }),
  );
}

function onMessageContextMenu(event: MouseEvent, message: Message): void {
  if (message.delivery) return;
  const items: ContextMenuAction[] = [];
  items.push({
    id: 'select-message',
    label: selectionMode.value
      ? t(
          selectedMessageIds.value.has(String(message.messageId))
            ? 'viewer.deselectMessage'
            : 'viewer.selectMessage',
        )
      : t('viewer.multiSelectMessages'),
    action: () => toggleMessageSelection(message),
  });
  if (selectionMode.value) {
    for (const format of ['csv', 'json', 'txt', 'md'] as const) {
      items.push({
        id: `export-selected-${format}`,
        label: t('viewer.exportSelectedFormat', { format: format.toUpperCase() }),
        disabled: !selectedMessages.value.length,
        action: () => exportSelectedMessages(format),
      });
    }
  }
  // Selection must be captured now: clicking a menu item collapses it.
  // The copy uses the raw selection (trim only gates whether the item shows).
  const selection: Selection | null = window.getSelection();
  const selectedText: string = selection ? selection.toString() : '';
  if (selectedText.trim()) {
    items.push({
      id: 'copy-selected-text',
      label: t('viewer.copySelectedText'),
      action: () => copyText(selectedText),
    });
  }
  items.push(
    {
      id: 'view-in-context',
      label: t('viewer.viewInContext'),
      action: () => onViewInContext(message),
    },
    {
      id: 'reply-to-message',
      label: t('viewer.replyToMessage'),
      action: () => replyToTargetMessage(message),
    },
  );
  const senderName: string | undefined = message.senderName?.trim();
  const inComposerGroup = (): boolean =>
    message.accountId === activeAccountId.value && message.groupId === activeGroupId.value;
  if (senderName && message.senderUid && inComposerGroup()) {
    items.push({
      id: 'mention-sender',
      label: t('viewer.mentionSender', { member: `@${senderName}` }),
      action: () => {
        if (inComposerGroup()) composerRef.value?.mentionSender(senderName);
      },
    });
  }
  if (message.senderUid && message.accountId && message.senderUid !== activeAccount.value?.uid) {
    items.push({
      id: 'send-dm',
      label: t('viewer.sendDirectMessage'),
      action: () => openDmDialog(message),
    });
  }
  if (message.senderUid && !message.isSystem) {
    const profileUid = message.senderUid;
    items.push({
      id: 'view-user-profile',
      label: t('viewer.viewUserProfile'),
      action: () => {
        window.open(`https://weibo.com/u/${encodeURIComponent(profileUid)}`, '_blank', 'noopener,noreferrer');
      },
    });
  }
  if (activeAccount.value?.uid && message.senderUid === activeAccount.value.uid && !message.isRecalled) {
    items.push({
      id: 'recall-message',
      label: t('viewer.recallMessage'),
      danger: true,
      action: async () => {
        try {
          await recallMessage(message.accountId, message.groupId, String(message.messageId));
          setHint(t('viewer.recallSuccess'));
          await onLoadNewer(false);
        } catch (error: unknown) {
          setHint(t('viewer.recallFailed', { error: localizedError(error) }));
        }
      },
    });
  }
  if (/^\d+$/u.test(String(message.messageId))) {
    items.push({
      id: 'refetch-message-live',
      label: t('viewer.refetchMessageLive'),
      action: () =>
        refetchGroupMessagesLiveAction(message.accountId, message.groupId, [String(message.messageId)]),
    });
  }
  if (message.quote?.messageId && /^\d+$/u.test(String(message.quote.messageId))) {
    const quotedId = String(message.quote.messageId);
    items.push({
      id: 'refetch-quoted-message',
      label: t('viewer.refetchQuotedMessage'),
      action: () => refetchGroupMessagesLiveAction(message.accountId, message.groupId, [quotedId]),
    });
  }
  items.push(
    {
      id: 'copy-message-text',
      label: t('viewer.copyMessageText'),
      disabled: !message.content,
      action: () => copyText(message.content ?? ''),
    },
    {
      id: 'copy-message-id',
      label: t('viewer.copyMessageId'),
      action: () => copyText(String(message.messageId)),
    },
    {
      id: 'copy-sender-id',
      label: t('viewer.copySenderId'),
      disabled: !message.senderUid,
      action: () => copyText(message.senderUid ?? ''),
    },
    {
      id: 'copy-message-link',
      label: t('viewer.copyMessageLink'),
      action: () => copyText(buildMessageUrl(message.accountId, message.groupId, message.messageId)),
    },
  );
  if (message.groupId) {
    if (!message.isSystem && (message.senderUid || senderName)) {
      const targetMatchType: MessageFilterMatchType = message.senderUid ? 'sender_uid' : 'sender_name';
      const targetPattern = message.senderUid || senderName || '';
      const displaySender = senderName || targetPattern;
      const grpName = activeGroup.value?.name || message.groupId;
      items.push({
        id: 'quick-block-sender',
        label: t('viewer.quickBlockSenderInGroup'),
        danger: true,
        action: () =>
          void quickBlockInGroup(
            message.groupId,
            targetMatchType,
            targetPattern,
            t('viewer.quickBlockSenderNote', { sender: displaySender, group: grpName }),
            t('viewer.quickBlockSenderDone', { sender: displaySender }),
          ),
      });
    }
    items.push({
      id: 'quick-block-keyword',
      label: t('viewer.quickBlockKeywordInGroup'),
      action: () => quickBlockKeywordPrompt(message, selectedText),
    });
  }
  const canReact: boolean = !message.isRecalled && !message.isSystem;
  const reactions: ContextMenuReaction[] | undefined = canReact
    ? QUICK_REACTION_PRESETS.map((preset) => ({
        emoji: preset.emoji,
        value: preset.value,
        label: t('viewer.reactionHint', { label: `${preset.emoji} ${preset.value}` }),
      }))
    : undefined;
  const onReact = canReact
    ? (value: string, cancel: boolean): Promise<void> => sendQuickReaction(message, value, cancel)
    : undefined;
  openContextMenu(event, items, reactions, onReact);
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag: string = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function openRescanModal(account?: Account | null): void {
  const target = account ?? activeAccount.value;
  if (!target) return;
  rescanTarget.value = target;
  mobileNav.value = null;
}

function closeRescanModal(): void {
  rescanTarget.value = null;
}

async function onRescanAdded(): Promise<void> {
  rescanTarget.value = null;
  await refreshAccounts();
  showToast(t('viewer.rescanSuccess'));
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (rescanTarget.value) {
      return;
    }
    if (contextMenu.value) {
      closeContextMenu();
      return;
    }
    if (confirmDialog.value) {
      closeConfirmDialog();
      return;
    }
    if (dmTarget.value) {
      closeDmDialog();
      return;
    }
    if (newDmModalOpen.value) {
      closeNewDmModal();
      return;
    }
    if (commandPaletteOpen.value) {
      commandPaletteOpen.value = false;
      return;
    }
    if (aiPanelOpen.value) {
      aiPanelOpen.value = false;
      return;
    }
    if (selectionMode.value && !isTypingTarget(event.target)) {
      cancelSelection();
      return;
    }
    closeLightbox();
    mobileNav.value = null;
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    commandPaletteOpen.value = !commandPaletteOpen.value;
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    if (isTypingTarget(event.target)) return;
    event.preventDefault();
    topBarRef.value?.focusSearch(true);
    return;
  }
  if (
    event.key === '/' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    activeMode.value === 'group' &&
    !commandPaletteOpen.value &&
    !dmTarget.value &&
    !confirmDialog.value &&
    !newDmModalOpen.value &&
    !aiPanelOpen.value &&
    !isTypingTarget(event.target)
  ) {
    event.preventDefault();
    topBarRef.value?.focusSearch(true);
  }
}

async function initializeViewer(): Promise<void> {
  const { accountId, groupId, messageId }: ReturnType<typeof readUrlState> = readUrlState();
  if (accountId) activeAccountId.value = accountId;
  if (groupId) activeGroupId.value = groupId;
  if (messageId) focusMessageId.value = messageId;
  await refreshAccounts();
  await loadMessages();
}

async function loadViewer(): Promise<void> {
  errorMsg.value = '';
  try {
    await initializeViewer();
  } catch (error: unknown) {
    errorMsg.value = localizedError(error);
  }
}

let catchUpPending: boolean = false;
let catchUpRunning: boolean = false;
async function catchUpMessages(): Promise<void> {
  if (browsingContext.value) return;
  catchUpPending = true;
  if (catchUpRunning || initialLoading.value) return;
  catchUpRunning = true;
  try {
    while (catchUpPending) {
      catchUpPending = false;
      if (!activeAccountId.value || !activeGroupId.value || searchActive.value || pendingSearchQuery.value)
        break;
      await loadNewer(activeAccountId.value, activeGroupId.value, true);
    }
  } finally {
    catchUpRunning = false;
  }
}
watch(initialLoading, (loading) => {
  if (!loading && catchUpPending) void catchUpMessages();
});

const liveUpdates: ReturnType<typeof useWebSocket> = useWebSocket(
  (event: ViewerEvent) => {
    if (event.type === 'account-status') {
      handleAccountStatus(event);
      return;
    }
    if (event.accountId !== activeAccountId.value || event.type === 'task-updated') return;
    if (event.type === 'history-job-updated') {
      if (event.groupId !== activeGroupId.value) return;
      const outcome: ReturnType<typeof handleHistoryJobUpdate> = handleHistoryJobUpdate(
        event,
        event.accountId,
        event.groupId,
      );
      if (outcome.shouldRefresh) void onLoadOlder();
      return;
    }
    const group: Group | undefined = groups.value.find((g) => g.groupId === event.groupId);
    if (group && event.unreadCount !== undefined)
      readPosition.apply(group, event, event.source === 'read-position');
    if (event.source === 'read-position') {
      void loadSpecialFollowSummary(event.accountId);
      return;
    }
    void loadSpecialFollowSummary(event.accountId);
    if (event.groupId === activeGroupId.value) {
      void loadGroupSpecialFollowUnread(event.accountId, event.groupId);
    }
    if (group && event.messageCount !== undefined) {
      group.messageCount = event.messageCount;
      group.lastMessageTime = event.lastMessageTime ?? null;
    } else if (!group || event.groupId !== activeGroupId.value) {
      void loadGroups(event.accountId).catch(() => undefined);
    }
    if (event.groupId !== activeGroupId.value || event.source === 'history-job') return;
    if (event.source === 'quote-repair') void refreshQuotes();
    if (searchActive.value || pendingSearchQuery.value) return;
    const delta: typeof event.window = event.window;
    if (
      !initialLoading.value &&
      !catchUpRunning &&
      delta &&
      ((delta.previousMessageId === null && !newestId.value) ||
        (newestId.value &&
          (newestId.value === delta.previousMessageId ||
            delta.messages.some((m) => m.messageId === newestId.value))))
    ) {
      setMessages(delta.messages, 'merge');
      if (newestId.value === event.newestMessageId) {
        browsingContext.value = false;
        clearBrowsingSpecialFollows();
      }
    } else if (!newestId.value && !initialLoading.value) {
      void onLoadNewer();
    } else {
      void catchUpMessages();
    }
  },
  {
    group: () => ({ accountId: activeAccountId.value, groupId: activeGroupId.value }),
    ready: (info) => {
      const currentScopeKey: string | null =
        activeAccountId.value && activeGroupId.value
          ? `${activeAccountId.value}:${activeGroupId.value}`
          : null;
      if (!info.isReconnect) {
        if (info.isScopeChange && !info.groupChanged) return;
        if (pendingScopeReadyKey && pendingScopeReadyKey === currentScopeKey) {
          pendingScopeReadyKey = null;
          return;
        }
        if (initialLoading.value) return;
      } else {
        pendingScopeReadyKey = null;
      }
      if (activeAccountId.value) void loadGroups(activeAccountId.value).catch(() => undefined);
      if (!newestId.value && !initialLoading.value && activeGroupId.value) void onLoadNewer();
      else void catchUpMessages();
    },
  },
);

onMounted(() => {
  void loadWeiboEmojiManifest();
  void loadViewer();
});

onMounted(() => window.addEventListener('keydown', onGlobalKeydown));
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown);
});
onBeforeUnmount(() => {
  dateJumpGeneration++;
  if (searchTimer !== null) clearTimeout(searchTimer);
  if (toastTimer !== null) clearTimeout(toastTimer);
  closeLightbox();
});
watch([activeAccountId, activeGroupId], () => {
  replyToMessage.value = null;
});
watchEffect(() => {
  document.title = t('viewer.title');
});

function closeOverlays(): void {
  mobileNav.value = null;
  aiPanelOpen.value = false;
}

function onToggleNav(panel: 'accounts' | 'groups'): void {
  if (mobileNav.value === panel) {
    mobileNav.value = null;
    return;
  }
  mobileNav.value = panel;
  aiPanelOpen.value = false;
}

async function onSummarizeUnread(): Promise<void> {
  const wasMounted: boolean = aiPanelMounted.value;
  aiPanelMounted.value = true;
  aiPanelOpen.value = true;
  mobileNav.value = null;
  if (wasMounted && aiPanelRef.value) {
    await nextTick();
    void aiPanelRef.value?.summarizeUnread();
  } else {
    pendingSummarizeUnread = true;
  }
}

const markingGroupRead = ref<Set<string>>(new Set());

async function onMarkGroupAllRead(group?: Group): Promise<void> {
  const target: Group | undefined = group ?? activeGroup.value;
  if (!target) return;
  const key = `${target.accountId}:${target.groupId}`;
  if (markingGroupRead.value.has(key)) return;
  const nextBusy = new Set(markingGroupRead.value);
  nextBusy.add(key);
  markingGroupRead.value = nextBusy;
  try {
    const ok: boolean = await readPosition.markAllRead(target);
    if (ok) showToast(t('viewer.markedGroupRead', { name: target.name }));
  } finally {
    const doneBusy = new Set(markingGroupRead.value);
    doneBusy.delete(key);
    markingGroupRead.value = doneBusy;
  }
}

async function markSummaryRead(id: string): Promise<void> {
  const group: Group | undefined = activeGroup.value;
  if (!group) return;
  try {
    const state: Awaited<ReturnType<typeof markGroupRead>> = await markGroupRead(
      group.accountId,
      group.groupId,
      id,
    );
    const current: Group | undefined = groups.value.find(
      (g) => g.accountId === group.accountId && g.groupId === group.groupId,
    );
    if (current) readPosition.apply(current, state);
  } catch (error: unknown) {
    setHint(localizedError(error));
  }
}

function onToggleAi(): void {
  aiPanelOpen.value = !aiPanelOpen.value;
  if (aiPanelOpen.value) {
    aiPanelMounted.value = true;
    mobileNav.value = null;
  }
}

watch(
  aiPanelOpen,
  (open) => {
    if (!open) pendingSummarizeUnread = false;
  },
  { flush: 'sync' },
);
</script>

<template>
  <ImageLightbox v-if="lightboxUrl" :src="lightboxUrl" @close="closeLightbox" />
  <Transition name="toast">
    <div
      v-if="toast"
      class="viewer-toast"
      :class="{ 'is-error': toast.isError }"
      role="status"
      aria-live="polite"
    >
      {{ toast.message }}
    </div>
  </Transition>
  <ContextMenu
    v-if="contextMenu"
    :x="contextMenu.x"
    :y="contextMenu.y"
    :items="contextMenu.items"
    :reactions="contextMenu.reactions"
    @select="onContextMenuSelect"
    @react="onContextMenuReact"
    @close="closeContextMenu"
  />
  <ViewerDialogs
    v-model:dm-text="dmText"
    :dm-target="dmTarget"
    :dm-sending="dmSending"
    :dm-error="dmError"
    :active-account="activeAccount"
    :confirm-dialog="confirmDialog"
    @close-dm="closeDmDialog"
    @submit-dm="submitDmDialog"
    @rescan="openRescanModal"
    @close-confirm="closeConfirmDialog"
    @submit-confirm="submitConfirmDialog"
  />
  <NewDmModal
    :open="newDmModalOpen"
    :account-id="activeAccountId"
    @close="closeNewDmModal"
    @open-dm="openDmForUser"
  />
  <CommandPalette
    v-if="commandPaletteOpen"
    :open="commandPaletteOpen"
    :groups="groups"
    :dm-contacts="dmContacts"
    :can-export-group="Boolean(activeMode === 'group' && activeAccountId && activeGroupId)"
    @close="commandPaletteOpen = false"
    @select-group="selectGroup"
    @select-dm="selectDmContact"
    @open-new-dm="openNewDmModal"
    @toggle-theme="cycleTheme"
    @toggle-ai="onToggleAi"
    @search-messages="onCommandPaletteSearch"
    @export-group="openAdminExportForCurrentGroup"
  />

  <div v-if="mobileNav" class="drawer-backdrop" @click="closeOverlays"></div>
  <div v-if="errorMsg" class="error-banner">{{ $t('common.loadFailed', { error: errorMsg }) }}</div>
  <div
    v-else
    ref="appShellRef"
    class="app-shell"
    :class="{ 'rail-collapsed': accountRailCollapsed, 'col-resizing': columnResizing !== null }"
    :style="{
      '--account-rail-width': `${accountWidth}px`,
      '--group-column-width': `${groupWidth}px`,
    }"
  >
    <div class="drawer-slot drawer-accounts" :class="{ 'drawer-open': mobileNav === 'accounts' }">
      <AccountRail
        :accounts="accounts"
        :active-account-id="activeAccountId"
        @select="selectAccount"
        @reorder="onReorderAccounts"
        @collapsed-change="accountRailCollapsed = $event"
        @rescan="openRescanModal"
      />
      <div
        v-if="!accountRailCollapsed"
        class="column-resize-handle"
        :class="{ active: columnResizing === 'account' }"
        role="separator"
        tabindex="0"
        aria-orientation="vertical"
        :aria-label="$t('viewer.resizeAccountColumn')"
        :aria-valuemin="accountMin"
        :aria-valuemax="accountMax"
        :aria-valuenow="accountWidth"
        :title="$t('viewer.columnResizeHint')"
        @pointerdown="startColumnResize('account', $event)"
        @pointermove="moveColumnResize"
        @pointerup="finishColumnResize"
        @pointercancel="finishColumnResize"
        @lostpointercapture="finishColumnResize"
        @dblclick="resetColumnWidth('account')"
        @keydown="resizeColumnWithKeyboard('account', $event)"
      ></div>
    </div>
    <div class="workspace">
      <TopBar
        ref="topBarRef"
        :title="topbarTitle"
        :meta="topbarMeta"
        :account-id="activeAccountId"
        :group-id="activeGroupId"
        :avatar-url="activeConversationAvatarUrl"
        :ai-open="aiPanelOpen"
        :live="liveUpdates"
        :is-dm="activeMode === 'dm'"
        :unread-count="activeMode === 'group' ? (activeGroup?.unreadCount ?? 0) : 0"
        :mark-read-busy="
          Boolean(activeGroup && markingGroupRead.has(`${activeGroup.accountId}:${activeGroup.groupId}`))
        "
        :search-filters="searchFilters"
        @update:search-filters="searchFilters = $event"
        @navigate="onNavigateSearch"
        @query-change="onSearchQueryChange"
        @query-clear="onSearchQueryClear"
        @query-submit="onSearchQuerySubmit"
        @jump-to-date="onJumpToDate"
        @jump-to-message-id="onJumpToMessageId"
        @toggle-nav="onToggleNav"
        @toggle-ai="onToggleAi"
        @open-palette="commandPaletteOpen = true"
        @mark-all-read="onMarkGroupAllRead()"
        @refresh-dm="refreshActiveDmThread"
      />
      <div class="main-grid">
        <div class="drawer-slot drawer-groups" :class="{ 'drawer-open': mobileNav === 'groups' }">
          <GroupColumn
            :groups="groups"
            :active-group-id="activeGroupId"
            :dm-contacts="dmContacts"
            :dm-loading="dmContactsLoading"
            :dm-error="dmContactsError"
            :active-dm-uid="activeMode === 'dm' ? (activeDmContact?.uid ?? null) : null"
            :account-id="activeAccountId"
            :conversation-tab="conversationTab"
            :pinned-group-ids="pinnedGroupIds"
            :muted-group-ids="mutedGroupIds"
            :pinned-dm-uids="pinnedDmUids"
            :blocked-dm-uids="blockedDmUids"
            :public-dm-blocked="publicDmBlocked"
            :public-dm-busy="publicDmBusy"
            :special-follow-unread-by-group="specialFollowUnreadByGroup"
            @update:conversation-tab="conversationTab = $event"
            @select="selectGroup"
            @reorder="onReorderGroups"
            @context-menu="onGroupContextMenu"
            @mark-read="onMarkGroupAllRead"
            @select-dm="selectDmContact"
            @dm-context-menu="onDmContactContextMenu"
            @refresh-dms="activeAccountId && loadDmContacts(activeAccountId, true)"
            @new-dm="openNewDmModal()"
            @toggle-public-block="onTogglePublicDmBlock"
            @destroy-all-public-dms="onDestroyAllPublicDms"
          />
          <div
            class="column-resize-handle"
            :class="{ active: columnResizing === 'group' }"
            role="separator"
            tabindex="0"
            aria-orientation="vertical"
            :aria-label="$t('viewer.resizeGroupColumn')"
            :aria-valuemin="groupMin"
            :aria-valuemax="groupMax"
            :aria-valuenow="groupWidth"
            :title="$t('viewer.columnResizeHint')"
            @pointerdown="startColumnResize('group', $event)"
            @pointermove="moveColumnResize"
            @pointerup="finishColumnResize"
            @pointercancel="finishColumnResize"
            @lostpointercapture="finishColumnResize"
            @dblclick="resetColumnWidth('group')"
            @keydown="resizeColumnWithKeyboard('group', $event)"
          ></div>
        </div>
        <div class="message-column" :class="{ 'is-dm': activeMode === 'dm' }">
          <DirectMessageThread
            v-if="activeMode === 'dm' && activeAccountId && activeDmContact"
            :account-id="activeAccountId"
            :contact="activeDmContact"
            :messages="dmMessages"
            :loading="dmMessagesLoading"
            :error="dmMessagesError"
            :next-max-id="dmNextMaxId"
            :can-backfill="dmCanBackfill"
            :self-uid="dmSelfUid || activeAccount?.uid || null"
            :account-online="activeAccount?.online ?? true"
            :search-query="dmSearchQuery"
            :pinned="Boolean(activeDmContact.pinned || pinnedDmUids.has(activeDmContact.uid))"
            :blocked="Boolean(activeDmContact.blocked || blockedDmUids.has(activeDmContact.uid))"
            :pin-busy="pinBusy"
            :block-busy="blockBusy"
            @rescan="openRescanModal(activeAccount)"
            @message-context-menu="onDmMessageContextMenu"
            @toggle-pin="activeDmContact && togglePinConversation('dm', activeDmContact.uid)"
            @toggle-block="activeDmContact && toggleDmBlock(activeDmContact)"
            @load-more="loadMoreActiveDmThread"
            @search="searchActiveDmThread"
            @sent="onActiveDmSent"
          />
          <template v-else>
            <MessageList
              ref="messageListRef"
              :messages="displayedMessages"
              :loading="initialLoading"
              :loading-older="loadingOlder"
              :browsing-context="browsingContext && !searchActive"
              :search-active="searchActive"
              :relevance-search="activeRelevanceSearch"
              :has-more-search="hasMoreSearchResults"
              :loading-more-search="loadingMoreSearch"
              :focus-message-id="focusMessageId"
              :history-hint="historyHint"
              :self-uid="activeAccount?.uid ?? null"
              :first-unread-id="
                !searchActive && activeGroup?.unreadCount ? activeGroup.firstUnreadMessageId : null
              "
              :special-follow-unread="!searchActive ? unreadSpecialFollows : []"
              :special-follow-unread-total="unreadSpecialFollowTotal"
              :special-follow-uids="specialFollowUids"
              @read-visible="readPosition.observe"
              @jump-unread="
                () => {
                  clearBrowsingSpecialFollows();
                  readPosition.jump();
                }
              "
              @jump-special-follow="onJumpSpecialFollow"
              @return-to-latest="onReturnToLatest"
              :summary-busy="aiPanelRef?.busy"
              @summarize-unread="onSummarizeUnread"
              :selection-mode="selectionMode"
              :selected-message-ids="selectedMessageIds"
              @toggle-selection="toggleMessageSelection"
              @load-older="onLoadOlder"
              @load-newer="(!liveUpdates || browsingContext) && onLoadNewer()"
              @load-more-search="onLoadMoreSearch"
              @anchor-click="onAnchorClick"
              @view-in-context="onViewInContext"
              @context-menu="onMessageContextMenu"
              @quick-react="sendQuickReaction"
              @reply="replyToTargetMessage"
              @open-dm="openDmForMessageSender"
              @focus-consumed="onFocusConsumed"
            >
              <template v-if="searchActive || lastSearchSnapshot" #search-banner>
                <div v-if="searchActive" class="active-search-bar" role="region" :aria-label="$t('viewer.searchResultsBarLabel')">
                  <div class="active-search-main">
                    <span class="active-search-title">
                      {{
                        initialLoading
                          ? $t('viewer.searchResultsLoading', { query: effectiveActiveSearchQuery })
                          : $t('viewer.searchResultsSummary', {
                              query: effectiveActiveSearchQuery,
                              count: hasMoreSearchResults ? `${messages.length}+` : messages.length,
                            })
                      }}
                    </span>
                    <span v-if="searchMetadata?.tookMs != null" class="search-meta-chip mono">
                      {{ Math.round(searchMetadata.tookMs) }}ms
                    </span>
                    <span v-if="searchMetadata?.embeddingCached" class="search-meta-chip semantic">
                      {{ $t('viewer.searchEmbeddingCached') }}
                    </span>
                    <span v-if="searchMetadata?.candidateSetTruncated" class="search-meta-chip warn">
                      {{ $t('viewer.searchCandidatesTruncated') }}
                    </span>
                    <span v-if="searchFilters.scope === 'account'" class="search-filter-chip">
                      {{ $t('viewer.searchScopeAccount') }}
                      <button type="button" :aria-label="$t('common.close')" @click="updateActiveSearchFilters({ scope: 'group' })">×</button>
                    </span>
                    <span v-if="searchFilters.from || searchFilters.to" class="search-filter-chip">
                      {{ searchFilters.from || '…' }} ~ {{ searchFilters.to || '…' }}
                      <button type="button" :aria-label="$t('common.close')" @click="updateActiveSearchFilters({ from: '', to: '' })">×</button>
                    </span>
                    <span v-if="searchFilters.mediaType" class="search-filter-chip">
                      msgtype:{{ searchFilters.mediaType }}
                      <button type="button" :aria-label="$t('common.close')" @click="updateActiveSearchFilters({ mediaType: '' })">×</button>
                    </span>
                    <span v-if="searchFilters.sender.trim()" class="search-filter-chip">
                      from:{{ searchFilters.sender.trim() }}
                      <button type="button" :aria-label="$t('common.close')" @click="updateActiveSearchFilters({ sender: '' })">×</button>
                    </span>
                  </div>
                  <div class="active-search-controls">
                    <div class="search-bar-segmented" role="group" :aria-label="$t('viewer.searchModeLabel')">
                      <button
                        v-for="m in (['lexical', 'hybrid', 'semantic'] as const)"
                        :key="m"
                        type="button"
                        :class="{ active: searchFilters.mode === m }"
                        :aria-pressed="searchFilters.mode === m"
                        @click="updateActiveSearchFilters({ mode: m as SearchMode })"
                      >
                        {{
                          $t(
                            m === 'lexical'
                              ? 'viewer.searchModeLexical'
                              : m === 'hybrid'
                                ? 'viewer.searchModeHybrid'
                                : 'viewer.searchModeSemantic',
                          )
                        }}
                      </button>
                    </div>
                    <div v-if="searchFilters.mode === 'lexical'" class="search-bar-segmented" role="group" :aria-label="$t('viewer.searchSortLabel')">
                      <button
                        v-for="s in (['newest', 'relevance'] as const)"
                        :key="s"
                        type="button"
                        :class="{ active: searchFilters.sort === s }"
                        :aria-pressed="searchFilters.sort === s"
                        @click="updateActiveSearchFilters({ sort: s as SearchSortOrder })"
                      >
                        {{ $t(s === 'newest' ? 'viewer.searchSortNewest' : 'viewer.searchSortRelevance') }}
                      </button>
                    </div>
                    <button type="button" class="search-exit-btn" @click="onExitSearch">
                      {{ $t('viewer.searchExit') }}
                    </button>
                  </div>
                  <div v-if="activeSearchFallbackText" class="active-search-fallback" role="note">
                    {{ activeSearchFallbackText }}
                  </div>
                </div>
                <div v-else-if="lastSearchSnapshot" class="return-search-bar">
                  <span>{{ $t('viewer.searchContextHint', { query: lastSearchDisplayQuery }) }}</span>
                  <div class="return-search-actions">
                    <button type="button" class="return-search-btn" @click="onReturnToSearchResults">
                      {{ $t('viewer.searchBackToResults') }}
                    </button>
                    <button type="button" class="return-search-dismiss" :aria-label="$t('common.close')" @click="lastSearchSnapshot = null">
                      ×
                    </button>
                  </div>
                </div>
              </template>
              <template v-if="selectionMode" #toolbar>
                <div class="selection-toolbar" role="region" :aria-label="$t('viewer.multiSelectMessages')">
                  <span role="status">{{
                    $t('viewer.selectedMessageCount', { count: selectedMessages.length })
                  }}</span>
                  <button type="button" @click="selectLoadedMessages">
                    {{ $t('viewer.selectLoadedMessages') }}
                  </button>
                  <select v-model="exportFormat" :aria-label="$t('viewer.exportFormat')">
                    <option value="csv">CSV</option>
                    <option value="json">JSON</option>
                    <option value="txt">TXT</option>
                    <option value="md">Markdown</option>
                  </select>
                  <button
                    type="button"
                    :disabled="!selectedMessages.length || refetchingSelectedLive"
                    @click="onRefetchSelectedMessagesLive()"
                  >
                    {{ refetchingSelectedLive ? $t('viewer.refetchingMessage') : $t('viewer.refetchSelectedLive') }}
                  </button>
                  <button
                    type="button"
                    :disabled="!selectedMessages.length"
                    @click="exportSelectedMessages()"
                  >
                    {{ $t('viewer.exportSelected') }}
                  </button>
                  <button type="button" @click="cancelSelection">{{ $t('viewer.cancelSelection') }}</button>
                </div>
              </template>
            </MessageList>
            <Composer
              ref="composerRef"
              :account-id="activeAccountId"
              :group-id="activeGroupId"
              :group-name="activeGroup?.name ?? ''"
              :reply-to="replyToMessage"
              @cancel-reply="replyToMessage = null"
              @sent="onLoadNewer(true)"
            />
          </template>
        </div>
      </div>
    </div>
  </div>
  <div
    v-if="aiPanelMounted"
    v-show="aiPanelOpen"
    class="ai-modal-backdrop"
    role="presentation"
    @click.self="aiPanelOpen = false"
  >
    <div
      class="ai-slot"
      :class="{ 'ai-open': aiPanelOpen }"
      role="dialog"
      aria-modal="true"
      :aria-label="$t('viewer.aiTitle')"
    >
      <AiPanel
        ref="aiPanelRef"
        @mark-summary-read="markSummaryRead"
        id="viewer-ai-panel"
        :open="aiPanelOpen"
        :account-id="activeAccountId"
        :group-id="activeGroupId"
      >
        <template #header-actions>
          <button
            type="button"
            class="ai-panel-collapse ai-sheet-close"
            :aria-label="$t('common.close')"
            :title="$t('common.close')"
            @click="aiPanelOpen = false"
          >
            ✕
          </button>
        </template>
      </AiPanel>
    </div>
  </div>
  <AddAccountModal
    v-if="rescanTarget"
    :open="Boolean(rescanTarget)"
    :target="rescanTarget"
    @close="closeRescanModal"
    @added="onRescanAdded"
  />
</template>

<style scoped>
.viewer-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  z-index: 10030;
  transform: translateX(-50%);
  padding: 7px 14px;
  border-radius: 999px;
  background: var(--color-ink);
  color: var(--color-panel);
  font-size: 12px;
  font-weight: 500;
  box-shadow: var(--shadow-card);
  pointer-events: none;
}

.viewer-toast.is-error {
  background: var(--color-danger);
  color: #fff;
}

.toast-enter-active,
.toast-leave-active {
  transition:
    opacity 160ms ease,
    transform 160ms ease;
}

.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translate(-50%, 6px);
}

.selection-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-panel);
  font-size: 12px;
}

.selection-toolbar span {
  margin-right: auto;
}
.selection-toolbar button,
.selection-toolbar select {
  padding: 5px 8px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  cursor: pointer;
}
.selection-toolbar button:disabled {
  opacity: 0.5;
  cursor: default;
}

.active-search-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 8px 20px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-wash);
  font-size: 12px;
}

.active-search-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.active-search-title {
  font-weight: 600;
  color: var(--color-ink);
}

.search-meta-chip {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-panel);
  border: 1px solid var(--color-line);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
}

.search-meta-chip.mono {
  font-family: var(--font-family-mono);
}

.search-meta-chip.semantic {
  background: var(--color-semantic-soft);
  border-color: transparent;
  color: var(--color-semantic);
}

.search-meta-chip.warn {
  background: var(--color-warn-soft);
  border-color: transparent;
  color: var(--color-warn);
}

.search-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 600;
}

.search-filter-chip button {
  border: 0;
  padding: 0 2px;
  background: transparent;
  color: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}

.active-search-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.search-bar-segmented {
  display: inline-flex;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  overflow: hidden;
  background: var(--color-panel);
}

.search-bar-segmented button {
  border: 0;
  border-right: 1px solid var(--color-line);
  padding: 3px 8px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.search-bar-segmented button:last-child {
  border-right: 0;
}

.search-bar-segmented button.active {
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.search-exit-btn {
  padding: 4px 10px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.search-exit-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.active-search-fallback {
  flex: 1 0 100%;
  padding: 6px 10px;
  border-radius: 7px;
  background: var(--color-warn-soft);
  color: var(--color-warn);
  font-size: 11.5px;
}

.return-search-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 20px;
  border-bottom: 1px solid var(--color-line);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 12px;
  font-weight: 500;
}

.return-search-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.return-search-btn {
  padding: 3px 10px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 45%, transparent);
  border-radius: 6px;
  background: var(--color-panel);
  color: var(--color-accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.return-search-btn:hover {
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.return-search-dismiss {
  border: 0;
  background: transparent;
  color: var(--color-accent);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 4px;
}

.error-banner {
  display: grid;
  place-items: center;
  min-height: 200px;
  color: var(--color-danger);
  font-size: 13px;
}

/* Full-bleed Reading Room layout: the ink rail and paper panels sit edge to
   edge, joined by hairlines, instead of floating as separate cards. */
.app-shell {
  display: grid;
  grid-template-columns: var(--account-rail-width, 264px) minmax(0, 1fr);
  gap: 0;
  height: 100vh;
  padding: 0;
  transition: grid-template-columns 220ms ease;
}

.app-shell.col-resizing {
  transition: none;
  user-select: none;
  cursor: col-resize;
}

.app-shell.rail-collapsed {
  grid-template-columns: 60px minmax(0, 1fr);
}

.workspace {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
  background: var(--color-panel);
  overflow: hidden;
}

.main-grid {
  display: grid;
  grid-template-columns: var(--group-column-width, 248px) minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
}

.message-column {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
  min-width: 0;
  min-height: 0;
}

.message-column.is-dm {
  grid-template-rows: minmax(0, 1fr);
}

.drawer-slot {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
}

.drawer-slot > :first-child {
  flex: 1;
  min-width: 0;
}

.column-resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  right: -4px;
  width: 9px;
  z-index: 20;
  cursor: col-resize;
  touch-action: none;
}

.column-resize-handle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 3px;
  border-radius: 999px;
  transition: background-color 120ms ease;
}

.column-resize-handle:hover::after,
.column-resize-handle:focus-visible::after,
.column-resize-handle.active::after {
  background: var(--color-accent);
}

.column-resize-handle:focus-visible {
  outline: none;
}

.ai-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10010;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgb(15 23 42 / 48%);
  backdrop-filter: blur(4px);
}

.ai-slot {
  display: flex;
  position: relative;
  width: min(760px, calc(100vw - 48px));
  height: min(82vh, 760px);
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--color-line);
  border-radius: 14px;
  background: var(--color-panel);
  box-shadow: 0 24px 64px rgb(0 0 0 / 28%);
  overflow: hidden;
}

.ai-slot :deep(.ai-panel) {
  flex: 1;
}

.ai-panel-collapse {
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 12px;
  cursor: pointer;
}

.ai-panel-collapse:hover {
  color: var(--color-accent);
}

/* Narrow windows: fixed height with internal scrolling, and the
   account rail / group list become off-canvas drawers behind a backdrop. */
@media (max-width: 960px) {
  .column-resize-handle {
    display: none;
  }
  .app-shell {
    grid-template-columns: minmax(0, 1fr);
    height: 100dvh;
    min-height: 0;
  }
  .app-shell.rail-collapsed {
    grid-template-columns: minmax(0, 1fr);
  }
  .main-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .drawer-slot {
    display: block;
    position: fixed;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 40;
    width: min(300px, 85vw);
    transform: translateX(-105%);
    transition: transform 220ms ease;
    background: var(--rail-bg);
  }
  .drawer-slot.drawer-open {
    transform: translateX(0);
  }
  .drawer-slot :deep(.account-rail),
  .drawer-slot :deep(.group-column) {
    width: auto;
    height: 100%;
    padding-bottom: env(safe-area-inset-bottom);
  }
  .drawer-slot :deep(.rail-head .icon-button) {
    display: none;
  }
  .drawer-backdrop {
    position: fixed;
    inset: 0;
    z-index: 39;
    background: rgb(0 0 0 / 45%);
  }
  .ai-modal-backdrop {
    align-items: flex-end;
    padding: 0;
  }
  .ai-slot {
    width: 100%;
    height: min(80dvh, 620px);
    border-radius: 16px 16px 0 0;
    box-shadow: 0 -8px 40px rgb(0 0 0 / 30%);
    padding-bottom: env(safe-area-inset-bottom);
  }
  .ai-slot :deep(.ai-panel) {
    height: 100%;
    min-height: 0;
  }
}
</style>
