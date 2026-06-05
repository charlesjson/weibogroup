const state = {
  accounts: [],
  groups: [],
  activeAccountId: null,
  activeGroupId: null,
  collapsed: false,
  focusMessageId: null,
  extraHistoryLimit: 0,
  loadingOlder: false,
  hasMoreHistory: true,
};

const accountRail = document.querySelector('#accountRail');
const accountList = document.querySelector('#accountList');
const groupList = document.querySelector('#groupList');
const activeTitle = document.querySelector('#activeTitle');
const activeMeta = document.querySelector('#activeMeta');
const messagesEl = document.querySelector('#messages');
const searchInput = document.querySelector('#searchInput');
const searchDropdown = document.querySelector('#searchDropdown');
const collapseAccounts = document.querySelector('#collapseAccounts');
const composerForm = document.querySelector('#composerForm');
const composerInput = document.querySelector('#composerInput');
const composerSend = document.querySelector('#composerSend');
const composerStatus = document.querySelector('#composerStatus');
let socket;
let reloadTimer;
let pendingScrollRestore = null;
let searchRequestToken = 0;
const INITIAL_MESSAGE_LIMIT = 120;
const HISTORY_PAGE_SIZE = 80;

function isNearBottom() {
  const threshold = 80;
  return messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - threshold;
}

function captureScrollRestore() {
  if (state.focusMessageId) return null;
  if (!messagesEl.childElementCount) return null;
  if (isNearBottom()) return null;
  return {
    previousHeight: messagesEl.scrollHeight,
    previousTop: messagesEl.scrollTop,
  };
}

function queueScrollRestore(snapshot) {
  if (!snapshot) return;
  pendingScrollRestore = snapshot;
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
    button.innerHTML = `<div class="search-result-meta">${result.senderName || result.senderUid || '未知发送人'} · ${result.groupName || ''} · ${formatTime(result.messageTime)}</div>
      <div class="search-result-content">${result.content || `[media_type=${result.mediaType ?? 'unknown'}]`}</div>`;
    button.addEventListener('click', async () => {
      hideSearchDropdown();
      searchInput.blur();
      state.activeAccountId = result.accountId;
      state.activeGroupId = result.groupId;
      state.focusMessageId = result.messageId;
      state.extraHistoryLimit = 0;
      state.hasMoreHistory = true;
      syncUrlFromState();
      await refreshCurrentView();
    });
    searchDropdown.append(button);
  }

  searchDropdown.hidden = false;
}

function activeAccount() {
  return state.accounts.find((account) => account.accountId === state.activeAccountId);
}

function activeGroup() {
  return state.groups.find((group) => group.groupId === state.activeGroupId);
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
    text.innerHTML = `<div class="account-name">${account.screenName || account.label || account.accountId}</div>
      <div class="account-meta">${account.groupCount || 0} 个群组 · ${account.messageCount || 0} 条消息</div>`;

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

    const mark = group.active ? '✅' : Number(group.tracked) ? '◌' : '□';
    button.innerHTML = `<span class="tracked-mark">${mark}</span>
      <strong>${group.name}</strong>
      <div class="muted">${group.messageCount || 0} 条 · ${group.lastMessageTime ? formatTime(group.lastMessageTime) : '暂无消息'}</div>`;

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
    wrapper.style.display = 'grid';
    wrapper.style.gridTemplateColumns = '1fr 42px';
    wrapper.style.gap = '6px';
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

function renderMessages(messages) {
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
    if (state.focusMessageId && String(state.focusMessageId) === String(message.messageId)) {
      item.classList.add('message-highlight');
    }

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
    const target = document.querySelector(`#message-${CSS.escape(String(state.focusMessageId))}`);
    if (target) {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      window.setTimeout(() => target.classList.remove('message-highlight'), 3000);
      state.focusMessageId = null;
      syncUrlFromState();
    }
  } else if (pendingScrollRestore) {
    messagesEl.scrollTop = Math.max(0, messagesEl.scrollHeight - pendingScrollRestore.previousHeight + pendingScrollRestore.previousTop);
    pendingScrollRestore = null;
  } else {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

async function loadAccounts() {
  const data = await fetchJson('/api/accounts');
  state.accounts = data.accounts || [];
  if (!state.activeAccountId && state.accounts[0]) state.activeAccountId = state.accounts[0].accountId;
  renderAccounts();
}

async function selectAccount(accountId) {
  state.activeAccountId = accountId;
  state.activeGroupId = null;
  state.extraHistoryLimit = 0;
  state.hasMoreHistory = true;
  renderAccounts();
  await loadGroups(accountId);
  state.activeGroupId = state.groups[0]?.groupId || null;
  renderGroups();
  updateComposer();
  syncUrlFromState();
  await loadMessages();
}

async function selectGroup(groupId) {
  state.activeGroupId = groupId;
  state.extraHistoryLimit = 0;
  state.hasMoreHistory = true;
  renderGroups();
  updateComposer();
  syncUrlFromState();
  await loadMessages();
}

async function loadMessages() {
  const account = activeAccount();
  const group = activeGroup();
  if (!account) return;
  activeTitle.textContent = group ? group.name : account.screenName || account.label || account.accountId;
  activeMeta.textContent = group
    ? `${account.screenName || account.label || account.accountId} · ${group.messageCount || 0} 条消息`
    : '展示该账号所有已抓取消息';

  const hasFocusedMessage = Boolean(group && state.focusMessageId);
  const params = new URLSearchParams({ accountId: account.accountId });
  let data;
  if (hasFocusedMessage) {
    params.set('groupId', group.groupId);
    params.set('messageId', state.focusMessageId);
    data = await fetchJson(`/api/message-context?${params.toString()}`);
  } else {
    params.set('limit', String(INITIAL_MESSAGE_LIMIT + state.extraHistoryLimit));
    if (group) params.set('groupId', group.groupId);
    if (searchInput.value.trim()) params.set('q', searchInput.value.trim());
    data = await fetchJson(`/api/messages?${params.toString()}`);
  }
  renderMessages(data.messages || []);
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

async function refreshCurrentView() {
  const accountId = state.activeAccountId;
  const currentGroupId = state.activeGroupId;
  const preservedScroll = captureScrollRestore();
  await loadAccounts();
  if (!accountId) return;
  state.activeAccountId = state.accounts.some((account) => account.accountId === accountId)
    ? accountId
    : state.accounts[0]?.accountId || null;
  await loadGroups(state.activeAccountId);
  state.activeGroupId = state.groups.some((group) => group.groupId === currentGroupId)
    ? currentGroupId
    : state.groups[0]?.groupId || null;
  renderAccounts();
  renderGroups();
  updateComposer();
  syncUrlFromState();
  if (!pendingScrollRestore && preservedScroll) queueScrollRestore(preservedScroll);
  await loadMessages();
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
    await refreshCurrentView();
  } catch (error) {
    composerStatus.textContent = `发送失败：${error.message}`;
  } finally {
    updateComposer();
  }
}

async function loadOlderHistoryIfNeeded() {
  const account = activeAccount();
  const group = activeGroup();
  if (!account || !group || state.loadingOlder || !state.hasMoreHistory || state.focusMessageId) return;
  if (messagesEl.scrollTop > 24) return;

  state.loadingOlder = true;
  const previousHeight = messagesEl.scrollHeight;
  const previousTop = messagesEl.scrollTop;

  try {
    const visibleCount = INITIAL_MESSAGE_LIMIT + state.extraHistoryLimit;
    const totalLoaded = Number(group.messageCount || 0);
    if (totalLoaded > visibleCount) {
      state.extraHistoryLimit += Math.min(HISTORY_PAGE_SIZE, totalLoaded - visibleCount);
      queueScrollRestore({ previousHeight, previousTop });
      await loadMessages();
      return;
    }

    const result = await fetchJson('/api/messages/history-more', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accountId: account.accountId,
        groupId: group.groupId,
        count: HISTORY_PAGE_SIZE,
      }),
    });

    if (Number(result.fetched || 0) > 0) {
      state.extraHistoryLimit += Number(result.fetched || 0);
      await loadGroups(state.activeAccountId);
      renderGroups();
      queueScrollRestore({ previousHeight, previousTop });
      await loadMessages();
    }

    if (Number(result.fetched || 0) === 0 || result.exhausted) {
      state.hasMoreHistory = false;
    }
  } catch (error) {
    console.error('load older history failed', error);
  } finally {
    state.loadingOlder = false;
  }
}

function scheduleRefresh() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    void refreshCurrentView().catch((error) => {
      messagesEl.innerHTML = `<div class="error-state">实时刷新失败：${error.message}</div>`;
    });
  }, 150);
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
    scheduleRefresh();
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
  await selectAccount(state.activeAccountId);
}

async function deleteCurrentMessages() {
  const account = activeAccount();
  if (!account) return;
  const group = activeGroup();
  const scope = group ? `群组「${group.name}」` : `账号「${account.screenName || account.label || account.accountId}」`;
  if (!confirm(`确认删除${scope}的已抓取消息？`)) return;
  const params = new URLSearchParams({ accountId: account.accountId });
  if (group) params.set('groupId', group.groupId);
  await fetchJson(`/api/admin/messages?${params.toString()}`, { method: 'DELETE' });
  await loadAccounts();
  await selectAccount(account.accountId);
}

let searchTimer;
searchInput.addEventListener('input', () => {
  if (searchInput.value.trim() && state.focusMessageId) {
    state.focusMessageId = null;
    syncUrlFromState();
  }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.extraHistoryLimit = 0;
    state.hasMoreHistory = true;
    void loadMessages();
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
});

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
      renderAccounts();
      await loadGroups(state.activeAccountId);
      if (!state.activeGroupId) state.activeGroupId = state.groups[0]?.groupId || null;
      renderGroups();
      updateComposer();
      syncUrlFromState();
      await loadMessages();
    } else {
      messagesEl.innerHTML = '<div class="empty-state">请先在管理后台添加账号</div>';
      updateComposer();
    }
    connectRealtime();
  } catch (error) {
    messagesEl.innerHTML = `<div class="error-state">加载失败：${error.message}</div>`;
    updateComposer();
  }
}

init();
