import { expect, type Page, type Request } from 'playwright/test';
import type { RuleRow } from '../../src/api/notify-types';
import type { Asset, Message } from '../../src/types';

export interface MockApi {
  requests: Request[];
  requestsFor(method: string, path: string): Request[];
  delayNextUserStatsResponse(delayMs: number): void;
  setUserStatsMessageCount(count: number): void;
  setNotifyTargetEnabled(targetId: number, enabled: boolean): void;
  sendWebSocketEvent(event: Record<string, unknown>): void;
}

type MockApiTokenScope = 'api:read' | 'api:write';
type MockApiTokenStatus = 'active' | 'expired' | 'revoked';

interface MockApiTokenRecord {
  id: number;
  name: string;
  prefix: string;
  scopes: MockApiTokenScope[];
  status: MockApiTokenStatus;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  requestCount: number;
  errorCount: number;
  errorRate: number;
  averageDurationMs: number | null;
  lastStatusCode: number | null;
  createdAt: number;
}

interface MockApiTokenAuditRecord {
  id: number;
  tokenId: number;
  requestId: string;
  method: string;
  route: string;
  operationId?: string;
  accountId?: string;
  groupId?: string;
  statusCode: number;
  durationMs: number;
  errorCode?: string;
  createdAt: number;
}

interface MockSemanticSearchStatus {
  enabled: boolean;
  model: string;
  dimensions: number;
  eligible: number;
  ready: number;
  pending: number;
  failed: number;
  coverage: number;
  lastRunAt: number | null;
  lastIndexedCount: number;
  lastError: string | null;
}

interface MockApplicationUser {
  id: string;
  username: string;
  role: 'admin' | 'user';
  status: 'active' | 'disabled';
  lastLoginAt: number | null;
  createdAt: number;
  updatedAt: number;
  accountCount: number;
  apiTokenCount: number;
  ruleCount: number;
  activeSessionCount: number;
}

interface MockAiSummarySchedule {
  id: string;
  accountId: string;
  groupId: string;
  enabled: boolean;
  time: string;
  timezone: string;
  prompt: string | null;
  promptProfileId: string | null;
  nextRunDate: string;
  createdAt: number;
  updatedAt: number;
}

interface MockAiPromptProfile {
  id: string;
  name: string;
  promptOverlay: string;
  version: number;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

interface MockAiSummaryScheduleRun {
  id: string;
  scheduleId: string;
  runDate: string;
  summaryDate: string;
  status: 'submitted';
  attempts: number;
  error: null;
  job: null;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function requestJson(request: Request): Record<string, unknown> {
  const payload: unknown = request.postDataJSON();
  if (!isJsonObject(payload)) {
    throw new Error(`Expected an object JSON payload for ${request.method()} ${request.url()}`);
  }
  return payload;
}

const MESSAGE_COUNT = 5 satisfies number;
const GENERATED_API_TOKEN: string = `wg_ai_${'Z'.repeat(43)}`;

function mockApiTokenScopes(value: unknown): MockApiTokenScope[] {
  if (!Array.isArray(value)) return [];
  return value.filter((scope): scope is MockApiTokenScope => scope === 'api:read' || scope === 'api:write');
}

export const account: {
  accountId: string;
  label: string;
  screenName: string;
  groupCount: number;
  configId: null;
  profileDir: string;
  uid: string;
  avatarUrl: null;
  enabled: boolean;
  archivedAt: null;
  displayOrder: number;
  messageCount: number;
  online: boolean;
} = {
  accountId: 'acc-1',
  label: '测试账号',
  screenName: '测试账号',
  groupCount: 2,
  configId: null,
  profileDir: '/app/profiles/acc-1',
  uid: '10001',
  avatarUrl: null,
  enabled: true,
  archivedAt: null,
  displayOrder: 0,
  messageCount: MESSAGE_COUNT,
  online: true,
};

type PublicAccount = { accountId: string; [key: string]: string | number | boolean | null };
function createPublicAccounts(): PublicAccount[] {
  const publicAccount = Object.fromEntries(
    Object.entries(account).filter(([key]) => key !== 'configId' && key !== 'profileDir'),
  ) as PublicAccount;
  return [
    publicAccount,
    {
      ...publicAccount,
      accountId: 'acc-2',
      label: '第二账号',
      screenName: '第二账号',
      displayOrder: 1,
      uid: '10002',
    },
  ];
}

const securityAuditEvents: {
  id: number;
  actorUsername: string;
  targetUsername: string;
  action: string;
  outcome: string;
  ipAddress: string;
  detailJson: {};
  createdAt: number;
}[] = [
  {
    id: 701,
    actorUsername: 'admin',
    targetUsername: 'admin',
    action: 'user.login',
    outcome: 'success',
    ipAddress: '203.0.113.8',
    detailJson: {},
    createdAt: 1_700_000_500,
  },
];

export const groups: (
  | {
      groupId: string;
      name: string;
      avatarUrl?: string | null;
      tracked: number;
      active: boolean;
      messageCount: number;
      lastMessageTime: number;
    }
  | {
      groupId: string;
      name: string;
      avatarUrl?: string | null;
      tracked: number;
      active: boolean;
      messageCount: number;
      lastMessageTime?: undefined;
    }
)[] = [
  {
    groupId: 'group-1',
    name: '产品群',
    avatarUrl: 'https://wx1.sinaimg.cn/large/mock-group-avatar.jpg',
    tracked: 1,
    active: true,
    messageCount: MESSAGE_COUNT,
    lastMessageTime: 1_700_000_400,
  },
  { groupId: 'group-2', name: '闲聊群', tracked: 0, active: false, messageCount: 0 },
];

export const user: {
  uid: string;
  screenName: string;
  gender: string;
  location: string;
  followersCount: number;
  friendsCount: number;
  weiboLevel: number;
  verified: number;
  verifiedReason: string;
  scrapedAt: number;
} = {
  uid: '80001',
  screenName: '张三',
  gender: 'm',
  location: '北京',
  followersCount: 12000,
  friendsCount: 30,
  weiboLevel: 8,
  verified: 1,
  verifiedReason: '测试认证',
  scrapedAt: 1_700_000_000,
};

export const dynamicEmojiUrl =
  'https://photo.weibo.com/h5/comment/compic_id/1022:2305976acf865f8ly1geywlxltceg2074074tbp' satisfies string;

// Fixtures include the legacy numeric flags and partial records returned by older archives.
export type MockMessage = Pick<Message, 'accountId' | 'groupId' | 'messageId' | 'content'> &
  Partial<Omit<Message, 'isSystem' | 'isRecalled' | 'assets'>> & {
    isSystem?: number | boolean;
    isRecalled?: number | boolean;
    assets?: Partial<Asset>[];
  };

export const messages: MockMessage[] = [
  {
    messageId: '1001',
    accountId: 'acc-1',
    groupId: 'group-1',
    groupName: '产品群',
    messageTime: 1_700_000_100,
    senderUid: '80001',
    senderName: '张三',
    content: '服务运行正常 https://example.com',
    assets: [
      { assetKey: 'image-1', assetType: 'image', url: 'https://wx1.sinaimg.cn/test.jpg', title: '测试图片' },
      { assetKey: 'file-1', assetType: 'fid', title: '测试报告.pdf' },
    ],
  },
  {
    messageId: '1002',
    accountId: 'acc-1',
    groupId: 'group-1',
    groupName: '产品群',
    messageTime: 1_700_000_200,
    senderUid: '80002',
    senderName: '李四',
    content: '这条消息已撤回',
    isRecalled: 1,
  },
  {
    messageId: '1003',
    accountId: 'acc-1',
    groupId: 'group-1',
    groupName: '产品群',
    messageTime: 1_700_000_300,
    messageKind: 'system_notice',
    isSystem: 1,
    content: '张三加入群聊',
  },
  {
    messageId: '1004',
    accountId: 'acc-1',
    groupId: 'group-1',
    groupName: '产品群',
    messageTime: 1_700_000_400,
    senderUid: '80003',
    senderName: '楼雨晴Lo',
    content: '分享图片',
    mediaType: 1,
    assets: [
      {
        assetKey: 'image-2',
        assetType: 'image',
        url: 'https://wx1.sinaimg.cn/reply.jpg',
        title: '回复目标图片',
      },
    ],
  },
  {
    messageId: '1005',
    accountId: 'acc-1',
    groupId: 'group-1',
    groupName: '产品群',
    messageTime: 1_700_000_500,
    senderUid: '80004',
    senderName: '王五',
    content: '引用后的回复',
    assets: [
      {
        assetKey: 'voice.amr',
        assetType: 'audio',
        url: 'https://wx1.sinaimg.cn/voice.amr',
        title: 'voice.amr',
      },
    ],
    rawJson: {
      content:
        '「服务运行正常 https://example.com」\n' + '- - - - - - - - - - - - - - -\n' + '@王五 引用后的回复',
    },
    quote: {
      sender: '张三',
      text: '引用后的回复',
      quotedContent: '服务运行正常 https://example.com',
      messageId: '1001',
      nested: {
        sender: '李四',
        text: '服务运行正常 https://example.com',
        messageId: '1002',
        nested: { sender: null, text: '服务运行正常 https://example.com', nested: null },
      },
    },
  },
];

const apiTokenFixture: MockApiTokenRecord = {
  id: 91,
  name: 'Claude 研究助手',
  prefix: 'wg_ai_AbCdEf12',
  scopes: ['api:read'],
  status: 'active',
  expiresAt: null,
  lastUsedAt: 1_700_000_300,
  revokedAt: null,
  requestCount: 12,
  errorCount: 1,
  errorRate: 1 / 12,
  averageDurationMs: 42.5,
  lastStatusCode: 200,
  createdAt: 1_700_000_000,
};

const apiTokenAuditFixture: MockApiTokenAuditRecord[] = [
  {
    id: 502,
    tokenId: 91,
    requestId: 'req-success-502',
    method: 'GET',
    route: '/api/v1/accounts',
    operationId: 'listAccounts',
    statusCode: 200,
    durationMs: 31,
    createdAt: 1_700_000_300,
  },
  {
    id: 501,
    tokenId: 91,
    requestId: 'req-error-501',
    method: 'POST',
    route: '/api/v1/messages/batch',
    operationId: 'getMessagesBatch',
    statusCode: 400,
    durationMs: 54,
    errorCode: 'INVALID_REQUEST',
    createdAt: 1_700_000_200,
  },
];

export const notifyChannel: {
  id: number;
  platform: string;
  label: string;
  botToken: string;
  enabled: number;
  defaultTarget: string;
  remarks: string;
} = {
  id: 2,
  platform: 'telegram',
  label: '通知机器人',
  botToken: '87099389...qVz8',
  enabled: 1,
  defaultTarget: '',
  remarks: '',
};

export const notifyChannelB: {
  id: number;
  platform: string;
  label: string;
  botToken: string;
  enabled: number;
  defaultTarget: string;
  remarks: string;
} = {
  id: 3,
  platform: 'telegram',
  label: '备用机器人',
  botToken: '99001122...backup',
  enabled: 1,
  defaultTarget: '',
  remarks: '',
};

export const notifyTarget: {
  id: number;
  platform: string;
  channelConfigId: number;
  chatId: string;
  chatType: string;
  displayName: string;
  username: string;
  source: string;
  enabled: number;
} = {
  id: 11,
  platform: 'telegram',
  channelConfigId: 2,
  chatId: '8258536521',
  chatType: 'private',
  displayName: '测试目标',
  username: 'tester',
  source: 'manual',
  enabled: 1,
};

export const notifyTargetB: {
  id: number;
  platform: string;
  channelConfigId: number;
  chatId: string;
  chatType: string;
  displayName: string;
  username: string;
  source: string;
  enabled: number;
} = {
  id: 12,
  platform: 'telegram',
  channelConfigId: 3,
  chatId: '-1009900',
  chatType: 'group',
  displayName: '备用群',
  username: '',
  source: 'manual',
  enabled: 1,
};

export const notifyGrant: {
  id: number;
  platform: string;
  channelConfigId: number;
  chatId: string;
  chatType: string;
  displayName: string;
  userId: string;
  userName: string;
  level: string;
  source: string;
  enabled: number;
} = {
  id: 21,
  platform: 'telegram',
  channelConfigId: 2,
  chatId: '8258536521',
  chatType: 'private',
  displayName: '测试目标',
  userId: '999',
  userName: 'tester',
  level: 'viewer',
  source: 'manual',
  enabled: 1,
};

// Manually-added group grant without any name metadata — exercises the
// typed-id fallback (群组 -100…) in the whitelist display.
export const notifyGrantGroup: {
  id: number;
  platform: string;
  channelConfigId: number;
  chatId: string;
  chatType: string;
  displayName: string;
  userId: string;
  userName: string;
  level: string;
  source: string;
  enabled: number;
} = {
  id: 22,
  platform: 'telegram',
  channelConfigId: 2,
  chatId: '-1004326684077',
  chatType: '',
  displayName: '',
  userId: '',
  userName: '',
  level: 'owner',
  source: 'manual',
  enabled: 1,
};

export const notifyRule = {
  id: 31,
  platform: 'telegram',
  channelConfigId: 2,
  targetId: 11,
  targetChat: '8258536521',
  name: '故障告警',
  keywords: ['故障'],
  matchType: 'contains',
  messageTypes: [],
  sourceAccounts: [],
  sourceGroups: [],
  sourceSenderUids: [],
  sourceSenderNames: [],
  ingestSources: ['realtime', 'latest-poll'],
  template: '',
  pushStrategy: {},
  enabled: 1,
  hitCount: 3,
  destinations: [
    {
      id: 51,
      targetId: 11,
      platform: 'telegram',
      channelConfigId: 2,
      targetChat: '8258536521',
      targetEnabled: 1,
      enabled: 1,
      template: '',
      pushStrategy: {},
    },
  ],
} satisfies Partial<RuleRow> & Record<string, unknown>;

export const notifyAuthCode: {
  id: number;
  code: string;
  level: string;
  note: string;
  maxUses: number;
  usedCount: number;
  expiresAt: number;
} = {
  id: 41,
  code: 'AUTH-1234',
  level: 'admin',
  note: '',
  maxUses: 1,
  usedCount: 0,
  expiresAt: 1_700_100_000,
};

interface MockApiOptions {
  includeDynamicEmoji?: boolean;
}

function dynamicEmojiMessages() {
  return messages.map((message) => {
    if (message.messageId === '1001') {
      return { ...message, content: `${message.content} ${dynamicEmojiUrl}` };
    }
    if (message.messageId !== '1005' || !message.quote?.nested) return message;
    return {
      ...message,
      quote: {
        ...message.quote,
        nested: { ...message.quote.nested, text: `${message.quote.nested.text} ${dynamicEmojiUrl}` },
      },
    };
  });
}

export async function installMockApi(page: Page, options: MockApiOptions = {}): Promise<MockApi> {
  const requests: Request[] = [];
  const exportJobs: Array<Record<string, unknown>> = [];
  const fixtureMessages: typeof messages | ReturnType<typeof dynamicEmojiMessages> =
    options.includeDynamicEmoji ? dynamicEmojiMessages() : messages;
  const publicAccounts: PublicAccount[] = createPublicAccounts();
  let authenticated: boolean = true;
  let userStatsMessageCount: number = 9;
  let nextUserStatsResponseDelayMs: number = 0;
  const notifyTargets: {
    id: number;
    platform: string;
    channelConfigId: number;
    chatId: string;
    chatType: string;
    displayName: string;
    username: string;
    source: string;
    enabled: number;
  }[] = [{ ...notifyTarget }, { ...notifyTargetB }];
  const apiTokens: MockApiTokenRecord[] = [{ ...apiTokenFixture, scopes: [...apiTokenFixture.scopes] }];
  const applicationUsers: MockApplicationUser[] = [
    {
      id: 'mock-admin',
      username: 'admin',
      role: 'admin',
      status: 'active',
      lastLoginAt: 1_700_000_500,
      createdAt: 1_699_000_000,
      updatedAt: 1_700_000_500,
      accountCount: 1,
      apiTokenCount: 1,
      ruleCount: 1,
      activeSessionCount: 1,
    },
    {
      id: 'mock-member',
      username: 'member',
      role: 'user',
      status: 'active',
      lastLoginAt: 1_700_000_200,
      createdAt: 1_699_500_000,
      updatedAt: 1_700_000_200,
      accountCount: 0,
      apiTokenCount: 0,
      ruleCount: 0,
      activeSessionCount: 1,
    },
  ];
  const semanticStatus: MockSemanticSearchStatus = {
    enabled: true,
    model: 'text-embedding-3-small',
    dimensions: 1536,
    eligible: 1000,
    ready: 900,
    pending: 95,
    failed: 5,
    coverage: 0.9,
    lastRunAt: 1_700_000_300,
    lastIndexedCount: 64,
    lastError: null,
  };
  const aiSummarySchedules: MockAiSummarySchedule[] = [];
  const aiPromptProfiles: MockAiPromptProfile[] = [];
  const aiSummaryScheduleRuns: MockAiSummaryScheduleRun[] = [];
  const mutedGroups = new Map<string, boolean>();
  const blockedDmUsers = new Map<string, boolean>();
  let publicDmBlocked: boolean = false;
  let emojiManifest: Record<string, string> = {};
  let emojiManifestUpdatedAt: number | null = null;
  await page.addInitScript(() => {
    localStorage.setItem('weibogroup-locale', 'zh-CN');
  });
  let sendWebSocketEvent: ((message: string) => void) | undefined;
  await page.routeWebSocket(/\/ws(?:\?|$)/u, (socket) => {
    sendWebSocketEvent = (message) => socket.send(message);
    socket.onMessage(() => undefined);
  });
  await page.route('**/*', async (route) => {
    const request: Request = route.request();
    const url: URL = new URL(request.url());
    const path: string = url.pathname;
    // Browser behavior tests should not depend on a public font CDN.
    if (url.hostname === 'fonts.googleapis.com') {
      return route.fulfill({ contentType: 'text/css', body: '' });
    }
    if (url.hostname === 'fonts.gstatic.com') {
      return route.fulfill({ status: 204, body: '' });
    }
    if (!path.startsWith('/api/')) {
      await route.continue();
      return;
    }
    requests.push(request);

    if (path === '/api/auth/status') {
      return route.fulfill({ json: { setupRequired: false, registrationEnabled: true } });
    }
    if (path === '/api/auth/me') {
      return authenticated
        ? route.fulfill({ json: { user: { id: 'mock-admin', username: 'admin', role: 'admin' } } })
        : route.fulfill({
            status: 401,
            json: { code: 'AUTHENTICATION_REQUIRED', error: 'A valid user session is required' },
          });
    }
    if (path === '/api/auth/login' || path === '/api/auth/register') {
      authenticated = true;
      return route.fulfill({ json: { user: { id: 'mock-admin', username: 'admin', role: 'admin' } } });
    }
    if (path === '/api/auth/logout') {
      authenticated = false;
      return route.fulfill({ json: { ok: true } });
    }
    if (path === '/api/auth/change-password' && request.method() === 'POST') {
      return route.fulfill({ json: { ok: true } });
    }

    if (path === '/api/admin/application-users' && request.method() === 'GET') {
      return route.fulfill({ json: { users: applicationUsers } });
    }
    if (path === '/api/admin/application-users' && request.method() === 'POST') {
      const payload: Record<string, unknown> = requestJson(request);
      const created: MockApplicationUser = {
        id: `mock-user-${applicationUsers.length + 1}`,
        username: String(payload.username ?? '')
          .trim()
          .toLowerCase(),
        role: payload.role === 'admin' ? 'admin' : 'user',
        status: 'active',
        lastLoginAt: null,
        createdAt: 1_700_000_700,
        updatedAt: 1_700_000_700,
        accountCount: 0,
        apiTokenCount: 0,
        ruleCount: 0,
        activeSessionCount: 0,
      };
      applicationUsers.push(created);
      return route.fulfill({ status: 201, json: { user: created } });
    }
    if (path === '/api/admin/application-users/batch-delete' && request.method() === 'POST') {
      const payload: Record<string, unknown> = requestJson(request);
      const rawIds: unknown[] = Array.isArray(payload.userIds) ? payload.userIds : [];
      const targetIds: string[] = rawIds.filter((v): v is string => typeof v === 'string' && v.length > 0);
      const deletedUserIds: string[] = [];
      for (const targetId of targetIds) {
        if (targetId === 'mock-admin') {
          return route.fulfill({ status: 409, json: { code: 'SELF_MANAGEMENT_FORBIDDEN' } });
        }
        const index: number = applicationUsers.findIndex((candidate) => candidate.id === targetId);
        if (index >= 0) {
          applicationUsers.splice(index, 1);
          deletedUserIds.push(targetId);
        }
      }
      return route.fulfill({
        json: { ok: true, deletedUserIds, deletedCount: deletedUserIds.length },
      });
    }
    if (path === '/api/admin/security-audit' && request.method() === 'GET') {
      return route.fulfill({ json: { events: securityAuditEvents } });
    }
    const applicationUserMatch: RegExpExecArray | null = /^\/api\/admin\/application-users\/([^/]+)$/.exec(
      path,
    );
    if (applicationUserMatch && request.method() === 'PATCH') {
      const managed: MockApplicationUser | undefined = applicationUsers.find(
        (candidate) => candidate.id === decodeURIComponent(applicationUserMatch[1]),
      );
      if (!managed) return route.fulfill({ status: 404, json: { code: 'APPLICATION_USER_NOT_FOUND' } });
      const payload: Record<string, unknown> = requestJson(request);
      if (typeof payload.username === 'string') managed.username = payload.username;
      if (payload.role === 'admin' || payload.role === 'user') managed.role = payload.role;
      if (payload.status === 'active' || payload.status === 'disabled') {
        managed.status = payload.status;
        if (payload.status === 'disabled') managed.activeSessionCount = 0;
      }
      managed.updatedAt = 1_700_000_800;
      return route.fulfill({ json: { user: managed } });
    }
    if (applicationUserMatch && request.method() === 'DELETE') {
      const targetId: string = decodeURIComponent(applicationUserMatch[1]);
      const index: number = applicationUsers.findIndex((candidate) => candidate.id === targetId);
      if (index < 0) return route.fulfill({ status: 404, json: { code: 'APPLICATION_USER_NOT_FOUND' } });
      applicationUsers.splice(index, 1);
      return route.fulfill({ json: { ok: true, deletedUserId: targetId } });
    }
    const userSecurityMatch: RegExpExecArray | null =
      /^\/api\/admin\/application-users\/([^/]+)\/(reset-password|revoke-sessions)$/.exec(path);
    if (userSecurityMatch && request.method() === 'POST') {
      const managed: MockApplicationUser | undefined = applicationUsers.find(
        (candidate) => candidate.id === decodeURIComponent(userSecurityMatch[1]),
      );
      if (!managed) return route.fulfill({ status: 404, json: { code: 'APPLICATION_USER_NOT_FOUND' } });
      managed.activeSessionCount = 0;
      return route.fulfill({ json: { ok: true } });
    }

    if (path === '/api/ui/accounts')
      return route.fulfill({ json: { accounts: publicAccounts, nextCursor: null } });
    if (path === '/api/admin/accounts/order' && request.method() === 'PATCH') {
      const payload: Record<string, unknown> = requestJson(request);
      const orderedIds: string[] = Array.isArray(payload.accountIds)
        ? payload.accountIds.filter((value): value is string => typeof value === 'string')
        : [];
      const byId: Map<string, PublicAccount> = new Map(
        publicAccounts.map((candidate) => [candidate.accountId, candidate]),
      );
      const ordered: PublicAccount[] = orderedIds
        .map((accountId) => byId.get(accountId))
        .filter((candidate): candidate is PublicAccount => Boolean(candidate));
      const missing: PublicAccount[] = publicAccounts.filter(
        (candidate) => !orderedIds.includes(candidate.accountId),
      );
      publicAccounts.splice(0, publicAccounts.length, ...[...ordered, ...missing]);
      return route.fulfill({ json: { ok: true } });
    }
    if (path === '/api/ui/ai/prompt-profiles' && request.method() === 'GET') {
      return route.fulfill({ json: { profiles: aiPromptProfiles } });
    }
    if (path === '/api/ui/ai/prompt-profiles' && request.method() === 'POST') {
      const payload: Record<string, unknown> = requestJson(request);
      const name: string = typeof payload.name === 'string' ? payload.name.trim() : '';
      const promptOverlay: string =
        typeof payload.promptOverlay === 'string' ? payload.promptOverlay.trim() : '';
      if (!name)
        return route.fulfill({
          status: 400,
          json: { code: 'INVALID_AI_PROMPT_PROFILE', error: 'name is required' },
        });
      if (aiPromptProfiles.some((profile) => profile.name.toLowerCase() === name.toLowerCase())) {
        return route.fulfill({
          status: 409,
          json: {
            code: 'AI_PROMPT_PROFILE_CONFLICT',
            error: 'A prompt profile with this name already exists',
          },
        });
      }
      const now: number = 1_700_000_000 + aiPromptProfiles.length;
      const profile: MockAiPromptProfile = {
        id: `profile-${aiPromptProfiles.length + 1}`,
        name,
        promptOverlay,
        version: 1,
        isDefault: payload.isDefault === true,
        createdAt: now,
        updatedAt: now,
      };
      if (profile.isDefault) {
        for (const existing of aiPromptProfiles) existing.isDefault = false;
      }
      aiPromptProfiles.push(profile);
      return route.fulfill({ status: 201, json: profile });
    }
    const aiPromptProfileMatch: RegExpExecArray | null = /^\/api\/ui\/ai\/prompt-profiles\/([^/]+)$/.exec(
      path,
    );
    if (aiPromptProfileMatch) {
      const profile: MockAiPromptProfile | undefined = aiPromptProfiles.find(
        (entry) => entry.id === decodeURIComponent(aiPromptProfileMatch[1] ?? ''),
      );
      if (!profile)
        return route.fulfill({
          status: 404,
          json: { code: 'AI_PROMPT_PROFILE_NOT_FOUND', error: 'not found' },
        });
      if (request.method() === 'PATCH') {
        const payload: Record<string, unknown> = requestJson(request);
        if (typeof payload.name === 'string') {
          const name: string = payload.name.trim();
          if (!name)
            return route.fulfill({
              status: 400,
              json: { code: 'INVALID_AI_PROMPT_PROFILE', error: 'name is required' },
            });
          if (
            aiPromptProfiles.some(
              (candidate) =>
                candidate.id !== profile.id && candidate.name.toLowerCase() === name.toLowerCase(),
            )
          ) {
            return route.fulfill({
              status: 409,
              json: {
                code: 'AI_PROMPT_PROFILE_CONFLICT',
                error: 'A prompt profile with this name already exists',
              },
            });
          }
          profile.name = name;
        }
        if (typeof payload.promptOverlay === 'string') {
          const promptOverlay: string = payload.promptOverlay.trim();
          if (promptOverlay !== profile.promptOverlay) {
            profile.promptOverlay = promptOverlay;
            profile.version += 1;
          }
        }
        if (typeof payload.isDefault === 'boolean') {
          profile.isDefault = payload.isDefault;
          if (payload.isDefault) {
            for (const existing of aiPromptProfiles) {
              if (existing.id !== profile.id) existing.isDefault = false;
            }
          }
        }
        profile.updatedAt = 1_700_000_100;
        return route.fulfill({ json: profile });
      }
      if (request.method() === 'DELETE') {
        aiPromptProfiles.splice(aiPromptProfiles.indexOf(profile), 1);
        for (const schedule of aiSummarySchedules) {
          if (schedule.promptProfileId === profile.id) schedule.promptProfileId = null;
        }
        return route.fulfill({ status: 204, body: '' });
      }
    }
    if (path === '/api/ui/ai/schedules' && request.method() === 'GET') {
      const accountId: string | null = url.searchParams.get('accountId');
      const groupId: string | null = url.searchParams.get('groupId');
      return route.fulfill({
        json: {
          schedules: aiSummarySchedules.filter(
            (schedule) =>
              (!accountId || schedule.accountId === accountId) && (!groupId || schedule.groupId === groupId),
          ),
        },
      });
    }
    if (path === '/api/ui/ai/schedules' && request.method() === 'POST') {
      const payload: Record<string, unknown> = requestJson(request);
      const schedule: MockAiSummarySchedule = {
        id: `schedule-${aiSummarySchedules.length + 1}`,
        accountId: String(payload.accountId ?? ''),
        groupId: String(payload.groupId ?? ''),
        enabled: true,
        time: typeof payload.time === 'string' ? payload.time : '00:10',
        timezone:
          typeof payload.timezone === 'string' && payload.timezone ? payload.timezone : 'Asia/Shanghai',
        prompt: typeof payload.prompt === 'string' && payload.prompt ? payload.prompt : null,
        promptProfileId:
          payload.promptProfileId === null || typeof payload.promptProfileId === 'string'
            ? payload.promptProfileId
            : null,
        nextRunDate: '2026-08-03',
        createdAt: 1_700_000_000,
        updatedAt: 1_700_000_000,
      };
      aiSummarySchedules.push(schedule);
      return route.fulfill({ status: 201, json: schedule });
    }
    const aiScheduleRunsMatch: RegExpExecArray | null = /^\/api\/ui\/ai\/schedules\/([^/]+)\/runs$/.exec(
      path,
    );
    if (aiScheduleRunsMatch && request.method() === 'GET') {
      const schedule: MockAiSummarySchedule | undefined = aiSummarySchedules.find(
        (entry) => entry.id === decodeURIComponent(aiScheduleRunsMatch[1] ?? ''),
      );
      return schedule
        ? route.fulfill({
            json: { runs: aiSummaryScheduleRuns.filter((run) => run.scheduleId === schedule.id) },
          })
        : route.fulfill({ status: 404, json: { code: 'AI_SUMMARY_SCHEDULE_NOT_FOUND', error: 'not found' } });
    }
    const aiScheduleTriggerMatch: RegExpExecArray | null =
      /^\/api\/ui\/ai\/schedules\/([^/]+)\/trigger$/.exec(path);
    if (aiScheduleTriggerMatch && request.method() === 'POST') {
      const schedule: MockAiSummarySchedule | undefined = aiSummarySchedules.find(
        (entry) => entry.id === decodeURIComponent(aiScheduleTriggerMatch[1] ?? ''),
      );
      if (!schedule)
        return route.fulfill({
          status: 404,
          json: { code: 'AI_SUMMARY_SCHEDULE_NOT_FOUND', error: 'not found' },
        });
      if (!schedule.enabled)
        return route.fulfill({
          status: 409,
          json: { code: 'AI_SUMMARY_SCHEDULE_DISABLED', error: 'disabled' },
        });
      const existing: MockAiSummaryScheduleRun | undefined = aiSummaryScheduleRuns.find(
        (run) => run.scheduleId === schedule.id && run.runDate === '2026-08-02',
      );
      if (existing) return route.fulfill({ status: 202, json: existing });
      const run: MockAiSummaryScheduleRun = {
        id: `schedule-run-${aiSummaryScheduleRuns.length + 1}`,
        scheduleId: schedule.id,
        runDate: '2026-08-02',
        summaryDate: '2026-08-01',
        status: 'submitted',
        attempts: 1,
        error: null,
        job: null,
      };
      aiSummaryScheduleRuns.push(run);
      return route.fulfill({ status: 202, json: run });
    }
    const aiScheduleMatch: RegExpExecArray | null = /^\/api\/ui\/ai\/schedules\/([^/]+)$/.exec(path);
    if (aiScheduleMatch) {
      const schedule: MockAiSummarySchedule | undefined = aiSummarySchedules.find(
        (entry) => entry.id === decodeURIComponent(aiScheduleMatch[1] ?? ''),
      );
      if (!schedule)
        return route.fulfill({
          status: 404,
          json: { code: 'AI_SUMMARY_SCHEDULE_NOT_FOUND', error: 'not found' },
        });
      if (request.method() === 'PATCH') {
        const payload: Record<string, unknown> = requestJson(request);
        if (typeof payload.enabled === 'boolean') schedule.enabled = payload.enabled;
        if (typeof payload.time === 'string') schedule.time = payload.time;
        if (typeof payload.timezone === 'string') schedule.timezone = payload.timezone;
        if (payload.prompt === null || typeof payload.prompt === 'string')
          schedule.prompt = payload.prompt as string | null;
        if (payload.promptProfileId === null || typeof payload.promptProfileId === 'string')
          schedule.promptProfileId = payload.promptProfileId;
        schedule.updatedAt = 1_700_000_100;
        return route.fulfill({ json: schedule });
      }
      if (request.method() === 'DELETE') {
        aiSummarySchedules.splice(aiSummarySchedules.indexOf(schedule), 1);
        return route.fulfill({ json: { ok: true } });
      }
    }
    if (path === '/api/admin/accounts' && request.method() === 'GET')
      return route.fulfill({ json: { accounts: [account] } });
    if (/^\/api\/admin\/accounts\/[^/]+\/(archive|restore)$/.test(path) && request.method() === 'POST') {
      return route.fulfill({ json: { ok: true } });
    }
    if (/^\/api\/admin\/accounts\/[^/]+$/.test(path) && request.method() === 'DELETE') {
      return route.fulfill({ json: { ok: true, profileRemoved: true, result: { deleted: {} } } });
    }
    if (path === '/api/admin/stats') {
      return route.fulfill({
        json: { trackedGroups: 1, totalMessages: MESSAGE_COUNT, scrapedUsers: 1, totalMembers: 1 },
      });
    }
    if (path === '/api/admin/api-tokens' && request.method() === 'GET') {
      return route.fulfill({ json: { tokens: apiTokens } });
    }
    if (path === '/api/admin/api-tokens' && request.method() === 'POST') {
      const payload: Record<string, unknown> = requestJson(request);
      const record: MockApiTokenRecord = {
        id: 92,
        name: typeof payload.name === 'string' ? payload.name : '',
        prefix: GENERATED_API_TOKEN.slice(0, 14),
        scopes: mockApiTokenScopes(payload.scopes),
        status: 'active',
        expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : null,
        lastUsedAt: null,
        revokedAt: null,
        requestCount: 0,
        errorCount: 0,
        errorRate: 0,
        averageDurationMs: null,
        lastStatusCode: null,
        createdAt: 1_700_000_500,
      };
      apiTokens.unshift(record);
      return route.fulfill({ status: 201, json: { token: GENERATED_API_TOKEN, record } });
    }
    if (path === '/api/admin/semantic-search' && request.method() === 'GET') {
      return route.fulfill({ json: semanticStatus });
    }
    if (path === '/api/admin/semantic-search/run' && request.method() === 'POST') {
      semanticStatus.ready += Math.min(semanticStatus.pending, 64);
      semanticStatus.pending = Math.max(
        0,
        semanticStatus.eligible - semanticStatus.ready - semanticStatus.failed,
      );
      semanticStatus.coverage = semanticStatus.ready / semanticStatus.eligible;
      semanticStatus.lastRunAt = 1_700_000_600;
      semanticStatus.lastIndexedCount = 64;
      return route.fulfill({ json: { indexed: 64, status: semanticStatus } });
    }
    if (path === '/api/admin/semantic-search/reindex' && request.method() === 'POST') {
      semanticStatus.ready = 0;
      semanticStatus.pending = semanticStatus.eligible;
      semanticStatus.failed = 0;
      semanticStatus.coverage = 0;
      semanticStatus.lastIndexedCount = 0;
      semanticStatus.lastError = null;
      return route.fulfill({ json: { reset: 1000, status: semanticStatus } });
    }
    const auditTokenMatch: RegExpExecArray | null = /^\/api\/admin\/api-tokens\/(\d+)\/audit$/.exec(path);
    if (auditTokenMatch && request.method() === 'GET') {
      const tokenId: number = Number.parseInt(auditTokenMatch[1], 10);
      const token: MockApiTokenRecord | undefined = apiTokens.find((candidate) => candidate.id === tokenId);
      if (!token)
        return route.fulfill({
          status: 404,
          json: { code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' },
        });
      const outcome: string | null = url.searchParams.get('outcome');
      const filtered: MockApiTokenAuditRecord[] = apiTokenAuditFixture
        .filter((entry) => entry.tokenId === tokenId)
        .filter((entry) => {
          if (outcome === 'success') return entry.statusCode < 400;
          if (outcome === 'error') return entry.statusCode >= 400;
          return true;
        });
      const offset: number = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
      const limit: number = Number.parseInt(url.searchParams.get('limit') ?? '50', 10);
      return route.fulfill({
        json: { token, logs: filtered.slice(offset, offset + limit), total: filtered.length },
      });
    }
    const revokeTokenMatch: RegExpExecArray | null = /^\/api\/admin\/api-tokens\/(\d+)\/revoke$/.exec(path);
    if (revokeTokenMatch && request.method() === 'POST') {
      const tokenId: number = Number.parseInt(revokeTokenMatch[1], 10);
      const token: MockApiTokenRecord | undefined = apiTokens.find((candidate) => candidate.id === tokenId);
      if (!token)
        return route.fulfill({
          status: 404,
          json: { code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' },
        });
      token.status = 'revoked';
      token.revokedAt = 1_700_000_600;
      return route.fulfill({ json: token });
    }
    const deleteTokenMatch: RegExpExecArray | null = /^\/api\/admin\/api-tokens\/(\d+)$/.exec(path);
    if (deleteTokenMatch && request.method() === 'DELETE') {
      const tokenId: number = Number.parseInt(deleteTokenMatch[1], 10);
      const tokenIndex: number = apiTokens.findIndex((candidate) => candidate.id === tokenId);
      if (tokenIndex < 0)
        return route.fulfill({
          status: 404,
          json: { code: 'API_TOKEN_NOT_FOUND', error: 'API token not found' },
        });
      apiTokens.splice(tokenIndex, 1);
      return route.fulfill({ status: 204, body: '' });
    }
    if (path === '/api/ui/groups') return route.fulfill({ json: { groups, nextCursor: null } });
    const markAllReadMatch: RegExpExecArray | null =
      /^\/api\/ui\/accounts\/([^/]+)\/groups\/([^/]+)\/read-all$/.exec(path);
    if (markAllReadMatch && request.method() === 'POST') {
      return route.fulfill({
        json: {
          readMessageId: '1001',
          readMessageTime: 1_700_000_000,
          unreadCount: 0,
          firstUnreadMessageId: null,
        },
      });
    }
    if (path === '/api/ui/users') return route.fulfill({ json: { users: [user], total: 1 } });
    if (path === '/api/ui/accounts/acc-1/groups/group-1/members') {
      return route.fulfill({ json: { members: [user], total: 1 } });
    }
    if (path === '/api/ui/messages') {
      const includeRaw: boolean = url.searchParams.get('raw') === '1';
      const visibleMessages: MockMessage[] = includeRaw
        ? fixtureMessages
        : fixtureMessages.map(({ rawJson: _rawJson, ...message }) => message);
      // The search dropdown sends order=desc (+ preview limit) — give it the marker
      // fixture; the main pane's full search (submitted with Enter) omits order=desc
      // and gets the normal messages, so the marker stays unique for the dropdown assertion.
      const isSearchDropdown: boolean | '' | null =
        url.searchParams.get('q') &&
        url.searchParams.get('order') === 'desc' &&
        (url.searchParams.get('limit') === '25' || url.searchParams.get('limit') === '100');
      if (isSearchDropdown) {
        return route.fulfill({
          json: { messages: [{ ...visibleMessages[0], content: '搜索命中的消息' }], nextCursor: null },
        });
      }
      return route.fulfill({ json: { messages: visibleMessages, nextCursor: null } });
    }
    if (path === '/api/ui/messages/window' || path === '/api/ui/messages/context') {
      const includeRaw: boolean = url.searchParams.get('raw') === '1';
      const visibleMessages: MockMessage[] = includeRaw
        ? fixtureMessages
        : fixtureMessages.map(({ rawJson: _rawJson, ...message }) => message);
      if (path === '/api/ui/messages/context' && url.searchParams.get('messageId') === '1005') {
        return route.fulfill({
          json: {
            messages: visibleMessages.filter((message) => message.messageId === '1005'),
          },
        });
      }
      return route.fulfill({ json: { messages: visibleMessages } });
    }
    if (path === '/api/ui/messages/batch' && route.request().method() === 'POST') {
      const payload = (route.request().postDataJSON() ?? {}) as {
        keys?: Array<{ accountId: string; groupId: string; messageId: string }>;
      };
      const keys = Array.isArray(payload.keys) ? payload.keys : [];
      const found: MockMessage[] = [];
      const missing: Array<{ accountId: string; groupId: string; messageId: string }> = [];
      for (const k of keys) {
        const hit = fixtureMessages.find(
          (m) =>
            m.accountId === k.accountId &&
            m.groupId === k.groupId &&
            String(m.messageId) === String(k.messageId),
        );
        if (hit) found.push(hit);
        else missing.push(k);
      }
      return route.fulfill({ json: { messages: found, missing } });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/groups\/[^/]+\/special-follows\/unread$/.test(path)) {
      return route.fulfill({ json: { count: 0, truncated: false, messages: [], followUids: [] } });
    }
    if (path === '/api/ui/special-follows/unread-summary') {
      return route.fulfill({ json: { followUids: [], byGroup: {} } });
    }
    if (path === '/api/ui/messages/jump') return route.fulfill({ json: { messageId: '1001' } });
    if (path === '/api/admin/stats/timeseries') {
      return route.fulfill({
        json: {
          buckets: [
            { label: '2026-07-01', count: 2 },
            { label: '2026-07-02', count: 3 },
          ],
        },
      });
    }
    if (path === '/api/admin/stats/keyword') {
      return route.fulfill({ json: { buckets: [{ label: '2026-07-02', count: 2 }] } });
    }
    if (path === '/api/admin/stats/users') {
      const messageCount: number = userStatsMessageCount;
      const delayMs: number = nextUserStatsResponseDelayMs;
      nextUserStatsResponseDelayMs = 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const rows = [
        {
          uid: '80001',
          screenName: '张三',
          avatarUrl: 'https://tvax1.sinaimg.cn/crop.0.0.100.100/zhangsan.jpg',
          msgCount: messageCount,
          lastMessageTime: 1_700_000_300,
        },
        {
          uid: '80002',
          screenName: '李四',
          avatarUrl: 'https://tvax2.sinaimg.cn/crop.0.0.100.100/lisi.jpg',
          msgCount: 3,
          lastMessageTime: 1_700_000_100,
        },
      ];
      const sortParam = url.searchParams.get('sort');
      if (sortParam === 'count_asc') rows.sort((a, b) => a.msgCount - b.msgCount);
      else if (sortParam === 'recent_asc') rows.sort((a, b) => a.lastMessageTime - b.lastMessageTime);
      else if (sortParam === 'recent_desc') rows.sort((a, b) => b.lastMessageTime - a.lastMessageTime);
      else if (sortParam === 'name_asc') rows.sort((a, b) => a.screenName.localeCompare(b.screenName));
      else rows.sort((a, b) => b.msgCount - a.msgCount);
      return route.fulfill({ json: { users: rows } });
    }
    if (path === '/api/admin/history-jobs') {
      return route.fulfill({
        json: {
          jobs: [
            {
              id: 21,
              accountId: 'acc-1',
              accountLabel: '测试账号',
              groupId: 'group-1',
              groupName: '产品群',
              status: 'running',
              jobKind: 'backfill',
              requestCount: 20,
              intervalSeconds: 6,
              durationSeconds: 0,
              runtimeStatus: 'paused',
              workerOnline: false,
              fetchedCount: 40,
              savedCount: 35,
              exhausted: false,
              createdAt: 1_700_000_000,
              startedAt: 1_700_000_001,
              updatedAt: 1_700_000_061,
            },
          ],
          total: 1,
        },
      });
    }
    if (path === '/api/admin/ai-jobs') {
      return route.fulfill({
        json: {
          jobs: [
            {
              id: 'ai-job-1',
              accountId: 'acc-1',
              groupId: 'group-1',
              fromDate: '2026-08-03',
              toDate: '2026-08-03',
              kind: 'ask',
              status: 'succeeded',
              question: '总结昨天群内发言',
              messageCount: 42,
              sampledMessageCount: 42,
              processedChunks: 2,
              totalChunks: 2,
              usedMessageCount: 42,
              truncated: false,
              model: 'test-model',
              content: '核心讨论话题 [1001]\n测试回答',
              errorCode: null,
              error: null,
              promptTemplateId: 'conversation.ask.v1',
              promptTemplateVersion: 1,
              promptProfileId: null,
              promptProfileVersion: null,
              promptProfileName: null,
              createdAt: 1_700_000_000,
              startedAt: 1_700_000_001,
              finishedAt: 1_700_000_005,
            },
          ],
          total: 1,
        },
      });
    }
    if (
      /^\/api\/history\/jobs\/\d+\/(pause|resume|retry|cancel)$/.test(path) &&
      request.method() === 'POST'
    ) {
      return route.fulfill({ json: { ok: true } });
    }
    if (
      /^\/api\/admin\/accounts\/[^/]+\/groups\/[^/]+\/profile-sync$/.test(path) &&
      request.method() === 'POST'
    ) {
      return route.fulfill({
        json: { ok: true, job: { id: 22, status: 'queued', jobKind: 'profile-sync' } },
      });
    }
    if (path === '/api/admin/messages/trash' && request.method() === 'GET') {
      return route.fulfill({ json: { messages: [], total: 0 } });
    }
    if (path === '/api/admin/messages/trash/restore' && request.method() === 'POST') {
      return route.fulfill({ json: { restored: 0 } });
    }
    if (path === '/api/admin/messages/trash/purge' && request.method() === 'POST') {
      return route.fulfill({ json: { deleted: { messages: 0, assets: 0 } } });
    }
    if (path === '/api/admin/message-filters' && request.method() === 'GET') {
      return route.fulfill({
        json: {
          settings: {
            hideAllSystem: false,
            hideFansGroup: true,
            exemptSpecialFollows: false,
            rules: [],
            updatedAt: 1_700_000_000,
          },
          stats: {
            totalBlocked: 0,
            hideAllSystemCount: 0,
            hideFansGroupCount: 0,
            ruleCounts: {},
            computedAt: 1_700_000_000,
          },
        },
      });
    }
    if (path === '/api/admin/message-filters' && request.method() === 'PATCH') {
      const payload: Record<string, unknown> = requestJson(request);
      const rawRules = Array.isArray(payload.rules) ? payload.rules : [];
      const savedRules = rawRules.map((entry, idx) => {
        const r = isJsonObject(entry) ? entry : {};
        return {
          id: typeof r.id === 'string' && r.id ? r.id : `rule-${idx + 1}`,
          enabled: r.enabled !== false,
          matchType: typeof r.matchType === 'string' ? r.matchType : 'keyword',
          pattern: typeof r.pattern === 'string' ? r.pattern : '',
          systemOnly: Boolean(r.systemOnly),
          groupIds: Array.isArray(r.groupIds) ? r.groupIds.map(String) : [],
          note: typeof r.note === 'string' ? r.note : '',
        };
      });
      const ruleCounts: Record<string, number> = {};
      for (const r of savedRules) {
        ruleCounts[r.id] = 0;
      }
      return route.fulfill({
        json: {
          settings: {
            hideAllSystem: Boolean(payload.hideAllSystem),
            hideFansGroup: Boolean(payload.hideFansGroup),
            exemptSpecialFollows: Boolean(payload.exemptSpecialFollows),
            rules: savedRules,
            updatedAt: 1_700_000_500,
          },
          stats: {
            totalBlocked: 0,
            hideAllSystemCount: 0,
            hideFansGroupCount: 0,
            ruleCounts,
            computedAt: 1_700_000_500,
          },
        },
      });
    }
    if (path === '/api/admin/telegram-bots') return route.fulfill({ json: { bots: [] } });
    if (path === '/api/admin/channels') {
      const platform: string | null = url.searchParams.get('platform');
      return route.fulfill({
        json: { channels: platform === 'telegram' ? [notifyChannel, notifyChannelB] : [] },
      });
    }
    if (path === '/api/admin/targets/parse') return route.fulfill({ json: { targets: ['8258536521'] } });
    if (path === '/api/admin/targets') return route.fulfill({ json: { targets: notifyTargets } });
    if (path === '/api/admin/whitelist')
      return route.fulfill({ json: { grants: [notifyGrant, notifyGrantGroup] } });
    if (path === '/api/admin/whitelist/21/overview')
      return route.fulfill({
        json: {
          grant: notifyGrant,
          rules: [notifyRule],
          pushes: [],
          logs: [],
        },
      });
    if (path === '/api/admin/rules') return route.fulfill({ json: { rules: [notifyRule] } });
    if (path === '/api/admin/auth-codes' && request.method() === 'POST')
      return route.fulfill({ json: { code: 'AUTH-GENERATED' } });
    if (path === '/api/admin/auth-codes') return route.fulfill({ json: { codes: [notifyAuthCode] } });
    if (path === '/api/admin/activity-logs') return route.fulfill({ json: { logs: [] } });
    if (path === '/api/admin/stats/overview') {
      return route.fulfill({
        json: {
          totals: { pushCount: 5, hitCount: 8, sentCount: 5, failedCount: 0, successRate: 1 },
          channels: [
            {
              platform: 'telegram',
              channelConfigId: 2,
              chatCount: 1,
              ruleCount: 1,
              pushCount: 5,
              hitCount: 8,
              sentCount: 5,
              failedCount: 0,
              successRate: 1,
            },
          ],
          failures: [],
        },
      });
    }
    if (
      path === '/api/admin/stats/by-chat' ||
      path === '/api/admin/stats/by-rule' ||
      path === '/api/admin/stats/by-keyword'
    ) {
      return route.fulfill({ json: { buckets: [] } });
    }
    if (path === '/api/admin/onboarding' && request.method() === 'POST') {
      const rawMode: unknown = requestJson(request).mode;
      const mode: 'qr' | 'sms' = rawMode === 'sms' ? 'sms' : 'qr';
      return route.fulfill({
        json: {
          session: {
            id: 55,
            mode,
            status: mode === 'sms' ? 'awaiting_code' : 'awaiting_scan',
            qrImage:
              mode === 'qr' ? 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' : null,
            qrExpiresAt: null,
            accountId: null,
            error: null,
            codeRequestedAt: 1_700_000_000,
            smsResendRequestedAt: null,
          },
        },
      });
    }
    if (path === '/api/admin/onboarding/55' && request.method() === 'GET') {
      return route.fulfill({
        json: {
          session: {
            id: 55,
            mode: 'sms',
            status: 'awaiting_code',
            qrImage: null,
            qrExpiresAt: null,
            accountId: null,
            error: null,
            codeRequestedAt: 1_700_000_000,
            smsResendRequestedAt: null,
          },
        },
      });
    }
    if (path === '/api/admin/onboarding/55/resend-code' && request.method() === 'POST') {
      return route.fulfill({
        json: {
          session: {
            id: 55,
            mode: 'sms',
            status: 'awaiting_code',
            qrImage: null,
            qrExpiresAt: null,
            accountId: null,
            error: null,
            codeRequestedAt: 1_700_000_100,
            smsResendRequestedAt: 1_700_000_100,
          },
        },
      });
    }
    if (path === '/api/admin/export/jobs' && request.method() === 'GET') {
      return route.fulfill({ json: { jobs: exportJobs } });
    }
    if (
      (path === '/api/admin/export/jobs/messages' || path === '/api/admin/export/jobs/user') &&
      request.method() === 'POST'
    ) {
      const input: Record<string, unknown> = requestJson(request);
      const job: {
        id: string;
        kind: string;
        accountId: unknown;
        groupId: unknown;
        format: unknown;
        status: string;
        createdAt: number;
        finishedAt: number;
        expiresAt: number;
        filename: string;
        size: number;
        errorCode: null;
      } = {
        id: `00000000-0000-4000-8000-${String(exportJobs.length + 1).padStart(12, '0')}`,
        kind: path.endsWith('/user') ? 'user' : 'messages',
        accountId: input.accountId,
        groupId: input.groupId,
        format: input.format,
        status: 'ready',
        createdAt: Date.now(),
        finishedAt: Date.now(),
        expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        filename: path.endsWith('/user') ? 'messages.zip' : 'messages.csv',
        size: 27,
        errorCode: null,
      };
      exportJobs.unshift(job);
      return route.fulfill({ status: 202, json: { job } });
    }
    if (/^\/api\/admin\/export\/jobs\/[^/]+\/download$/u.test(path)) {
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'content-disposition': "attachment; filename*=UTF-8''messages.csv",
        },
        body: 'messageId,content\n1001,test',
      });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/direct-messages\/contacts$/u.test(path) && request.method() === 'GET') {
      return route.fulfill({
        json: {
          contacts: [
            {
              uid: '80001',
              screenName: '张三',
              avatarUrl: '',
              lastMessage: '最近怎么样',
              lastMessageTime: 1_700_000_500,
              unreadCount: 2,
              isUnfollowed: false,
              messageCount: 2,
              syncedAt: 1_700_000_500,
            },
            {
              uid: '80009',
              screenName: '陌生来信',
              avatarUrl: '',
              lastMessage: '你好，未关注人留言',
              lastMessageTime: 1_700_000_400,
              unreadCount: 1,
              isUnfollowed: true,
              messageCount: 1,
              syncedAt: 1_700_000_400,
            },
          ],
        },
      });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/[^/]+\/messages$/u.test(path) &&
      request.method() === 'GET'
    ) {
      return route.fulfill({
        json: {
          messages: [
            {
              messageId: '7001',
              senderUid: '80001',
              senderName: '张三',
              recipientUid: '90001',
              content: '你好呀，这条是私信',
              messageTime: 1_700_000_400,
              assets: [],
            },
            {
              messageId: '7002',
              senderUid: '90001',
              senderName: '测试账号',
              recipientUid: '80001',
              content: '收到，右侧气泡回复',
              messageTime: 1_700_000_500,
              assets: [],
            },
          ],
          nextMaxId: null,
          selfUid: '90001',
          canBackfill: true,
        },
      });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/[^/]+\/read$/u.test(path) &&
      request.method() === 'POST'
    ) {
      return route.fulfill({ json: { ok: true, uid: '80001', unreadCount: 0 } });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/groups\/[^/]+\/messages\/[^/]+\/attitude$/u.test(path) &&
      request.method() === 'POST'
    ) {
      const input: Record<string, unknown> = requestJson(request);
      return route.fulfill({
        json: { ok: true, attitude: String(input.attitude ?? ''), type: Number(input.type ?? 1) },
      });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/groups\/[^/]+\/messages\/file$/u.test(path) &&
      request.method() === 'POST'
    ) {
      return route.fulfill({ json: { ok: true, event: { newestMessageId: '9003' } } });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/direct-messages$/u.test(path) && request.method() === 'POST') {
      const input: Record<string, unknown> = requestJson(request);
      return route.fulfill({ json: { ok: true, uid: String(input.uid ?? ''), mid: '9001' } });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/direct-messages\/image$/u.test(path) && request.method() === 'POST') {
      const input: Record<string, unknown> = requestJson(request);
      return route.fulfill({ json: { ok: true, uid: String(input.uid ?? ''), mid: '9002' } });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/direct-messages\/file$/u.test(path) && request.method() === 'POST') {
      return route.fulfill({ json: { ok: true, uid: '80001', mid: '9004', fid: 'fid-dm-file-1' } });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/direct-messages\/video$/u.test(path) && request.method() === 'POST') {
      return route.fulfill({ json: { ok: true, uid: '80001', mid: '9005', fid: 'fid-dm-video-1' } });
    }
    const dmRecallMatch: RegExpExecArray | null =
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/([^/]+)\/recall$/u.exec(path);
    if (dmRecallMatch && request.method() === 'POST') {
      return route.fulfill({ json: { ok: true, mid: decodeURIComponent(dmRecallMatch[1]) } });
    }
    const dmDestroyMatch: RegExpExecArray | null =
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/([^/]+)\/destroy$/u.exec(path);
    if (dmDestroyMatch && request.method() === 'POST') {
      return route.fulfill({ json: { ok: true, mid: decodeURIComponent(dmDestroyMatch[1]) } });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/public\/destroy-all$/u.test(path) &&
      request.method() === 'POST'
    ) {
      return route.fulfill({ json: { ok: true } });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/block-status$/u.test(path) &&
      request.method() === 'GET'
    ) {
      const uidsParam: string = url.searchParams.get('uids') ?? '';
      const includePublic: boolean = url.searchParams.get('includePublic') === '1';
      const users: Record<string, { blocked: boolean; blockedInteractive: boolean }> = {};
      for (const uid of uidsParam.split(',').filter(Boolean)) {
        users[uid] = { blocked: Boolean(blockedDmUsers.get(uid)), blockedInteractive: false };
      }
      return route.fulfill({
        json: { users, publicBlocked: includePublic ? publicDmBlocked : null },
      });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/direct-messages\/block$/u.test(path) && request.method() === 'POST') {
      const input: Record<string, unknown> = requestJson(request);
      const uids: string[] = Array.isArray(input.uids)
        ? input.uids.filter((v): v is string => typeof v === 'string')
        : [];
      const blocked: boolean = Boolean(input.blocked);
      for (const uid of uids) blockedDmUsers.set(uid, blocked);
      return route.fulfill({ json: { ok: true, blocked, uids } });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/public\/block-all$/u.test(path) &&
      request.method() === 'POST'
    ) {
      const input: Record<string, unknown> = requestJson(request);
      publicDmBlocked = Boolean(input.blocked);
      return route.fulfill({ json: { ok: true, blocked: publicDmBlocked } });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/friends\/bilateral$/u.test(path) && request.method() === 'GET') {
      const q: string = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const friends = [
        {
          uid: '80011',
          screenName: '互关好友甲',
          avatarUrl: '',
          verified: true,
          description: '双向关注测试用户',
        },
        {
          uid: '80012',
          screenName: '互关好友乙',
          avatarUrl: '',
          verified: false,
          description: '普通测试用户',
        },
      ].filter((f) => !q || f.screenName.toLowerCase().includes(q) || f.uid.includes(q));
      return route.fulfill({ json: { friends } });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/weibo-users\/lookup$/u.test(path) && request.method() === 'GET') {
      const uidParam: string = (url.searchParams.get('uid') ?? '').trim();
      const nameParam: string = (url.searchParams.get('screenName') ?? '').trim();
      const resolvedUid: string = uidParam || '888888';
      const resolvedName: string = nameParam || `微博用户_${resolvedUid}`;
      return route.fulfill({
        json: {
          user: {
            uid: resolvedUid,
            screenName: resolvedName,
            avatarUrl: '',
            verified: false,
            description: '通过查找接口获取的资料',
          },
        },
      });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/conversations\/pin$/u.test(path) && request.method() === 'POST') {
      const input: Record<string, unknown> = requestJson(request);
      return route.fulfill({
        json: {
          ok: true,
          targetType: input.targetType === 'group' ? 'group' : 'dm',
          targetId: String(input.targetId ?? ''),
          pinned: Boolean(input.pinned),
        },
      });
    }
    const groupNotifyMatch: RegExpExecArray | null =
      /^\/api\/ui\/accounts\/[^/]+\/groups\/([^/]+)\/notification-setting$/u.exec(path);
    if (groupNotifyMatch) {
      const groupId: string = decodeURIComponent(groupNotifyMatch[1]);
      if (request.method() === 'GET') {
        return route.fulfill({ json: { ok: true, groupId, muted: Boolean(mutedGroups.get(groupId)) } });
      }
      if (request.method() === 'POST') {
        const input: Record<string, unknown> = requestJson(request);
        const muted: boolean = Boolean(input.muted);
        mutedGroups.set(groupId, muted);
        return route.fulfill({ json: { ok: true, groupId, muted } });
      }
    }
    const groupFetchLiveMatch: RegExpExecArray | null =
      /^\/api\/ui\/accounts\/[^/]+\/groups\/([^/]+)\/messages\/fetch-live$/u.exec(path);
    if (groupFetchLiveMatch && request.method() === 'POST') {
      const input: Record<string, unknown> = requestJson(request);
      const ids: string[] = Array.isArray(input.messageIds)
        ? input.messageIds.filter((v): v is string => typeof v === 'string')
        : [];
      return route.fulfill({
        json: {
          messages: ids.map((id) => ({
            messageId: id,
            senderUid: '80001',
            senderName: '张三',
            content: `实时拉取的群消息 #${id}`,
            messageTime: 1_700_000_100,
            mediaType: 0,
            raw: { id, content: `实时拉取的群消息 #${id}` },
          })),
        },
      });
    }
    if (
      /^\/api\/ui\/accounts\/[^/]+\/direct-messages\/fetch-live$/u.test(path) &&
      request.method() === 'POST'
    ) {
      const input: Record<string, unknown> = requestJson(request);
      const ids: string[] = Array.isArray(input.messageIds)
        ? input.messageIds.filter((v): v is string => typeof v === 'string')
        : [];
      return route.fulfill({
        json: {
          messages: ids.map((id) => ({
            messageId: id,
            senderUid: '80001',
            senderName: '张三',
            recipientUid: '90001',
            content: `实时拉取的私信 #${id}`,
            messageTime: 1_700_000_400,
            assets: [],
          })),
        },
      });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/short-url\/info$/u.test(path) && request.method() === 'GET') {
      const shortUrl: string = url.searchParams.get('url') ?? '';
      return route.fulfill({
        json: {
          urlShort: shortUrl,
          urlLong: 'https://weibo.com/article/expanded-demo',
          title: '微博官方长文标题',
          description: '展开后的短链描述',
          type: 0,
          result: true,
        },
      });
    }
    if (path === '/api/ui/emojis/manifest' && request.method() === 'GET') {
      return route.fulfill({
        json: {
          emojis: emojiManifest,
          updatedAt: emojiManifestUpdatedAt,
          count: Object.keys(emojiManifest).length,
        },
      });
    }
    if (/^\/api\/ui\/accounts\/[^/]+\/emojis\/sync$/u.test(path) && request.method() === 'POST') {
      const syncedEmojis: Record<string, string> = {
        ...emojiManifest,
        测试新表情: '/api/ui/assets/proxy?url=mock-emoji',
      };
      const added: number = Object.keys(syncedEmojis).length - Object.keys(emojiManifest).length;
      emojiManifest = syncedEmojis;
      emojiManifestUpdatedAt = 1_700_000_999;
      return route.fulfill({
        json: {
          ok: true,
          total: Object.keys(emojiManifest).length,
          added,
          updatedAt: emojiManifestUpdatedAt,
          emojis: emojiManifest,
        },
      });
    }
    if (path === '/api/ui/assets/proxy') {
      return route.fulfill({
        status: 200,
        contentType: 'image/gif',
        body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'),
      });
    }
    return route.fulfill({ json: { ok: true } });
  });

  return {
    requests,
    requestsFor(method, path) {
      return requests.filter(
        (request) => request.method() === method && new URL(request.url()).pathname === path,
      );
    },
    delayNextUserStatsResponse(delayMs) {
      nextUserStatsResponseDelayMs = delayMs;
    },
    setUserStatsMessageCount(count) {
      userStatsMessageCount = count;
    },
    setNotifyTargetEnabled(targetId, enabled) {
      const target: (typeof notifyTargets)[number] | undefined = notifyTargets.find(
        (entry) => entry.id === targetId,
      );
      if (target) target.enabled = enabled ? 1 : 0;
    },
    sendWebSocketEvent(event) {
      if (!sendWebSocketEvent) throw new Error('No mocked WebSocket connection is open');
      sendWebSocketEvent(JSON.stringify(event));
    },
  };
}

export async function assertMountedWithoutErrors(page: Page, url: string): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  expect(errors, `browser errors: ${errors.join('; ')}`).toEqual([]);
}

export async function openAdminTab(page: Page, name: string): Promise<MockApi> {
  const api: MockApi = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('tab', { name }).click();
  return api;
}

export async function respondToConfirmDialog(
  page: Page,
  options: {
    action?: 'confirm' | 'cancel';
    expectText?: string | RegExp;
    input?: string;
  } = {},
): Promise<void> {
  const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '确认操作' });
  await expect(dialog).toBeVisible();
  if (options.expectText !== undefined) {
    await expect(dialog).toContainText(options.expectText);
  }
  if (options.input !== undefined) {
    await dialog.locator('input').fill(options.input);
  }
  const buttonName: '取消' | '确认' = options.action === 'cancel' ? '取消' : '确认';
  await dialog.getByRole('button', { name: buttonName, exact: true }).click();
  await expect(dialog).toBeHidden();
}
