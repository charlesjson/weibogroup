const state = {
  accounts: [],
  groups: [],
  activeAccountId: null,
  activeGroupId: null,
  collapsed: false,
  focusMessageId: null,
  loadedMessages: [],
  oldestLoadedMessageId: null,
  newestLoadedMessageId: null,
  loadingOlder: false,
  loadingNewer: false,
  hasMoreHistory: true,
};

const accountRail = document.querySelector('#accountRail');
const accountList = document.querySelector('#accountList');
const groupList = document.querySelector('#groupList');
const activeTitle = document.querySelector('#activeTitle');
const activeMeta = document.querySelector('#activeMeta');
const historyHint = document.querySelector('#historyHint');
const messagesEl = document.querySelector('#messages');
const searchInput = document.querySelector('#searchInput');
const searchDropdown = document.querySelector('#searchDropdown');
const collapseAccounts = document.querySelector('#collapseAccounts');
const composerForm = document.querySelector('#composerForm');
const composerInput = document.querySelector('#composerInput');
const composerSend = document.querySelector('#composerSend');
const composerStatus = document.querySelector('#composerStatus');

let socket;
let searchRequestToken = 0;
let restoreScrollSnapshot = null;
let lastTopLoadAt = 0;
let lastBottomLoadAt = 0;

const INITIAL_MESSAGE_LIMIT = 120;
const HISTORY_PAGE_SIZE = 80;

function compareMessages(a, b) {
  const timeA = Number(a.messageTime || 0);
  const timeB = Number(b.messageTime || 0);
  if (timeA !== timeB) return timeA - timeB;
  const idA = BigInt(String(a.messageId));
  const idB = BigInt(String(b.messageId));
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function isNearBottom() {
  const threshold = 80;
  return messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - threshold;
}

function currentMessageLink(message) {
  const url = new URL(window.location.href);
  url.searchParams.set('accountId', message.accountId);
  url.searchParams.set('groupId', message.groupId);
  url.searchParams.set('messageId', message.messageId);
  return url.toString();
}

function fallbackAvatar(label) {
  const text = encodeURIComponent((label || '?').slice(0, 1));
  return `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='84' height='84'%3E%3Crect width='84' height='84' fill='%23dcefe8'/%3E%3Ctext x='42' y='51' text-anchor='middle' font-size='32' fill='%230f6b5c'%3E${text}%3C/text%3E%3C/svg%3E`;
}

function formatTime(seconds) {
  if (!seconds) return '未知时间';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(Number(seconds) * 1000));
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `${response.status} ${response.statusText}`);
  }
  return response.json();
}

function activeAccount() {
  return state.accounts.find((account) => account.accountId === state.activeAccountId);
}

function activeGroup() {
  return state.groups.find((group) => group.groupId === state.activeGroupId);
}

function setHistoryHint(text = '') {
  if (!text) {
    historyHint.hidden = true;
    historyHint.textContent = '';
    return;
  }
  historyHint.hidden = false;
  historyHint.textContent = text;
}

function syncStateFromUrl() {
  const url = new URL(window.location.href);
  state.activeAccountId = url.searchParams.get('accountId') || state.activeAccountId;
  state.activeGroupId = url.searchParams.get('groupId') || state.activeGroupId;
  state.focusMessageId = url.searchParams.get('messageId');
}

function syncUrlFromState() {
  const url = new URL(window.location.href);
  if (state.activeAccountId) url.searchParams.set('accountId', state.activeAccountId);
  else url.searchParams.delete('accountId');
  if (state.activeGroupId) url.searchParams.set('groupId', state.activeGroupId);
  else url.searchParams.delete('groupId');
  if (state.focusMessageId) url.searchParams.set('messageId', state.focusMessageId);
  else url.searchParams.delete('messageId');
  window.history.replaceState({}, '', url);
}

function resetLoadedMessages() {
  state.loadedMessages = [];
  state.oldestLoadedMessageId = null;
  state.newestLoadedMessageId = null;
  state.hasMoreHistory = true;
}

function setLoadedMessages(messages, mode = 'replace') {
  if (mode === 'replace') {
    state.loadedMessages = [...messages].sort(compareMessages);
  } else {
    const merged = new Map(state.loadedMessages.map((message) => [String(message.messageId), message]));
    for (const message of messages) merged.set(String(message.messageId), message);
    state.loadedMessages = [...merged.values()].sort(compareMessages);
  }
  state.oldestLoadedMessageId = state.loadedMessages[0]?.messageId || null;
  state.newestLoadedMessageId = state.loadedMessages.at(-1)?.messageId || null;
}

function captureScrollRestore() {
  if (!messagesEl.childElementCount || isNearBottom()) return null;
  return {
    previousHeight: messagesEl.scrollHeight,
    previousTop: messagesEl.scrollTop,
  };
}

function queueScrollRestore(snapshot) {
  restoreScrollSnapshot = snapshot;
}

function maybeTriggerOlderFromTopIntent() {
  const now = Date.now();
  if (now - lastTopLoadAt < 800) return;
  lastTopLoadAt = now;
  void loadOlderHistoryIfNeeded();
}

function maybeTriggerNewerFromBottomIntent() {
  const now = Date.now();
  if (now - lastBottomLoadAt < 800) return;
  lastBottomLoadAt = now;
  void loadNewerMessages(false);
}

function hideSearchDropdown() {
  searchDropdown.hidden = true;
  searchDropdown.replaceChildren();
}

function renderSearchDropdown(results) {
  searchDropdown.replaceChildren();
  if (!results.length) {
    hideSearchDropdown();
    return;
  }

  for (const result of results) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'search-result';
    const resultMeta = document.createElement('div');
    resultMeta.className = 'search-result-meta';
    resultMeta.textContent = `${result.senderName || result.senderUid || '未知发送人'} · ${result.groupName || ''} · ${formatTime(result.messageTime)}`;
    const resultContent = document.createElement('div');
    resultContent.className = 'search-result-content';
    resultContent.textContent = result.content || `[media_type=${result.mediaType ?? 'unknown'}]`;
    button.append(resultMeta, resultContent);
    button.addEventListener('click', async () => {
      hideSearchDropdown();
      searchInput.value = '';
      searchInput.blur();
      state.activeAccountId = result.accountId;
      state.activeGroupId = result.groupId;
      state.focusMessageId = result.messageId;
      resetLoadedMessages();
      syncUrlFromState();
      await refreshCurrentView(true);
    });
    searchDropdown.append(button);
  }

  searchDropdown.hidden = false;
}

function updateComposer() {
  const account = activeAccount();
  const group = activeGroup();
  const enabled = Boolean(account && group);
  composerInput.disabled = !enabled;
  composerSend.disabled = !enabled;
  composerInput.placeholder = enabled ? `发送到 ${group.name}` : '选择群组后可发送文本消息';
  composerStatus.textContent = enabled ? `发送到 ${group.name}` : '仅支持发送文本消息';
}

function renderAccounts() {
  accountList.replaceChildren();
  for (const account of state.accounts) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `account-button${account.accountId === state.activeAccountId ? ' active' : ''}`;
    button.title = account.screenName || account.label || account.accountId;
    button.addEventListener('click', () => selectAccount(account.accountId));

    const avatar = document.createElement('img');
    avatar.className = 'avatar';
    avatar.src = account.avatarUrl || fallbackAvatar(account.screenName || account.label || account.accountId);
    avatar.alt = account.screenName || account.accountId;

    const text = document.createElement('div');
    text.className = 'account-text';
    const accountNameEl = document.createElement('div');
    accountNameEl.className = 'account-name';
    accountNameEl.textContent = account.screenName || account.label || account.accountId;
    const accountMetaEl = document.createElement('div');
    accountMetaEl.className = 'account-meta';
    accountMetaEl.textContent = `${account.groupCount || 0} 个群组 · ${account.messageCount || 0} 条消息`;
    text.append(accountNameEl, accountMetaEl);

    button.append(avatar, text);
    accountList.append(button);
  }
}

function renderGroups() {
  groupList.replaceChildren();
  if (!state.groups.length) {
    groupList.innerHTML = '<div class="empty-state">该账号还没有同步群组</div>';
    return;
  }

  for (const group of state.groups) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `group-button${group.groupId === state.activeGroupId ? ' active' : ''}`;
    button.addEventListener('click', () => selectGroup(group.groupId));

    const trackedMark = document.createElement('span');
    trackedMark.className = 'tracked-mark';
    trackedMark.textContent = group.active ? '✅' : Number(group.tracked) ? '◌' : '□';
    const groupNameEl = document.createElement('strong');
    groupNameEl.textContent = group.name;
    const groupMetaEl = document.createElement('div');
    groupMetaEl.className = 'muted';
    groupMetaEl.textContent = `${group.messageCount || 0} 条 · ${group.lastMessageTime ? formatTime(group.lastMessageTime) : '暂无消息'}`;
    button.append(trackedMark, groupNameEl, groupMetaEl);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'icon-button';
    toggle.title = Number(group.tracked) ? '停止抓取' : '开始抓取';
    toggle.textContent = Number(group.tracked) ? '停' : '抓';
    toggle.addEventListener('click', async (event) => {
      event.stopPropagation();
      await setTracked(group.groupId, !Number(group.tracked));
    });

    const wrapper = document.createElement('div');
    wrapper.className = 'group-row';
    wrapper.append(button, toggle);
    groupList.append(wrapper);
  }
}

function proxiedAssetUrl(accountId, url) {
  return `/api/assets/proxy?accountId=${encodeURIComponent(accountId)}&url=${encodeURIComponent(url)}`;
}

function shouldProxyAsset(asset, url) {
  try {
    const parsed = new URL(url);
    if (asset.assetType === 'fid' || asset.assetType === 'image') return true;
    if (parsed.hostname === 'upload.api.weibo.com') return true;
    if (parsed.hostname.endsWith('.sinaimg.cn')) return true;
    return false;
  } catch {
    return false;
  }
}

function renderAssets(message, assets) {
  const useful = assets.filter((asset) => {
    if (!asset.url) return false;
    if (asset.assetType === 'content_url') return false;
    if (asset.assetType === 'weibo_status' && !asset.title) return false;
    return true;
  });
  if (!useful.length) return null;
  const wrapper = document.createElement('div');
  wrapper.className = 'assets';
  const seen = new Set();

  for (const asset of useful) {
    const url = asset.url;
    if (!url) continue;
    const displayUrl = shouldProxyAsset(asset, url) ? proxiedAssetUrl(message.accountId, url) : url;
    const dedupeKey = `${asset.assetType}:${displayUrl}:${asset.title || ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const link = document.createElement('a');
    link.className = 'asset';
    link.href = displayUrl;
    link.target = '_blank';
    link.rel = 'noreferrer';

    if (asset.assetType === 'image' || asset.assetType === 'fid' || /\.(gif|png|jpe?g|webp)(?:[?#].*)?$/i.test(url)) {
      const image = document.createElement('img');
      image.className = 'asset-image';
      image.loading = 'lazy';
      image.src = displayUrl;
      image.alt = asset.title || asset.assetKey;
      link.append(image);
    } else {
      link.textContent = asset.title || url;
    }
    wrapper.append(link);
  }

  return wrapper.childElementCount ? wrapper : null;
}

function renderMessages() {
  const wasNearBottom = !restoreScrollSnapshot && !state.focusMessageId && isNearBottom();
  const messages = state.loadedMessages;
  messagesEl.replaceChildren();
  if (!messages.length) {
    messagesEl.innerHTML = '<div class="empty-state">没有匹配消息</div>';
    return;
  }

  for (const message of messages) {
    const isSystem = message.messageKind === 'system_notice' || Number(message.isSystem) === 1;
    const item = document.createElement('article');
    item.className = isSystem ? 'message system-message' : 'message';
    item.id = `message-${message.messageId}`;
    if (state.focusMessageId && String(state.focusMessageId) === String(message.messageId)) item.classList.add('message-highlight');

    if (isSystem) {
      const notice = document.createElement('div');
      notice.className = 'system-notice';
      const label = document.createElement('span');
      label.className = 'system-label';
      label.textContent = '系统提示';
      const time = document.createElement('span');
      time.className = 'message-time';
      time.textContent = formatTime(message.messageTime);
      const content = document.createElement('div');
      content.className = 'system-content';
      content.textContent = message.content || '[系统提示]';
      notice.append(label, time, content);
      item.append(notice);
      messagesEl.append(item);
      continue;
    }

    const avatar = document.createElement('img');
    avatar.className = 'avatar';
    avatar.loading = 'lazy';
    avatar.src = message.senderAvatarUrl || fallbackAvatar(message.senderName || message.senderUid);
    avatar.alt = message.senderName || message.senderUid || '发送人';

    const body = document.createElement('div');
    const head = document.createElement('div');
    head.className = 'message-head';
    const sender = document.createElement('span');
    sender.className = 'sender';
    sender.textContent = message.senderName || message.senderUid || '未知发送人';

    const time = document.createElement('span');
    time.className = 'message-time';
    time.textContent = formatTime(message.messageTime);

    const groupName = document.createElement('span');
    groupName.className = 'muted';
    groupName.textContent = message.groupName || '';

    const anchor = document.createElement('a');
    anchor.className = 'message-anchor';
    anchor.href = currentMessageLink(message);
    anchor.textContent = '#';
    anchor.title = '复制或打开这条消息的链接';
    anchor.addEventListener('click', async (event) => {
      event.preventDefault();
      const target = document.querySelector(`#message-${CSS.escape(String(message.messageId))}`);
      if (target) {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        target.classList.add('message-highlight');
        window.setTimeout(() => target.classList.remove('message-highlight'), 3000);
        return;
      }
      state.activeAccountId = message.accountId;
      state.activeGroupId = message.groupId;
      state.focusMessageId = message.messageId;
      resetLoadedMessages();
      syncUrlFromState();
      await refreshCurrentView(true);
    });

    head.append(sender, time, groupName, anchor);

    const content = document.createElement('div');
    content.className = 'message-content';
    content.textContent = message.content || `[media_type=${message.mediaType ?? 'unknown'}]`;

    body.append(head, content);
    const assets = renderAssets(message, message.assets || []);
    if (assets) body.append(assets);
    item.append(avatar, body);
    messagesEl.append(item);
  }

  if (state.focusMessageId) {
    const focusId = state.focusMessageId;
    state.focusMessageId = null;
    restoreScrollSnapshot = null;
    syncUrlFromState();
    requestAnimationFrame(() => {
      const target = document.querySelector(`#message-${CSS.escape(String(focusId))}`);
      if (target) {
        target.scrollIntoView({ block: 'center', behavior: 'instant' });
        window.setTimeout(() => target.classList.remove('message-highlight'), 3000);
      }
    });
  } else if (restoreScrollSnapshot) {
    messagesEl.scrollTop = Math.max(0, messagesEl.scrollHeight - restoreScrollSnapshot.previousHeight + restoreScrollSnapshot.previousTop);
    restoreScrollSnapshot = null;
  } else if (wasNearBottom) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

async function loadAccounts() {
  const data = await fetchJson('/api/accounts');
  state.accounts = data.accounts || [];
  if (!state.activeAccountId && state.accounts[0]) state.activeAccountId = state.accounts[0].accountId;
  renderAccounts();
}

async function loadGroups(accountId = state.activeAccountId) {
  if (!accountId) {
    state.groups = [];
    renderGroups();
    return;
  }
  const data = await fetchJson(`/api/accounts/${encodeURIComponent(accountId)}/groups`);
  state.groups = data.groups || [];
}

async function fetchInitialWindow() {
  const account = activeAccount();
  const group = activeGroup();
  if (!account || !group) return;
  activeTitle.textContent = group.name;
  activeMeta.textContent = `${account.screenName || account.label || account.accountId} · ${group.messageCount || 0} 条消息`;

  if (state.focusMessageId) {
    const params = new URLSearchParams({
      accountId: account.accountId,
      groupId: group.groupId,
      messageId: state.focusMessageId,
    });
    const data = await fetchJson(`/api/message-context?${params.toString()}`);
    setLoadedMessages(data.messages || [], 'replace');
    renderMessages();
    return;
  }

  if (searchInput.value.trim()) {
    const params = new URLSearchParams({
      accountId: account.accountId,
      groupId: group.groupId,
      q: searchInput.value.trim(),
      limit: String(INITIAL_MESSAGE_LIMIT),
    });
    const data = await fetchJson(`/api/messages?${params.toString()}`);
    setLoadedMessages(data.messages || [], 'replace');
    renderMessages();
    return;
  }

  const params = new URLSearchParams({
    accountId: account.accountId,
    groupId: group.groupId,
    limit: String(INITIAL_MESSAGE_LIMIT),
  });
  const data = await fetchJson(`/api/messages/window?${params.toString()}`);
  setLoadedMessages(data.messages || [], 'replace');
  renderMessages();
}

async function refreshCurrentView(resetWindow = false) {
  const accountId = state.activeAccountId;
  const groupId = state.activeGroupId;
  const preserved = captureScrollRestore();
  await loadAccounts();
  if (!accountId) return;
  state.activeAccountId = state.accounts.some((account) => account.accountId === accountId) ? accountId : state.accounts[0]?.accountId || null;
  await loadGroups(state.activeAccountId);
  state.activeGroupId = state.groups.some((group) => group.groupId === groupId) ? groupId : state.groups[0]?.groupId || null;
  renderAccounts();
  renderGroups();
  updateComposer();
  syncUrlFromState();
  if (preserved) queueScrollRestore(preserved);
  if (resetWindow || !state.loadedMessages.length || searchInput.value.trim() || state.focusMessageId) {
    await fetchInitialWindow();
  } else {
    renderMessages();
  }
}

async function selectAccount(accountId) {
  state.activeAccountId = accountId;
  state.activeGroupId = null;
  resetLoadedMessages();
  setHistoryHint('');
  await loadGroups(accountId);
  state.activeGroupId = state.groups[0]?.groupId || null;
  renderAccounts();
  renderGroups();
  updateComposer();
  syncUrlFromState();
  await fetchInitialWindow();
}

async function selectGroup(groupId) {
  state.activeGroupId = groupId;
  resetLoadedMessages();
  setHistoryHint('');
  renderGroups();
  updateComposer();
  syncUrlFromState();
  await fetchInitialWindow();
}

async function loadOlderHistoryIfNeeded() {
  const account = activeAccount();
  const group = activeGroup();
  if (!account || !group || state.loadingOlder || !state.hasMoreHistory || state.focusMessageId || searchInput.value.trim()) return;
  if (messagesEl.scrollTop > 24 || !state.oldestLoadedMessageId) return;

  state.loadingOlder = true;
  const snapshot = { previousHeight: messagesEl.scrollHeight, previousTop: messagesEl.scrollTop };

  try {
    const params = new URLSearchParams({
      accountId: account.accountId,
      groupId: group.groupId,
      beforeMessageId: state.oldestLoadedMessageId,
      limit: String(HISTORY_PAGE_SIZE),
    });
    let data = await fetchJson(`/api/messages/window?${params.toString()}`);
    let older = data.messages || [];

    if (!older.length) {
      const result = await fetchJson('/api/messages/history-more', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accountId: account.accountId,
          groupId: group.groupId,
          count: HISTORY_PAGE_SIZE,
        }),
      });
      await loadGroups(state.activeAccountId);
      renderGroups();
      if (result.ok === false) {
        setHistoryHint(`历史抓取失败：${result.error || '未知错误'}，可稍后再试`);
        return;
      }
      if (Number(result.fetched || 0) === 0 || result.exhausted) {
        state.hasMoreHistory = false;
        setHistoryHint('已经没有更早的消息了');
      } else {
        setHistoryHint('');
      }
      data = await fetchJson(`/api/messages/window?${params.toString()}`);
      older = data.messages || [];
    }

    if (older.length) {
      setHistoryHint('');
      setLoadedMessages(older, 'merge');
      queueScrollRestore(snapshot);
      renderMessages();
    }
  } catch (error) {
    console.error('load older history failed', error);
  } finally {
    state.loadingOlder = false;
  }
}

async function loadNewerMessages(forceStickBottom = false) {
  const account = activeAccount();
  const group = activeGroup();
  if (!account || !group || state.loadingNewer || searchInput.value.trim() || !state.newestLoadedMessageId) return;

  state.loadingNewer = true;
  try {
    const params = new URLSearchParams({
      accountId: account.accountId,
      groupId: group.groupId,
      afterMessageId: state.newestLoadedMessageId,
      limit: String(HISTORY_PAGE_SIZE),
    });
    const data = await fetchJson(`/api/messages/window?${params.toString()}`);
    const newer = data.messages || [];
    if (newer.length) {
      const stickBottom = forceStickBottom || isNearBottom();
      setLoadedMessages(newer, 'merge');
      renderMessages();
      if (stickBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
      await loadGroups(state.activeAccountId);
      renderGroups();
    }
  } catch (error) {
    console.error('load newer messages failed', error);
  } finally {
    state.loadingNewer = false;
  }
}

async function searchSuggestions() {
  const keyword = searchInput.value.trim();
  const account = activeAccount();
  const group = activeGroup();
  if (!keyword || !account) {
    hideSearchDropdown();
    return;
  }

  const token = ++searchRequestToken;
  const params = new URLSearchParams({
    accountId: account.accountId,
    q: keyword,
    limit: '12',
  });
  if (group) params.set('groupId', group.groupId);

  try {
    const data = await fetchJson(`/api/message-search?${params.toString()}`);
    if (token !== searchRequestToken) return;
    renderSearchDropdown(data.messages || []);
  } catch {
    if (token !== searchRequestToken) return;
    hideSearchDropdown();
  }
}

async function sendMessage() {
  const account = activeAccount();
  const group = activeGroup();
  const content = composerInput.value.trim();
  if (!account || !group || !content) return;

  composerInput.disabled = true;
  composerSend.disabled = true;
  composerStatus.textContent = '发送中...';

  try {
    await fetchJson('/api/messages/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accountId: account.accountId,
        groupId: group.groupId,
        content,
      }),
    });
    composerInput.value = '';
    composerStatus.textContent = '已发送';
    await loadNewerMessages(true);
  } catch (error) {
    composerStatus.textContent = `发送失败：${error.message}`;
  } finally {
    updateComposer();
  }
}

function connectRealtime() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${protocol}//${window.location.host}/ws`);

  socket.addEventListener('message', (event) => {
    const payload = JSON.parse(event.data);
    if (payload.type !== 'group-updated') return;
    if (payload.accountId !== state.activeAccountId) return;
    if (state.activeGroupId && payload.groupId !== state.activeGroupId) {
      void loadGroups(state.activeAccountId).then(renderGroups).catch(() => undefined);
      return;
    }
    if (!searchInput.value.trim()) {
      if (isNearBottom()) void loadNewerMessages(true);
      else void loadGroups(state.activeAccountId).then(renderGroups).catch(() => undefined);
    }
  });

  socket.addEventListener('close', () => {
    window.setTimeout(connectRealtime, 3000);
  });
}

async function setTracked(groupId, tracked) {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(state.activeAccountId)}/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tracked }),
  });
  await refreshCurrentView(true);
}

let searchTimer;
searchInput.addEventListener('input', () => {
  if (searchInput.value.trim() && state.focusMessageId) {
    state.focusMessageId = null;
    syncUrlFromState();
  }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    resetLoadedMessages();
    void fetchInitialWindow();
    void searchSuggestions();
  }, 250);
});
searchInput.addEventListener('focus', () => {
  if (searchInput.value.trim()) void searchSuggestions();
});
searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    hideSearchDropdown();
    searchInput.blur();
  }
});

document.addEventListener('click', (event) => {
  if (event.target === searchInput || searchDropdown.contains(event.target)) return;
  hideSearchDropdown();
});

messagesEl.addEventListener('scroll', () => {
  void loadOlderHistoryIfNeeded();
  if (isNearBottom()) void loadNewerMessages(false);
});
messagesEl.addEventListener('wheel', (event) => {
  if (event.deltaY < 0 && messagesEl.scrollTop <= 0) {
    maybeTriggerOlderFromTopIntent();
  }
  if (event.deltaY > 0 && isNearBottom()) {
    maybeTriggerNewerFromBottomIntent();
  }
}, { passive: true });

composerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  await sendMessage();
});

composerInput.addEventListener('keydown', async (event) => {
  if (event.key !== 'Enter' || event.shiftKey) return;
  event.preventDefault();
  await sendMessage();
});

collapseAccounts.addEventListener('click', () => {
  state.collapsed = !state.collapsed;
  accountRail.classList.toggle('collapsed', state.collapsed);
  collapseAccounts.textContent = state.collapsed ? '⇥' : '⇤';
});

async function init() {
  try {
    syncStateFromUrl();
    await loadAccounts();
    if (state.activeAccountId) {
      await loadGroups(state.activeAccountId);
      if (!state.activeGroupId) state.activeGroupId = state.groups[0]?.groupId || null;
      renderAccounts();
      renderGroups();
      updateComposer();
      syncUrlFromState();
      await fetchInitialWindow();
    } else {
      messagesEl.innerHTML = '<div class="empty-state">请先在管理后台添加账号</div>';
      updateComposer();
    }
    connectRealtime();
  } catch (error) {
    const errEl = document.createElement('div');
    errEl.className = 'error-state';
    errEl.textContent = `加载失败：${error.message}`;
    messagesEl.replaceChildren(errEl);
    updateComposer();
  }
}

init();
