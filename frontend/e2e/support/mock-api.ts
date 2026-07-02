import { expect, type Page, type Request } from 'playwright/test';

export interface MockApi {
  requests: Request[];
  requestsFor(method: string, path: string): Request[];
}

export const account = {
  accountId: 'acc-1', label: '测试账号', screenName: '测试账号', groupCount: 2,
  messageCount: 3, online: true,
};

export const groups = [
  { groupId: 'group-1', name: '产品群', tracked: 1, active: true, messageCount: 3, lastMessageTime: 1_700_000_300 },
  { groupId: 'group-2', name: '闲聊群', tracked: 0, active: false, messageCount: 0 },
];

export const user = {
  uid: '80001', screenName: '张三', gender: 'm', location: '北京', followersCount: 12000,
  friendsCount: 30, weiboLevel: 8, verified: 1, verifiedReason: '测试认证', scrapedAt: 1_700_000_000,
};

export const messages = [
  {
    messageId: '1001', accountId: 'acc-1', groupId: 'group-1', groupName: '产品群',
    messageTime: 1_700_000_100, senderUid: '80001', senderName: '张三', content: '服务运行正常 https://example.com',
    assets: [
      { assetKey: 'image-1', assetType: 'image', url: 'https://wx1.sinaimg.cn/test.jpg', title: '测试图片' },
      { assetKey: 'file-1', assetType: 'fid', title: '测试报告.pdf' },
    ],
  },
  {
    messageId: '1002', accountId: 'acc-1', groupId: 'group-1', groupName: '产品群',
    messageTime: 1_700_000_200, senderUid: '80002', senderName: '李四', content: '这条消息已撤回', isRecalled: 1,
  },
  {
    messageId: '1003', accountId: 'acc-1', groupId: 'group-1', groupName: '产品群',
    messageTime: 1_700_000_300, messageKind: 'system_notice', isSystem: 1, content: '张三加入群聊',
  },
];

export async function installMockApi(page: Page): Promise<MockApi> {
  const requests: Request[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('weibogroup-locale', 'zh-CN');
  });
  await page.routeWebSocket('**/ws', (socket) => socket.onMessage(() => undefined));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (!path.startsWith('/api/')) {
      await route.continue();
      return;
    }
    requests.push(request);

    if (path === '/api/accounts') return route.fulfill({ json: { accounts: [account] } });
    if (path === '/api/admin/stats') {
      return route.fulfill({ json: { trackedGroups: 1, totalMessages: 3, scrapedUsers: 1, totalMembers: 1 } });
    }
    if (path === '/api/accounts/acc-1/groups') return route.fulfill({ json: { groups } });
    if (path === '/api/users') return route.fulfill({ json: { users: [user], total: 1 } });
    if (path === '/api/accounts/acc-1/groups/group-1/members') {
      return route.fulfill({ json: { members: [user], total: 1 } });
    }
    if (path === '/api/messages/window' || path === '/api/messages' || path === '/api/messages/context') {
      return route.fulfill({ json: { messages } });
    }
    if (path === '/api/messages/search') {
      return route.fulfill({ json: { messages: [{ ...messages[0], content: '搜索命中的消息' }] } });
    }
    if (path === '/api/messages/jump') return route.fulfill({ json: { messageId: '1001' } });
    if (path === '/api/admin/stats/timeseries') {
      return route.fulfill({ json: { buckets: [{ label: '2026-07-01', count: 2 }, { label: '2026-07-02', count: 3 }] } });
    }
    if (path === '/api/admin/stats/keyword') {
      return route.fulfill({ json: { buckets: [{ label: '2026-07-02', count: 2 }] } });
    }
    if (path === '/api/admin/stats/users') {
      return route.fulfill({ json: { users: [{ uid: '80001', screenName: '张三', msgCount: 9, lastMessageTime: 1_700_000_300 }] } });
    }
    if (path === '/api/admin/stats/wordcloud') {
      return route.fulfill({ json: { words: [{ text: '微博', count: 10 }, { text: '群聊', count: 5 }] } });
    }
    if (path === '/api/admin/keyword-alerts') {
      return route.fulfill({ json: { keywords: [{ id: 7, keyword: '故障', enabled: 1, hitCount: 4, createdAt: 1_700_000_000, updatedAt: 1_700_000_000 }] } });
    }
    if (path === '/api/admin/history-jobs') {
      return route.fulfill({ json: { jobs: [{
        id: 21, accountId: 'acc-1', accountLabel: '测试账号', groupId: 'group-1', groupName: '产品群',
        status: 'running', jobKind: 'backfill', requestCount: 20, intervalSeconds: 6, durationSeconds: 0,
        fetchedCount: 40, savedCount: 35, exhausted: false, createdAt: 1_700_000_000, startedAt: 1_700_000_001,
      }], total: 1 } });
    }
    if (path === '/api/admin/telegram-bots') return route.fulfill({ json: { bots: [] } });
    if (path === '/api/admin/telegram-routes') return route.fulfill({ json: { routes: [] } });
    if (path === '/api/admin/telegram-jobs') return route.fulfill({ json: { jobs: [] } });
    if (path === '/api/admin/onboarding' && request.method() === 'POST') {
      const mode = request.postDataJSON().mode as 'qr' | 'sms';
      return route.fulfill({ json: { session: {
        id: 55, mode, status: mode === 'sms' ? 'awaiting_code' : 'awaiting_scan',
        qrImage: mode === 'qr' ? 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' : null,
        qrExpiresAt: null, accountId: null, error: null, codeRequestedAt: null,
      } } });
    }
    if (path === '/api/admin/onboarding/55' && request.method() === 'GET') {
      return route.fulfill({ json: { session: {
        id: 55, mode: 'sms', status: 'awaiting_code', qrImage: null, qrExpiresAt: null,
        accountId: null, error: null, codeRequestedAt: null,
      } } });
    }
    if (path === '/api/admin/export') {
      return route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/csv', 'content-disposition': "attachment; filename*=UTF-8''messages.csv" },
        body: 'messageId,content\n1001,test',
      });
    }
    if (path === '/api/assets/proxy') {
      return route.fulfill({ status: 200, contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64') });
    }
    return route.fulfill({ json: { ok: true } });
  });

  return {
    requests,
    requestsFor(method, path) {
      return requests.filter((request) => request.method() === method && new URL(request.url()).pathname === path);
    },
  };
}

export async function assertMountedWithoutErrors(page: Page, url: string): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  expect(errors, `browser errors: ${errors.join('; ')}`).toEqual([]);
}

export async function openAdminTab(page: Page, name: string): Promise<MockApi> {
  const api = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('tab', { name }).click();
  return api;
}
