<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, onBeforeUnmount, watch, watchEffect, provide } from 'vue';
import { createOutbox, outboxKey } from '../composables/useOutbox';
import { useI18n } from 'vue-i18n';
import AccountRail from './AccountRail.vue';
import GroupColumn from './GroupColumn.vue';
import TopBar from './TopBar.vue';
import MessageList from './MessageList.vue';
import Composer from './Composer.vue';
import AiPanel from './AiPanel.vue';
import ContextMenu from './ContextMenu.vue';
import { useAccounts } from '../composables/useAccounts';
import { useGroups } from '../composables/useGroups';
import { useMessages } from '../composables/useMessages';
import { useWebSocket } from '../composables/useWebSocket';
import { buildMessageUrl, readUrlState, syncUrlToState } from '../composables/useUrlState';
import { useLightbox } from '../composables/useLightbox';
import { jumpToMessage, messageContext, recallMessage } from '../api/messages';
import { localizedError } from '../utils/api';
import type { Account, Group, Message, RealtimeEvent, SearchResult } from '../types';

const { accounts, loadAccounts, handleAccountStatus, reorderAccounts } = useAccounts();
const { groups, loadGroups, setTracked, reorderGroups } = useGroups();
const { messages, historyHint, initialLoading, reset, setHint, fetchWindow, loadOlder, loadNewer, handleHistoryJobUpdate } = useMessages();
const outbox = createOutbox(id => accounts.value.find(account => account.accountId === id));
provide(outboxKey, outbox);
onUnmounted(outbox.dispose);
watchEffect(() => outbox.reconcile(messages.value));
const displayedMessages = computed(() => [...messages.value, ...outbox.entries.filter(entry =>
  entry.accountId === activeAccountId.value && entry.groupId === activeGroupId.value)]);
watch(() => outbox.entries.length, (count, previous) => {
  if (count > previous) messageListRef.value?.stickToBottom();
});

const { lightboxUrl, closeLightbox } = useLightbox();
const { t } = useI18n({ useScope: 'global' });

const activeAccountId = ref<string | null>(null);
const activeGroupId = ref<string | null>(null);
const focusMessageId = ref<string | null>(null);
const replyToMessage = ref<Message | null>(null);
// `searchQuery` is the committed query currently displayed in the message
// pane. While the user is typing, SearchBox owns the dropdown query and this
// separate value keeps realtime/history loading from treating stale pane data
// as the new search results before Enter is pressed.
const searchQuery = ref('');
const pendingSearchQuery = ref('');
const errorMsg = ref('');
const accountRailCollapsed = ref(false);
const mobileNav = ref<'accounts' | 'groups' | null>(null);
const aiPanelOpen = ref(false);
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let accountLoadGen = 0;
const messageListRef = ref<InstanceType<typeof MessageList> | null>(null);
const topBarRef = ref<InstanceType<typeof TopBar> | null>(null);
const composerRef = ref<InstanceType<typeof Composer> | null>(null);

// Confirmed sends get a bounded reconciliation path independent of WebSocket
// delivery. Local IDs never enter history cursors or message API requests.
watch(() => [activeAccountId.value, activeGroupId.value, searchQuery.value, pendingSearchQuery.value,
  ...outbox.entries.map(entry => entry.confirmedMessageId ?? '')], (_value, _old, onCleanup) => {
  const accountId = activeAccountId.value, groupId = activeGroupId.value;
  if (!accountId || !groupId || searchQuery.value || pendingSearchQuery.value) return;
  const ids = outbox.entries.filter(e => e.accountId === accountId && e.groupId === groupId)
    .flatMap(e => e.confirmedMessageId ? [e.confirmedMessageId] : []);
  if (!ids.length) return;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { cancelled = true; clearTimeout(timer); });
  const delays = [0, 2000, 4000, 8000, 16000, 30000];
  const synchronized = new Set<string>();
  async function reconcile(attempt: number) {
    for (const messageId of ids) {
      if (cancelled) return;
      if (synchronized.has(messageId)) continue;
      try {
        const records = await messageContext(new URLSearchParams({ accountId: accountId!, groupId: groupId!, messageId, before: '0', after: '0' }));
        if (cancelled) return;
        const exact = records.filter(m => m.messageId === messageId && m.accountId === accountId && m.groupId === groupId);
        if (exact.length) {
          // Do not advance the history cursor directly to the sent ID: that
          // could skip other participants' intervening messages.
          outbox.hydrate(exact);
          synchronized.add(messageId);
          void onLoadNewer(false);
        }
      } catch { /* The visible accepted message remains until synchronization. */ }
    }
    if (!cancelled && synchronized.size < ids.length && attempt + 1 < delays.length) timer = setTimeout(() => void reconcile(attempt + 1), delays[attempt + 1]);
  }
  timer = setTimeout(() => void reconcile(0), delays[0]);
});

interface ContextMenuAction {
  id: string;
  label: string;
  disabled?: boolean;
  action: () => void | Promise<void>;
}

const contextMenu = ref<{ x: number; y: number; items: ContextMenuAction[] } | null>(null);

const activeAccount = computed<Account | undefined>(() => accounts.value.find((a) => a.accountId === activeAccountId.value));
const activeGroup = computed<Group | undefined>(() => groups.value.find((g) => g.groupId === activeGroupId.value));

const topbarTitle = computed(() => activeGroup.value?.name ?? t('viewer.selectGroup'));
const topbarMeta = computed(() => {
  const acc = activeAccount.value;
  const grp = activeGroup.value;
  if (!acc || !grp) return '';
  return `${acc.screenName ?? acc.label ?? acc.accountId} · ${t('viewer.messageCount', { count: grp.messageCount ?? 0 })}`;
});

function syncToUrl(): void {
  syncUrlToState(activeAccountId.value, activeGroupId.value, focusMessageId.value);
}

async function loadMessages(options: { focusSearch?: SearchResult['search'] } = {}): Promise<void> {
  const accountId = activeAccountId.value;
  const groupId = activeGroupId.value;
  if (!accountId || !groupId) return;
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

async function selectAccount(accountId: string): Promise<void> {
  const gen = ++accountLoadGen;
  activeAccountId.value = accountId;
  activeGroupId.value = null;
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
  reset();
  focusMessageId.value = null;
  syncToUrl();
  mobileNav.value = null;
  await loadMessages();
}

async function onSetTracked(groupId: string, tracked: boolean): Promise<void> {
  if (!activeAccountId.value) return;
  await setTracked(activeAccountId.value, groupId, tracked);
  const savedGroupId = activeGroupId.value;
  await refreshAccounts();
  // refreshAccounts may reassign activeGroupId if the group was removed;
  // restore the original selection when the group is still present.
  if (savedGroupId && groups.value.some((g) => g.groupId === savedGroupId)) {
    activeGroupId.value = savedGroupId;
  }
  await loadMessages();
}

async function onReorderGroups(groupIds: string[]): Promise<void> {
  const accountId = activeAccountId.value;
  if (!accountId) return;
  const selectedGroupId = activeGroupId.value;
  try {
    await reorderGroups(accountId, groupIds);
    if (selectedGroupId && groups.value.some((group) => group.groupId === selectedGroupId)) {
      activeGroupId.value = selectedGroupId;
    }
    syncToUrl();
  } catch (error) {
    setHint(t('viewer.groupOrderFailed', { error: localizedError(error) }));
  }
}

async function onReorderAccounts(accountIds: string[]): Promise<void> {
  try {
    await reorderAccounts(accountIds);
    syncToUrl();
  } catch (error) {
    setHint(t('viewer.accountOrderFailed', { error: localizedError(error) }));
  }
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
  if (!accountId || !groupId || searchQuery.value || pendingSearchQuery.value) return;
  if (forceBottom) messageListRef.value?.stickToBottom();
  await loadNewer(accountId, groupId);
  if (forceBottom) await loadGroups(accountId);
}

async function onViewInContext(message: Message): Promise<void> {
  if (searchQuery.value) {
    searchQuery.value = '';
  }
  pendingSearchQuery.value = '';
  if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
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
  if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
  // Search-box navigation should load the selected message's context window;
  // retaining a `from:`/Boolean query would issue a fresh search page instead
  // and could leave an older result outside the loaded window.
  searchQuery.value = '';
  pendingSearchQuery.value = '';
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
  const trimmed = q.trim();
  if (trimmed) {
    // Typing only drives the SearchBox dropdown. The potentially expensive
    // full message page is loaded by onSearchQuerySubmit after Enter.
    pendingSearchQuery.value = q;
    if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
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
    } catch (error) {
      setHint(localizedError(error));
    }
  }, 250);
}

async function onSearchQuerySubmit(q: string): Promise<void> {
  const trimmed = q.trim();
  if (!trimmed) return;
  pendingSearchQuery.value = '';
  searchQuery.value = q;
  if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
  if (focusMessageId.value) {
    focusMessageId.value = null;
    syncToUrl();
  }
  reset();
  try {
    await loadMessages();
  } catch (error) {
    setHint(localizedError(error));
  }
}

async function onJumpToDate(date: string): Promise<void> {
  const accountId = activeAccountId.value;
  const groupId = activeGroupId.value;
  if (!accountId || !groupId) return;

  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    setHint(t('viewer.invalidDate'));
    return;
  }
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const normalizedDate = `${year.toString().padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const params = new URLSearchParams({
    accountId,
    groupId,
    from: normalizedDate,
    to: normalizedDate,
  });
  let messageId: string | null;
  try {
    messageId = await jumpToMessage(params);
  } catch (error) {
    setHint(t('viewer.jumpFailed', {
      error: localizedError(error),
    }));
    return;
  }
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
  const accountId = activeAccountId.value;
  const groupId = activeGroupId.value;
  if (!accountId || !groupId) return;
  if (!/^\d+$/u.test(messageId)) {
    setHint(t('viewer.invalidMessageId'));
    return;
  }
  if (searchQuery.value || pendingSearchQuery.value) searchQuery.value = '';
  pendingSearchQuery.value = '';
  if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
  focusMessageId.value = messageId;
  syncToUrl();
  reset();
  try {
    await loadMessages();
  } catch (error) {
    focusMessageId.value = null;
    syncToUrl();
    setHint(t('viewer.messageNotFound', { error: localizedError(error) }));
    try {
      await loadMessages();
    } catch { /* best-effort fallback */ }
  }
}

function onFocusConsumed(): void {
  focusMessageId.value = null;
  syncToUrl();
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  document.body.removeChild(textarea);
}

function openContextMenu(event: MouseEvent, items: ContextMenuAction[]): void {
  contextMenu.value = { x: event.clientX, y: event.clientY, items };
}

function closeContextMenu(): void {
  contextMenu.value = null;
}

function onContextMenuSelect(id: string): void {
  const menu = contextMenu.value;
  const item = menu?.items.find((candidate) => candidate.id === id);
  closeContextMenu();
  if (!item || item.disabled) return;
  Promise.resolve(item.action()).catch((error) => {
    setHint(localizedError(error));
  });
}

function onGroupContextMenu(event: MouseEvent, group: Group): void {
  const tracked = Boolean(Number(group.tracked));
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
  // Selection must be captured now: clicking a menu item collapses it.
  // The copy uses the raw selection (trim only gates whether the item shows).
  const selection = window.getSelection();
  const selectedText = selection ? selection.toString() : '';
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
        const accountId = message.accountId;
        const groupId = message.groupId;
        const sameScope = (): boolean => (
          activeAccountId.value === accountId && activeGroupId.value === groupId
        );
        let replyTarget = message;
        const hasRawContent = typeof message.rawJson?.content === 'string';
        if (message.quote && !hasRawContent) {
          try {
            const params = new URLSearchParams({
              accountId,
              groupId,
              messageId: String(message.messageId),
              before: '0',
              after: '0',
              raw: '1',
            });
            const context = await messageContext(params);
            const fetched = context.find((candidate) => String(candidate.messageId) === String(message.messageId));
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
  if (activeAccount.value?.uid && message.senderUid === activeAccount.value.uid && !message.isRecalled) {
    items.push({
      id: 'recall-message',
      label: t('viewer.recallMessage'),
      action: async () => {
        try {
          await recallMessage(message.accountId, message.groupId, String(message.messageId));
          setHint(t('viewer.recallSuccess'));
          await onLoadNewer(false);
        } catch (error) {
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
    { id: 'copy-message-id', label: t('viewer.copyMessageId'), action: () => copyText(String(message.messageId)) },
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
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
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
  const { accountId, groupId, messageId } = readUrlState();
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
  } catch (error) {
    errorMsg.value = localizedError(error);
  }
}

useWebSocket((event: RealtimeEvent) => {
  if (event.type === 'account-status') {
    handleAccountStatus(event);
    return;
  }

  if (event.accountId !== activeAccountId.value) return;

  if (event.type === 'history-job-updated') {
    if (!activeGroupId.value || event.groupId !== activeGroupId.value) return;
    const outcome = handleHistoryJobUpdate(event, event.accountId, event.groupId);
    void loadGroups(event.accountId).catch(() => undefined);
    if (outcome.shouldRefresh) void onLoadOlder();
    return;
  }

  if (activeGroupId.value && event.groupId !== activeGroupId.value) {
    void loadGroups(activeAccountId.value!).catch(() => undefined);
    return;
  }
  if (event.source === 'history-job') {
    void loadGroups(event.accountId).catch(() => undefined);
    return;
  }
  if (!searchQuery.value && !pendingSearchQuery.value) void onLoadNewer(false);
});

onMounted(() => {
  void loadViewer();
});

onMounted(() => window.addEventListener('keydown', onGlobalKeydown));
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown);
});
onBeforeUnmount(() => { if (searchTimer !== null) clearTimeout(searchTimer); });
watch([activeAccountId, activeGroupId], () => { replyToMessage.value = null; });
watchEffect(() => { document.title = t('viewer.title'); });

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

function onToggleAi(): void {
  aiPanelOpen.value = !aiPanelOpen.value;
  if (aiPanelOpen.value) mobileNav.value = null;
}
</script>

<template>
  <Teleport to="body">
    <div v-if="lightboxUrl" class="lightbox-overlay" @click.self="closeLightbox">
      <button class="lightbox-close" :aria-label="$t('common.close')" @click="closeLightbox">✕</button>
      <img class="lightbox-img" :src="lightboxUrl" alt="" />
    </div>
  </Teleport>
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
        :ai-open="aiPanelOpen"
        @navigate="onNavigateSearch"
        @query-change="onSearchQueryChange"
        @query-submit="onSearchQuerySubmit"
        @jump-to-date="onJumpToDate"
        @jump-to-message-id="onJumpToMessageId"
        @toggle-nav="onToggleNav"
        @toggle-ai="onToggleAi"
      />
      <div class="main-grid">
        <div class="drawer-slot drawer-groups" :class="{ 'drawer-open': mobileNav === 'groups' }">
          <GroupColumn
            :groups="groups"
            :active-group-id="activeGroupId"
            @select="selectGroup"
            @set-tracked="onSetTracked"
            @reorder="onReorderGroups"
            @context-menu="onGroupContextMenu"
          />
        </div>
        <div class="message-column">
          <MessageList
            ref="messageListRef"
            :messages="displayedMessages"
            :loading="initialLoading"
            :focus-message-id="focusMessageId"
            :history-hint="historyHint"
            @load-older="onLoadOlder"
            @load-newer="onLoadNewer"
            @anchor-click="onAnchorClick"
            @context-menu="onMessageContextMenu"
            @focus-consumed="onFocusConsumed"
          />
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
        <div class="ai-slot" :class="{ 'ai-open': aiPanelOpen }">
          <button type="button" class="ai-sheet-close" :aria-label="$t('common.close')" @click="aiPanelOpen = false">✕</button>
          <AiPanel
            :account-id="activeAccountId"
            :group-id="activeGroupId"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.viewer-login-shell {
  display: grid;
  min-height: 100vh;
  place-items: center;
  padding: 24px;
  background:
    radial-gradient(circle at top left, rgb(181 63 55 / 10%), transparent 34%),
    var(--body-bg);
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
  grid-template-columns: 248px minmax(0, 1fr) 360px;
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
.drawer-slot,
.ai-slot {
  display: contents;
  min-width: 0;
  min-height: 0;
}

.ai-sheet-close {
  display: none;
}

@media (max-width: 1180px) and (min-width: 961px) {
  .main-grid {
    grid-template-columns: 190px minmax(0, 1fr) 300px;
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
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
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
  .ai-sheet-close {
    display: flex;
    align-items: center;
    justify-content: center;
    position: absolute;
    top: 8px;
    right: 10px;
    z-index: 2;
    width: 28px;
    height: 28px;
    border: 1px solid var(--color-line);
    border-radius: 7px;
    background: var(--color-surface);
    color: var(--color-muted);
    font-size: 12px;
    cursor: pointer;
  }
}

/* Singleton image lightbox (shared across all AssetRenderer instances) */
.lightbox-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgb(0 0 0 / 82%);
  display: flex;
  align-items: center;
  justify-content: center;
}

.lightbox-img {
  max-width: 92vw;
  max-height: 92vh;
  object-fit: contain;
  border-radius: 6px;
  box-shadow: 0 8px 40px rgb(0 0 0 / 50%);
  display: block;
}

.lightbox-close {
  position: fixed;
  top: 18px;
  right: 22px;
  width: 36px;
  height: 36px;
  border: none;
  border-radius: 50%;
  background: rgb(255 255 255 / 15%);
  /* Always sits on the dark lightbox overlay, so keep it light in both themes. */
  color: #fff;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 140ms ease;
  z-index: 10000;
}

.lightbox-close:hover {
  background: rgb(255 255 255 / 28%);
}
</style>
