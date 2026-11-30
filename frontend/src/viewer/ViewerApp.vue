<script setup lang="ts">
import {
  ref,
  computed,
  nextTick,
  onMounted,
  onUnmounted,
  onBeforeUnmount,
  watch,
  watchEffect,
  provide,
  type Ref,
} from 'vue';
import { createOutbox, outboxKey } from '../composables/useOutbox';
import { useI18n } from 'vue-i18n';
import AccountRail from './AccountRail.vue';
import GroupColumn from './GroupColumn.vue';
import TopBar from './TopBar.vue';
import MessageList from './MessageList.vue';
import Composer from './Composer.vue';
import AiPanel from './AiPanel.vue';
import ContextMenu from './ContextMenu.vue';
import ImageLightbox from '../components/ImageLightbox.vue';
import { useAccounts } from '../composables/useAccounts';
import { useGroupReading } from '../composables/useGroupReading';
import { useGroups } from '../composables/useGroups';
import { useMessages } from '../composables/useMessages';
import { useWebSocket } from '../composables/useWebSocket';
import { buildMessageUrl, readUrlState, syncUrlToState } from '../composables/useUrlState';
import { useLightbox } from '../composables/useLightbox';
import { useAiPanelLayout } from '../composables/useAiPanelLayout';
import { markGroupRead } from '../api/accounts';
import { jumpToMessage, messageContext, recallMessage } from '../api/messages';
import { localizedError } from '../utils/api';
import { copyToClipboard } from '../utils/clipboard';
import { downloadBlob } from '../utils/download';
import { formatTime } from '../utils/format';
import { buildSelectedMessageExport, type SelectedMessageExportFormat } from '../utils/message-export';
import type { Account, Group, Message, ViewerEvent, SearchResult } from '../types';

const { accounts, loadAccounts, handleAccountStatus, reorderAccounts }: ReturnType<typeof useAccounts> =
  useAccounts();
const { groups, loadGroups, setTracked, reorderGroups }: ReturnType<typeof useGroups> = useGroups();
const {
  messages,
  newestId,
  setMessages,
  historyHint,
  initialLoading,
  reset,
  setHint,
  fetchWindow,
  loadOlder,
  loadNewer,
  refreshQuotes,
  handleHistoryJobUpdate,
}: ReturnType<typeof useMessages> = useMessages();
const outbox: ReturnType<typeof createOutbox> = createOutbox((id) =>
  accounts.value.find((account) => account.accountId === id),
);
provide(outboxKey, outbox);
onUnmounted(outbox.dispose);
watchEffect(() => outbox.reconcile(messages.value));
const displayedMessages = computed<Message[]>(() => [
  ...messages.value,
  ...outbox.entries.filter(
    (entry) => entry.accountId === activeAccountId.value && entry.groupId === activeGroupId.value,
  ),
]);
watch(
  () => outbox.entries.length,
  (count, previous) => {
    if (count > previous) messageListRef.value?.stickToBottom();
  },
);

const { lightboxUrl, closeLightbox }: ReturnType<typeof useLightbox> = useLightbox();
const { t }: import('vue-i18n').Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const activeAccountId = ref<string | null>(null);
const activeGroupId = ref<string | null>(null);
const focusMessageId = ref<string | null>(null);
const replyToMessage = ref<Message | null>(null);
// `searchQuery` is the committed query currently displayed in the message
// pane. While the user is typing, SearchBox owns the dropdown query and this
// separate value keeps realtime/history loading from treating stale pane data
// as the new search results before Enter is pressed.
const searchQuery = ref<string>('');
const pendingSearchQuery = ref<string>('');
const errorMsg = ref<string>('');
const accountRailCollapsed = ref<boolean>(false);
const mobileNav = ref<'accounts' | 'groups' | null>(null);
const aiPanelOpen = ref<boolean>(false);
const mainGridRef = ref<HTMLElement | null>(null);
const {
  desktopCollapsed: aiPanelCollapsed,
  isNarrow,
  minWidth: aiMinWidth,
  maxWidth: aiMaxWidth,
  width: aiPanelWidth,
  resizing: aiResizing,
  startResize,
  moveResize,
  finishResize,
  resetWidth,
  resizeWithKeyboard,
  toggleDesktop,
}: ReturnType<typeof useAiPanelLayout> = useAiPanelLayout(mainGridRef);
const aiPanelExpanded = computed<boolean>(() =>
  isNarrow.value ? aiPanelOpen.value : !aiPanelCollapsed.value,
);
watch(isNarrow, () => {
  aiPanelOpen.value = false;
});
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let accountLoadGen: number = 0;
// Date lookups resolve before fetchWindow starts, so the message loader cannot discard them.
let dateJumpGeneration: number = 0;
watch(
  [activeAccountId, activeGroupId, focusMessageId, searchQuery, pendingSearchQuery],
  () => {
    dateJumpGeneration++;
  },
  { flush: 'sync' },
);
const messageListRef = ref<InstanceType<typeof MessageList> | null>(null);
const topBarRef = ref<InstanceType<typeof TopBar> | null>(null);
const aiPanelRef = ref<InstanceType<typeof AiPanel> | null>(null);
const composerRef = ref<InstanceType<typeof Composer> | null>(null);
const selectionMode = ref<boolean>(false);
const selectedMessageIds: Ref<Set<string>> = ref(new Set<string>());
const exportFormat = ref<SelectedMessageExportFormat>('csv');
const selectedMessages = computed<Message[]>(() =>
  messages.value.filter(
    (message) => !message.delivery && selectedMessageIds.value.has(String(message.messageId)),
  ),
);

function cancelSelection(): void {
  selectionMode.value = false;
  selectedMessageIds.value = new Set();
}

function toggleMessageSelection(message: Message): void {
  if (
    message.delivery ||
    message.accountId !== activeAccountId.value ||
    message.groupId !== activeGroupId.value
  )
    return;
  selectionMode.value = true;
  const ids: Set<string> = new Set(selectedMessageIds.value);
  const id: string = String(message.messageId);
  if (ids.has(id)) ids.delete(id);
  else ids.add(id);
  selectedMessageIds.value = ids;
}

function selectLoadedMessages(): void {
  selectedMessageIds.value = new Set(
    messages.value.filter((message) => !message.delivery).map((message) => String(message.messageId)),
  );
}

function exportSelectedMessages(format: SelectedMessageExportFormat = exportFormat.value): void {
  if (!selectedMessages.value.length) return;
  const artifact: ReturnType<typeof buildSelectedMessageExport> = buildSelectedMessageExport(
    selectedMessages.value,
    format,
    {
      messageId: t('viewer.exportColumns.messageId'),
      time: t('viewer.exportColumns.time'),
      senderUid: t('viewer.exportColumns.senderUid'),
      senderName: t('viewer.exportColumns.senderName'),
      messageKind: t('viewer.exportColumns.messageKind'),
      content: t('viewer.exportColumns.content'),
    },
    formatTime,
  );
  const filename: string =
    `messages_${activeGroupId.value}_selected_${selectedMessages.value.length}`.replace(/[^\w.-]/gu, '_');
  downloadBlob(new Blob([artifact.body], { type: artifact.contentType }), `${filename}.${format}`);
}

watch(
  [activeAccountId, activeGroupId, searchQuery],
  () => {
    cancelSelection();
    closeContextMenu();
  },
  { flush: 'sync' },
);
// Replaced search/context windows cannot leave invisible messages selected.
watch(messages, (incoming) => {
  const available: Set<string> = new Set(incoming.map((message) => String(message.messageId)));
  selectedMessageIds.value = new Set([...selectedMessageIds.value].filter((id) => available.has(id)));
});

// Confirmed sends get a bounded reconciliation path independent of WebSocket
// delivery. Local IDs never enter history cursors or message API requests.
watch(
  () => [
    activeAccountId.value,
    activeGroupId.value,
    searchQuery.value,
    pendingSearchQuery.value,
    ...outbox.entries.map((entry) => entry.confirmedMessageId ?? ''),
  ],
  (_value, _old, onCleanup) => {
    const accountId: string | null = activeAccountId.value,
      groupId: string | null = activeGroupId.value;
    if (!accountId || !groupId || searchQuery.value || pendingSearchQuery.value) return;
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
    const delays: number[] = [0, 2000, 4000, 8000, 16000, 30000];
    const synchronized = new Set<string>();
    async function reconcile(attempt: number) {
      for (const messageId of ids) {
        if (cancelled) return;
        if (synchronized.has(messageId)) continue;
        try {
          const records: Message[] = await messageContext(
            new URLSearchParams({
              accountId: accountId!,
              groupId: groupId!,
              messageId,
              before: '0',
              after: '0',
            }),
          );
          if (cancelled) return;
          const exact: Message[] = records.filter(
            (m) => m.messageId === messageId && m.accountId === accountId && m.groupId === groupId,
          );
          if (exact.length) {
            // Do not advance the history cursor directly to the sent ID: that
            // could skip other participants' intervening messages.
            outbox.hydrate(exact);
            synchronized.add(messageId);
            void onLoadNewer(false);
          }
        } catch {
          /* The visible accepted message remains until synchronization. */
        }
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

const contextMenu = ref<{ x: number; y: number; items: ContextMenuAction[] } | null>(null);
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

const readPosition: ReturnType<typeof useGroupReading> = useGroupReading({
  activeGroup,
  groups,
  initialLoading,
  messages,
  readingSearch: () => Boolean(searchQuery.value || pendingSearchQuery.value || focusMessageId.value),
  reveal: (id) => messageListRef.value?.revealUnread(id) ?? false,
  loadContext: (accountId, groupId, id) => {
    reset();
    browsingContext.value = true;
    return fetchWindow(accountId, groupId, { focusMessageId: id });
  },
  report: (error) => setHint(localizedError(error)),
});

const topbarTitle = computed<string>(() => activeGroup.value?.name ?? t('viewer.selectGroup'));
const topbarMeta = computed<string>(() => {
  const acc: Account | undefined = activeAccount.value;
  const grp: Group | undefined = activeGroup.value;
  if (!acc || !grp) return '';
  return `${acc.screenName ?? acc.label ?? acc.accountId} · ${t('viewer.messageCount', { count: grp.messageCount ?? 0 })}`;
});

function syncToUrl(): void {
  syncUrlToState(activeAccountId.value, activeGroupId.value, focusMessageId.value);
}

const browsingContext = ref<boolean>(false);
async function loadMessages(options: { focusSearch?: SearchResult['search'] } = {}): Promise<void> {
  const accountId: string | null = activeAccountId.value;
  const groupId: string | null = activeGroupId.value;
  if (!accountId || !groupId) return;
  browsingContext.value = Boolean(focusMessageId.value || searchQuery.value);
  await fetchWindow(accountId, groupId, {
    focusMessageId: focusMessageId.value,
    searchQuery: searchQuery.value,
    ...options,
  });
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

function clearSearchState(clearInput = true): void {
  searchQuery.value = '';
  pendingSearchQuery.value = '';
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  if (clearInput) topBarRef.value?.clearSearch();
}

async function selectAccount(accountId: string): Promise<void> {
  const gen: number = ++accountLoadGen;
  activeAccountId.value = accountId;
  activeGroupId.value = null;
  clearSearchState();
  reset();
  await loadGroups(accountId);
  if (gen !== accountLoadGen) return; // a newer selectAccount call already ran
  activeGroupId.value = groups.value[0]?.groupId ?? null;
  syncToUrl();
  await loadMessages();
  if (window.matchMedia('(max-width: 960px)').matches) {
    mobileNav.value = 'groups';
  }
}

async function selectGroup(groupId: string): Promise<void> {
  activeGroupId.value = groupId;
  clearSearchState();
  reset();
  focusMessageId.value = null;
  syncToUrl();
  mobileNav.value = null;
  await loadMessages();
}

async function onReturnToLatest(): Promise<void> {
  if (!activeAccountId.value || !activeGroupId.value) return;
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
  if (!accountId || !groupId) return;
  await loadOlder(accountId, groupId);
}

async function onLoadNewer(forceBottom = false): Promise<void> {
  const accountId: string | null = activeAccountId.value;
  const groupId: string | null = activeGroupId.value;
  if (!accountId || !groupId || searchQuery.value || pendingSearchQuery.value) return;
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

async function onNavigateSearch(result: SearchResult): Promise<void> {
  // Search-box navigation should load the selected message's context window;
  // retaining a `from:`/Boolean query would issue a fresh search page instead
  // and could leave an older result outside the loaded window.
  clearSearchState(false);
  activeAccountId.value = result.accountId;
  activeGroupId.value = result.groupId;
  focusMessageId.value = String(result.messageId);
  reset();
  syncToUrl();
  await refreshAccounts();
  // Restore the intended group: refreshAccounts may have overwritten it if the group
  // wasn't found in the freshly-loaded list (e.g. cross-account search result)
  activeGroupId.value = result.groupId;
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
  if (!searchQuery.value) return;
  searchQuery.value = '';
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

async function onSearchQuerySubmit(q: string): Promise<void> {
  const trimmed: string = q.trim();
  if (!trimmed) return;
  pendingSearchQuery.value = '';
  searchQuery.value = q;
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  if (focusMessageId.value) {
    focusMessageId.value = null;
    syncToUrl();
  }
  reset();
  try {
    await loadMessages();
  } catch (error: unknown) {
    setHint(localizedError(error), 0);
  }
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

function openContextMenu(event: MouseEvent, items: ContextMenuAction[]): void {
  contextMenu.value = { x: event.clientX, y: event.clientY, items };
}

function closeContextMenu(): void {
  contextMenu.value = null;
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
  openContextMenu(event, [
    { id: 'open-group', label: t('viewer.openGroup'), action: () => selectGroup(group.groupId) },
    {
      id: 'toggle-tracked',
      label: tracked ? t('viewer.stopTracking') : t('viewer.startTracking'),
      action: () => onSetTracked(group.groupId, !tracked),
    },
    { id: 'copy-group-name', label: t('viewer.copyGroupName'), action: () => copyText(group.name) },
    { id: 'copy-group-id', label: t('viewer.copyGroupId'), action: () => copyText(group.groupId) },
  ]);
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
    for (const format of ['csv', 'json'] as const) {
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
      action: async () => {
        const accountId: string = message.accountId;
        const groupId: string = message.groupId;
        const sameScope = (): boolean =>
          activeAccountId.value === accountId && activeGroupId.value === groupId;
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
      },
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
  openContextMenu(event, items);
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag: string = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (contextMenu.value) {
      closeContextMenu();
      return;
    }
    if (selectionMode.value && !isTypingTarget(event.target)) {
      cancelSelection();
      return;
    }
    closeLightbox();
    mobileNav.value = null;
    aiPanelOpen.value = false;
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    if (isTypingTarget(event.target)) return;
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
      if (!activeAccountId.value || !activeGroupId.value || searchQuery.value || pendingSearchQuery.value)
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
    if (event.source === 'read-position') return;
    if (group && event.messageCount !== undefined) {
      group.messageCount = event.messageCount;
      group.lastMessageTime = event.lastMessageTime ?? null;
    } else if (!group || event.groupId !== activeGroupId.value) {
      void loadGroups(event.accountId).catch(() => undefined);
    }
    if (event.groupId !== activeGroupId.value || event.source === 'history-job') return;
    if (event.source === 'quote-repair') void refreshQuotes();
    if (searchQuery.value || pendingSearchQuery.value) return;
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
      if (newestId.value === event.newestMessageId) browsingContext.value = false;
    } else if (!newestId.value && !initialLoading.value) {
      void onLoadNewer();
    } else {
      void catchUpMessages();
    }
  },
  {
    group: () => ({ accountId: activeAccountId.value, groupId: activeGroupId.value }),
    ready: () => {
      if (activeAccountId.value) void loadGroups(activeAccountId.value).catch(() => undefined);
      if (!newestId.value && !initialLoading.value && activeGroupId.value) void onLoadNewer();
      else void catchUpMessages();
    },
  },
);

onMounted(() => {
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

function onSummarizeUnread(): void {
  if (!aiPanelExpanded.value) onToggleAi();
  void aiPanelRef.value?.summarizeUnread();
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
  if (!isNarrow.value) {
    toggleDesktop();
    return;
  }
  aiPanelOpen.value = !aiPanelOpen.value;
  if (aiPanelOpen.value) mobileNav.value = null;
}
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
    @select="onContextMenuSelect"
    @close="closeContextMenu"
  />

  <div v-if="mobileNav" class="drawer-backdrop" @click="closeOverlays"></div>
  <div v-if="errorMsg" class="error-banner">{{ $t('common.loadFailed', { error: errorMsg }) }}</div>
  <div v-else class="app-shell" :class="{ 'rail-collapsed': accountRailCollapsed }">
    <div class="drawer-slot drawer-accounts" :class="{ 'drawer-open': mobileNav === 'accounts' }">
      <AccountRail
        :accounts="accounts"
        :active-account-id="activeAccountId"
        @select="selectAccount"
        @reorder="onReorderAccounts"
        @collapsed-change="accountRailCollapsed = $event"
      />
    </div>
    <div class="workspace">
      <TopBar
        ref="topBarRef"
        :title="topbarTitle"
        :meta="topbarMeta"
        :account-id="activeAccountId"
        :group-id="activeGroupId"
        :ai-open="aiPanelExpanded"
        :live="liveUpdates"
        @navigate="onNavigateSearch"
        @query-change="onSearchQueryChange"
        @query-submit="onSearchQuerySubmit"
        @jump-to-date="onJumpToDate"
        @jump-to-message-id="onJumpToMessageId"
        @toggle-nav="onToggleNav"
        @toggle-ai="onToggleAi"
      />
      <div
        ref="mainGridRef"
        class="main-grid"
        :class="{ 'ai-collapsed': aiPanelCollapsed, 'ai-resizing': aiResizing }"
        :style="{ '--ai-panel-width': `${aiPanelWidth}px` }"
      >
        <div class="drawer-slot drawer-groups" :class="{ 'drawer-open': mobileNav === 'groups' }">
          <GroupColumn
            :groups="groups"
            :active-group-id="activeGroupId"
            @select="selectGroup"
            @reorder="onReorderGroups"
            @context-menu="onGroupContextMenu"
          />
        </div>
        <div class="message-column">
          <MessageList
            ref="messageListRef"
            :messages="displayedMessages"
            :loading="initialLoading"
            :browsing-context="browsingContext && !searchQuery"
            :focus-message-id="focusMessageId"
            :history-hint="historyHint"
            :first-unread-id="
              !searchQuery && activeGroup?.unreadCount ? activeGroup.firstUnreadMessageId : null
            "
            @read-visible="readPosition.observe"
            @jump-unread="readPosition.jump"
            @return-to-latest="onReturnToLatest"
            :summary-busy="aiPanelRef?.busy"
            @summarize-unread="onSummarizeUnread"
            :selection-mode="selectionMode"
            :selected-message-ids="selectedMessageIds"
            @toggle-selection="toggleMessageSelection"
            @load-older="onLoadOlder"
            @load-newer="(!liveUpdates || browsingContext) && onLoadNewer()"
            @anchor-click="onAnchorClick"
            @context-menu="onMessageContextMenu"
            @focus-consumed="onFocusConsumed"
          >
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
                </select>
                <button type="button" :disabled="!selectedMessages.length" @click="exportSelectedMessages()">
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
        </div>
        <div class="ai-slot" :class="{ 'ai-open': aiPanelOpen, 'ai-collapsed': aiPanelCollapsed }">
          <div
            v-if="!isNarrow && !aiPanelCollapsed"
            class="ai-resize-handle"
            role="separator"
            tabindex="0"
            aria-orientation="vertical"
            aria-controls="viewer-ai-panel"
            :aria-label="$t('viewer.aiResize')"
            :aria-valuemin="aiMinWidth"
            :aria-valuemax="aiMaxWidth"
            :aria-valuenow="aiPanelWidth"
            :title="$t('viewer.aiResizeHint')"
            @pointerdown="startResize"
            @pointermove="moveResize"
            @pointerup="finishResize"
            @pointercancel="finishResize"
            @lostpointercapture="finishResize"
            @dblclick="resetWidth"
            @keydown="resizeWithKeyboard"
          ></div>
          <AiPanel
            ref="aiPanelRef"
            @mark-summary-read="markSummaryRead"
            id="viewer-ai-panel"
            :account-id="activeAccountId"
            :group-id="activeGroupId"
          >
            <template #header-actions>
              <button
                type="button"
                class="ai-panel-collapse"
                :class="{ 'ai-sheet-close': isNarrow }"
                :aria-label="isNarrow ? $t('common.close') : $t('viewer.aiCollapse')"
                :title="isNarrow ? $t('common.close') : $t('viewer.aiCollapse')"
                @click="onToggleAi"
              >
                {{ isNarrow ? '✕' : '⇥' }}
              </button>
            </template>
          </AiPanel>
        </div>
      </div>
    </div>
  </div>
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

.viewer-login-shell {
  display: grid;
  min-height: 100vh;
  place-items: center;
  padding: 24px;
  background: radial-gradient(circle at top left, rgb(181 63 55 / 10%), transparent 34%), var(--body-bg);
}

.viewer-login-card {
  width: min(100%, 460px);
  padding: 28px;
  border: 1px solid var(--color-line);
  border-radius: 12px;
  background: var(--color-panel);
  box-shadow: 0 18px 60px rgb(45 34 25 / 12%);
}

.viewer-login-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

.viewer-login-kicker {
  color: var(--color-accent);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.viewer-login-card h1 {
  margin: 5px 0 0;
  font-size: 24px;
}

.viewer-login-card p {
  margin: 16px 0 20px;
  color: var(--color-muted);
  font-size: 13px;
  line-height: 1.65;
}

.viewer-login-field {
  display: grid;
  gap: 7px;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
}

.viewer-login-field input {
  width: 100%;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 11px 12px;
  background: var(--color-wash);
  color: var(--color-ink);
  font: inherit;
  letter-spacing: normal;
}

.viewer-login-field input:focus {
  border-color: var(--color-accent);
  outline: 2px solid rgb(181 63 55 / 16%);
}

.viewer-login-error {
  margin-top: 12px;
  color: var(--color-danger);
  font-size: 12px;
}

.viewer-login-card button[type='submit'] {
  width: 100%;
  margin-top: 18px;
  border: 0;
  border-radius: 7px;
  padding: 11px 16px;
  background: var(--color-accent);
  color: white;
  font: inherit;
  font-weight: 700;
  cursor: pointer;
}

.viewer-login-card button[type='submit']:disabled {
  cursor: wait;
  opacity: 0.65;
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
  grid-template-columns: 264px minmax(0, 1fr);
  gap: 0;
  height: 100vh;
  padding: 0;
  transition: grid-template-columns 220ms ease;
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
  --group-column-width: 248px;
  grid-template-columns: var(--group-column-width) minmax(0, 1fr) var(--ai-panel-width, 360px);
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

/* Desktop: drawer slots are transparent passthroughs so their children fill
   the grid tracks exactly as before. */
.drawer-slot {
  display: contents;
  min-width: 0;
  min-height: 0;
}

.ai-slot {
  display: flex;
  position: relative;
  min-width: 0;
  min-height: 0;
}

.ai-slot :deep(.ai-panel) {
  flex: 1;
}

.ai-resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  width: 9px;
  z-index: 4;
  cursor: col-resize;
  touch-action: none;
}

.ai-resize-handle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 3px;
}

.ai-resize-handle:hover::after,
.ai-resize-handle:focus-visible::after,
.ai-resizing .ai-resize-handle::after {
  background: var(--color-accent);
}
.ai-resize-handle:focus-visible {
  outline: 1px solid var(--color-accent);
}
.ai-resizing {
  user-select: none;
  cursor: col-resize;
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

@media (min-width: 961px) {
  .main-grid.ai-collapsed {
    grid-template-columns: var(--group-column-width) minmax(0, 1fr) 0px;
  }
  .ai-slot.ai-collapsed {
    display: none;
  }
}

@media (max-width: 1180px) and (min-width: 961px) {
  .main-grid {
    --group-column-width: 190px;
  }
}

/* Narrow windows: fixed height with internal scrolling, and the
   account rail / group list become off-canvas drawers behind a backdrop. */
@media (max-width: 960px) {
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
  .ai-slot {
    display: none;
  }
  .ai-slot.ai-open {
    display: flex;
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    height: min(68dvh, 560px);
    z-index: 36;
    background: var(--color-panel);
    border-radius: 16px 16px 0 0;
    box-shadow: 0 -8px 40px rgb(0 0 0 / 30%);
    padding-bottom: env(safe-area-inset-bottom);
  }
  .ai-slot.ai-open :deep(.ai-panel) {
    height: 100%;
    min-height: 0;
  }
}
</style>
