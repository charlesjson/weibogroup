<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, onBeforeUnmount, watch, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import AccountRail from './AccountRail.vue';
import GroupColumn from './GroupColumn.vue';
import TopBar from './TopBar.vue';
import MessageList from './MessageList.vue';
import Composer from './Composer.vue';
import ContextMenu from './ContextMenu.vue';
import LocaleSwitcher from '../components/LocaleSwitcher.vue';
import { useAccounts } from '../composables/useAccounts';
import { useGroups } from '../composables/useGroups';
import { useMessages } from '../composables/useMessages';
import { useWebSocket } from '../composables/useWebSocket';
import { buildMessageUrl, readUrlState, syncUrlToState } from '../composables/useUrlState';
import { useLightbox } from '../composables/useLightbox';
import { jumpToMessage } from '../api/messages';
import { createAdminSession } from '../api/session';
import { AUTHENTICATION_REQUIRED_EVENT, HttpError } from '../utils/api';
import type { Account, Group, Message, RealtimeEvent, SearchResult } from '../types';

const { accounts, loadAccounts, handleAccountStatus } = useAccounts();
const { groups, loadGroups, setTracked, reorderGroups } = useGroups();
const { messages, historyHint, initialLoading, reset, setHint, fetchWindow, loadOlder, loadNewer, handleHistoryJobUpdate } = useMessages();
const { lightboxUrl, closeLightbox } = useLightbox();
const { t } = useI18n({ useScope: 'global' });

const activeAccountId = ref<string | null>(null);
const activeGroupId = ref<string | null>(null);
const focusMessageId = ref<string | null>(null);
const replyToMessage = ref<Message | null>(null);
const searchQuery = ref('');
const errorMsg = ref('');
const needsLogin = ref(false);
const adminTokenInput = ref('');
const loginBusy = ref(false);
const accountRailCollapsed = ref(false);
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let accountLoadGen = 0;
const messageListRef = ref<InstanceType<typeof MessageList> | null>(null);
const topBarRef = ref<InstanceType<typeof TopBar> | null>(null);
const composerRef = ref<InstanceType<typeof Composer> | null>(null);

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
  const gen = ++accountLoadGen;
  activeAccountId.value = accountId;
  activeGroupId.value = null;
  reset();
  await loadGroups(accountId);
  if (gen !== accountLoadGen) return; // a newer selectAccount call already ran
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
    setHint(t('viewer.groupOrderFailed', { error: error instanceof Error ? error.message : String(error) }));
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
  // Restore the intended group: refreshAccounts may have overwritten it if the group
  // wasn't found in the freshly-loaded list (e.g. cross-account search result)
  activeGroupId.value = result.groupId;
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
      error: error instanceof Error ? error.message : String(error),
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
    setHint(error instanceof Error ? error.message : String(error));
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
  openContextMenu(event, [
    {
      id: 'reply-to-message',
      label: t('viewer.replyToMessage'),
      action: async () => {
        replyToMessage.value = message;
        await nextTick();
        composerRef.value?.focus();
      },
    },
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
  ]);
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
    needsLogin.value = false;
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error);
    needsLogin.value = error instanceof HttpError && error.status === 401;
  }
}

async function loginViewer(): Promise<void> {
  loginBusy.value = true;
  errorMsg.value = '';
  try {
    await createAdminSession(adminTokenInput.value);
    adminTokenInput.value = '';
    needsLogin.value = false;
    await loadViewer();
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error);
  } finally {
    loginBusy.value = false;
  }
}

function requireViewerLogin(): void {
  needsLogin.value = true;
  errorMsg.value = '';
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
  if (!searchQuery.value) void onLoadNewer(false);
});

onMounted(() => {
  window.addEventListener(AUTHENTICATION_REQUIRED_EVENT, requireViewerLogin);
  void loadViewer();
});

onMounted(() => window.addEventListener('keydown', onGlobalKeydown));
onUnmounted(() => {
  window.removeEventListener(AUTHENTICATION_REQUIRED_EVENT, requireViewerLogin);
  window.removeEventListener('keydown', onGlobalKeydown);
});
onBeforeUnmount(() => { if (searchTimer !== null) clearTimeout(searchTimer); });
watch([activeAccountId, activeGroupId], () => { replyToMessage.value = null; });
watchEffect(() => { document.title = t('viewer.title'); });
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

  <div v-if="needsLogin" class="viewer-login-shell">
    <form class="viewer-login-card" @submit.prevent="loginViewer">
      <div class="viewer-login-header">
        <div>
          <div class="viewer-login-kicker">Viewer Session</div>
          <h1>{{ $t('viewer.loginTitle') }}</h1>
        </div>
        <LocaleSwitcher />
      </div>
      <p>{{ $t('viewer.loginHelp') }}</p>
      <label class="viewer-login-field">
        <span>ADMIN_TOKEN</span>
        <input
          v-model="adminTokenInput"
          type="password"
          autocomplete="current-password"
          placeholder="ADMIN_TOKEN"
          required
          :aria-invalid="Boolean(errorMsg)"
        />
      </label>
      <div v-if="errorMsg" class="viewer-login-error" role="alert">{{ errorMsg }}</div>
      <button type="submit" :disabled="loginBusy">
        {{ loginBusy ? $t('viewer.loggingIn') : $t('viewer.login') }}
      </button>
    </form>
  </div>
  <div v-else-if="errorMsg" class="error-banner">{{ $t('common.loadFailed', { error: errorMsg }) }}</div>
  <div v-else class="app-shell" :class="{ 'rail-collapsed': accountRailCollapsed }">
    <AccountRail
      :accounts="accounts"
      :active-account-id="activeAccountId"
      @select="selectAccount"
      @collapsed-change="accountRailCollapsed = $event"
    />
    <div class="workspace">
      <TopBar
        ref="topBarRef"
        :title="topbarTitle"
        :meta="topbarMeta"
        :account-id="activeAccountId"
        :group-id="activeGroupId"
        @navigate="onNavigateSearch"
        @query-change="onSearchQueryChange"
        @jump-to-date="onJumpToDate"
      />
      <div class="main-grid">
        <GroupColumn
          :groups="groups"
          :active-group-id="activeGroupId"
          @select="selectGroup"
          @set-tracked="onSetTracked"
          @reorder="onReorderGroups"
          @context-menu="onGroupContextMenu"
        />
        <div class="message-column">
          <MessageList
            ref="messageListRef"
            :messages="messages"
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
  grid-template-columns: 248px minmax(0, 1fr);
  min-height: 0;
}

.message-column {
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  min-height: 0;
}

/* Tablet / small laptop: tighten the rails so the 3 columns still fit. */
@media (max-width: 960px) {
  .app-shell {
    grid-template-columns: auto minmax(0, 1fr);
  }
  .app-shell.rail-collapsed {
    grid-template-columns: 60px minmax(0, 1fr);
  }
  .main-grid {
    grid-template-columns: 190px minmax(0, 1fr);
  }
}

/* Phone: stack into a single scrolling column. The fixed-height chat layout is
   relaxed so the page scrolls naturally instead of clipping. */
@media (max-width: 640px) {
  .app-shell {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
    min-height: 100dvh;
  }
  .app-shell.rail-collapsed {
    grid-template-columns: minmax(0, 1fr);
  }
  .main-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .message-column {
    /* Give the message list a usable viewport-relative height since the shell
       is no longer a fixed-height grid here. */
    min-height: 70dvh;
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
