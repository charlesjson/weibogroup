const state = {
  accounts: [],
  groupsByAccount: new Map(),
};

const accountForm = document.querySelector('#accountForm');
const adminAccounts = document.querySelector('#adminAccounts');

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `${response.status} ${response.statusText}`);
  }
  return response.json();
}

function formatTime(seconds) {
  if (!seconds) return '暂无消息';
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

async function loadAccounts() {
  const data = await fetchJson('/api/accounts');
  state.accounts = data.accounts || [];
  await Promise.all(state.accounts.map(loadGroups));
  renderAccounts();
}

async function loadGroups(account) {
  const data = await fetchJson(`/api/accounts/${encodeURIComponent(account.accountId)}/groups`);
  state.groupsByAccount.set(account.accountId, data.groups || []);
}

async function setTracked(accountId, groupId, tracked) {
  await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tracked }),
  });
  const account = state.accounts.find((item) => item.accountId === accountId);
  if (account) await loadGroups(account);
  renderAccounts();
}

async function deleteMessages(accountId, groupId, label) {
  if (!confirm(`确认删除「${label}」的已抓取消息？`)) return;
  const params = new URLSearchParams({ accountId });
  if (groupId) params.set('groupId', groupId);
  await fetchJson(`/api/admin/messages?${params.toString()}`, { method: 'DELETE' });
  await loadAccounts();
}

function renderAccounts() {
  adminAccounts.replaceChildren();
  if (!state.accounts.length) {
    adminAccounts.innerHTML = '<div class="empty-state">还没有账号，先添加一个账号</div>';
    return;
  }

  for (const account of state.accounts) {
    const card = document.createElement('section');
    card.className = 'admin-card';

    const groups = state.groupsByAccount.get(account.accountId) || [];
    const header = document.createElement('div');
    header.className = 'admin-card-head';
    const info = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'account-name';
    nameEl.textContent = account.screenName || account.label || account.accountId;
    const metaEl = document.createElement('div');
    metaEl.className = 'account-meta';
    metaEl.textContent = `${account.accountId} · ${account.groupCount || 0} 个群组 · ${account.messageCount || 0} 条消息`;
    const profileEl = document.createElement('div');
    profileEl.className = 'account-meta';
    profileEl.textContent = `Profile: ${account.profileDir || '-'}`;
    info.append(nameEl, metaEl, profileEl);
    header.append(info);

    const deleteAccountMessages = document.createElement('button');
    deleteAccountMessages.type = 'button';
    deleteAccountMessages.className = 'danger-button';
    deleteAccountMessages.textContent = '删除账号消息';
    deleteAccountMessages.addEventListener('click', () => deleteMessages(account.accountId, null, account.screenName || account.label || account.accountId));
    header.append(deleteAccountMessages);

    const body = document.createElement('div');
    body.className = 'admin-groups';

    if (!groups.length) {
      body.innerHTML = '<div class="empty-state compact-empty">该账号还没有同步到群组</div>';
    } else {
      for (const group of groups) {
        const row = document.createElement('div');
        row.className = 'admin-group-row';
        const groupInfo = document.createElement('div');
        const groupNameEl = document.createElement('strong');
        groupNameEl.textContent = group.name;
        const groupMetaEl = document.createElement('div');
        groupMetaEl.className = 'muted';
        groupMetaEl.textContent = `${group.messageCount || 0} 条 · 最新 ${formatTime(group.lastMessageTime)}`;
        groupInfo.append(groupNameEl, groupMetaEl);
        row.append(groupInfo);

        const actions = document.createElement('div');
        actions.className = 'admin-actions';

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = Number(group.tracked) ? '停止抓取' : '开始抓取';
        toggle.addEventListener('click', () => setTracked(account.accountId, group.groupId, !Number(group.tracked)));

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'danger-button';
        remove.textContent = '删除消息';
        remove.addEventListener('click', () => deleteMessages(account.accountId, group.groupId, group.name));

        actions.append(toggle, remove);
        row.append(actions);
        body.append(row);
      }
    }

    card.append(header, body);
    adminAccounts.append(card);
  }
}

accountForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(accountForm);
  const accountId = String(form.get('accountId') || '').trim();
  const profileDir = String(form.get('profileDir') || '').trim();
  const label = String(form.get('label') || '').trim();
  await fetchJson('/api/admin/accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId, profileDir, label }),
  });
  accountForm.reset();
  await loadAccounts();
});

loadAccounts().catch((error) => {
  adminAccounts.innerHTML = `<div class="error-state">加载失败：${error.message}</div>`;
});
