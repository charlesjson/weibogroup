import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type { GroupWindowEvent } from '../types.js';
import type { AppConfig } from '../config.js';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../api-token.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../auth/session.js';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { SemanticSearchService } from '../semantic-search/service.js';
import type { ViewerContext } from './context.js';
import { registerApiRoutes } from './routes/api.js';
import { createAssetCache } from './services/asset-cache.js';
import { createRealtimeBroadcaster } from './ws/realtime.js';
import { registerRealtimeRoutes } from './ws/routes.js';
import { WebSocket } from 'ws';
import { processAlertEvent } from '../notify/match-event.js';

const config = {
  chatUrl: 'https://api.weibo.com/chat#/chat',
  profileDir: '.p',
  profilesRootDir: '/tmp',
  databaseUrl: '',
  captureDir: 'captures',
  pollIntervalMs: 15_000,
  publicBaseUrl: 'http://localhost:8787/',
  contactSyncIntervalMs: 900_000,
  timezone: 'Asia/Shanghai',
  realtimeEnabled: false,
  realtimeConnectTimeoutMs: 30_000,
  historyScrollPages: 0,
  queryCount: 20,
  webPort: 8787,
  headless: true,
  chromiumArgs: [],
  redisChannel: 'x',
  redisConnectTimeoutMs: 2000,
  registrationEnabled: true,
  semanticSearch: {
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    batchSize: 64,
    pollIntervalMs: 5000,
    reconcileLimit: 1000,
    candidateLimit: 200,
    requestTimeoutMs: 30_000,
    maxInputCharacters: 6000,
    lexicalWeight: 0.45,
    semanticWeight: 0.55,
  },
  llm: {
    enabled: false,
    provider: 'openai',
    protocol: 'responses',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    maxMessages: 2000,
    maxInputCharacters: 120000,
    maxOutputTokens: 3000,
    requestsPerWindow: 10,
    rateLimitWindowSeconds: 60,
    maxConcurrentRequests: 2,
    requestTimeoutMs: 60_000,
    maxResponseBytes: 2 * 1024 * 1024,
    maxQueuedJobsPerUser: 8,
  },
  governorMode: 'enforce',
  weiboRateLimit: { burst: 3, intervalMs: 2000 },
  catchupIntervalMsRange: [3000, 8000],
} as AppConfig;

describe('registered-user resource isolation', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;
  let address: string;
  let context: ViewerContext;
  let realtime: ReturnType<typeof createRealtimeBroadcaster>;
  let adminId: string;
  let memberId: string;
  let adminCookie: string;
  let memberCookie: string;
  let adminApiToken: string;
  let memberApiTokenId: number;
  let memberAccountId: string;
  let memberHistoryJobId: number;
  let memberOnboardingId: number;
  let memberTargetId: number;
  let memberRuleId: number;

  before(async () => {
    db = await createTestDatabase();
    const admin = await db.auth.register({
      username: 'tenant-admin',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: false,
    });
    const member = await db.auth.register({
      username: 'tenant-member',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: true,
    });
    adminId = admin.id;
    memberId = member.id;

    const createSession = async (userId: string): Promise<string> => {
      const token = generateSessionToken();
      await db.auth.createSession({
        userId,
        tokenHash: hashSessionToken(token),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      return `${USER_SESSION_COOKIE}=${token}`;
    };
    adminCookie = await createSession(adminId);
    memberCookie = await createSession(memberId);

    adminApiToken = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: adminId,
      name: 'admin ai',
      tokenHash: hashApiToken(adminApiToken),
      prefix: apiTokenPrefix(adminApiToken),
      scopes: ['api:read'],
    });
    const memberToken = generateApiToken();
    memberApiTokenId = (
      await db.apiTokens.create({
        ownerUserId: memberId,
        name: 'member ai',
        tokenHash: hashApiToken(memberToken),
        prefix: apiTokenPrefix(memberToken),
        scopes: ['api:read'],
      })
    ).id;

    const seedOwner = async (ownerUserId: string, suffix: string) => {
      const accountId = `${suffix}-account`;
      const groupId = `${suffix}-group`;
      const messageId = `${suffix}-message`;
      const uid = `${suffix}-user`;
      assert.equal(
        await db.accounts.upsertAccount({
          ownerUserId,
          accountId,
          profileDir: `/tmp/${accountId}`,
        }),
        true,
      );
      await db.groups.upsertGroup(accountId, groupId, `${suffix} group`);
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime: 100,
        senderUid: uid,
        senderName: `${suffix} sender`,
        content: `${suffix} private content`,
        rawJson: {},
      });
      await db.users.upsertUserProfile({ uid, screenName: `${suffix} profile` });
      await db.users.upsertGroupMember(accountId, groupId, uid);
      const historyJob = await db.groups.enqueueHistoryJob(accountId, groupId, 20, 1);
      const onboarding = await db.onboarding.createSession({ ownerUserId, mode: 'qr', label: suffix });
      const channel = await db.telegram.upsertTelegramBot({
        ownerUserId,
        label: `${suffix} bot`,
        botToken: `${suffix}-bot-token`,
        enabled: true,
      });
      const target = await db.targets.upsertTarget({
        ownerUserId,
        platform: 'telegram',
        channelConfigId: channel.id,
        chatId: `${suffix}-chat`,
        displayName: `${suffix} target`,
      });
      const rule = await db.rules.createRule({
        ownerUserId,
        platform: 'telegram',
        channelConfigId: channel.id,
        targetId: target.id,
        name: `${suffix} rule`,
        keywords: [suffix],
        sourceAccounts: [accountId],
      });
      await db.alerts.insertAlertEvent({
        accountId,
        groupId,
        messageId,
        source: 'test',
        payloadJson: JSON.stringify({ content: `${suffix} private content` }),
      });
      const event = (await db.alerts.listRecentAlertEvents(20)).find((row) => row.accountId === accountId)!;
      await db.rules.insertPushJobs([
        {
          ownerUserId,
          alertEventId: event.id,
          platform: 'telegram',
          channelConfigId: channel.id,
          ruleId: rule.id,
          targetChat: `${suffix}-chat`,
          ruleHitIds: [],
          alertJson: '{}',
        },
      ]);
      await db.activity.log({
        ownerUserId,
        kind: 'test',
        platform: 'telegram',
        channelConfigId: channel.id,
        chatId: `${suffix}-chat`,
        action: `${suffix}.private`,
      });
      return { accountId, groupId, messageId, uid, historyJob, onboarding, channel, target, rule };
    };

    await seedOwner(adminId, 'admin');
    const memberResources = await seedOwner(memberId, 'member');
    memberAccountId = memberResources.accountId;
    memberHistoryJobId = memberResources.historyJob.id;
    memberOnboardingId = memberResources.onboarding.id;
    memberTargetId = memberResources.target.id;
    memberRuleId = memberResources.rule.id;

    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    context = {
      app,
      config,
      db,
      assetCache: await createAssetCache(db, undefined),
      semanticSearch: new SemanticSearchService(db, config.semanticSearch),
      publicDir: '/tmp',
      websocketClients: new Set(),
    };
    await app.register(fastifyWebsocket);
    realtime = createRealtimeBroadcaster(context);
    await registerApiRoutes(app, context, realtime.broadcast);
    registerRealtimeRoutes(context, realtime);
    address = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  after(async () => {
    await app.close();
    await db.close();
  });

  test('reading positions count the exact visible suffix, advance monotonically and stay owner scoped', async () => {
    const accountId = memberAccountId,
      groupId = 'reading-test';
    await db.groups.upsertGroup(accountId, groupId, 'reading');
    const put = (id: string, time: number) =>
      db.messages.upsertMessage({
        accountId,
        groupId,
        messageId: id,
        messageTime: time,
        content: id,
        rawJson: {},
      });
    await put('9', 100);
    await put('10', 100);
    await put('80000000000000001', 101);
    const url = `/api/ui/accounts/${accountId}/groups/${groupId}/read-position`;
    const mark = (id: string, cookie = memberCookie) =>
      app.inject({ method: 'POST', url, headers: { cookie }, payload: { messageId: id } });
    const list = async () => {
      const resp = await app.inject({
        url: `/api/ui/groups?accountId=${accountId}`,
        headers: { cookie: memberCookie },
      });
      return resp.json().groups.find((g: { groupId: string }) => g.groupId === groupId);
    };
    assert.equal((await list()).unreadCount, 3);
    assert.equal((await mark('9')).json().firstUnreadMessageId, '10');
    await put('8', 95);
    assert.equal((await list()).unreadCount, 2);
    await Promise.all([mark('10'), mark('9')]);
    const group = await list();
    assert.equal(group.readMessageId, '10');
    assert.equal(group.unreadCount, 1);
    assert.equal(group.firstUnreadMessageId, '80000000000000001');
    assert.equal((await mark('80000000000000001', adminCookie)).statusCode, 404);
    const after = await app.inject({
      url: `/api/ui/messages/window?accountId=${accountId}&groupId=${groupId}&afterMessageId=11&afterMessageTime=100`,
      headers: { cookie: memberCookie },
    });
    assert.deepEqual(
      after.json().messages.map((m: { messageId: string }) => m.messageId),
      ['80000000000000001'],
    );
    assert.equal((await mark('80000000000000001')).json().unreadCount, 0);
  });

  test('live browser subscriptions send content only for the selected group and protect task notifications', async (t) => {
    const open = async (cookie: string, group: string) => {
      const socket = new WebSocket(
        address.replace('http:', 'ws:') + `/ws?live=1&jobs=1&accountId=${memberAccountId}&groupId=${group}`,
        { headers: { cookie, origin: address } },
      );
      const frames: Array<Record<string, unknown>> = [];
      socket.on('message', (data) => frames.push(JSON.parse(data.toString())));
      t.after(() => socket.terminate());
      await once(socket, 'message', { signal: AbortSignal.timeout(3000) });
      return { socket, frames };
    };
    const groupId = 'live-window-test';
    await db.groups.upsertGroup(memberAccountId, groupId, 'live window');
    const append = (messageId: string, messageTime: number) =>
      db.messages.upsertMessage({
        accountId: memberAccountId,
        groupId,
        messageId,
        messageTime,
        content: 'ws',
        rawJson: { privateField: true },
      });
    await append('201', 201);
    const current = await open(memberCookie, groupId);
    const sidebar = await open(memberCookie, 'other-group');
    const foreign = await open(adminCookie, groupId);
    const readGroup = (socket: WebSocket) =>
      new Promise<GroupWindowEvent>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No group update')), 3000);
        const receive = (data: Buffer) => {
          const frame = JSON.parse(data.toString());
          if (frame.type !== 'group-updated') return;
          clearTimeout(timer);
          socket.off('message', receive);
          resolve(frame);
        };
        socket.on('message', receive);
      });
    const received = Promise.all([readGroup(current.socket), readGroup(sidebar.socket)]);
    await realtime.broadcast({ type: 'group-updated', accountId: memberAccountId, groupId });
    const [active, other] = await received;
    assert.ok(active.window);
    assert.equal(active.window.messages[0].messageId, '201');
    assert.equal(active.window.messages[0].rawJson, undefined);
    assert.equal(other.window, undefined);
    assert.equal(other.unreadCount, 1);
    await append('202', 202);
    const update = readGroup(current.socket);
    await realtime.broadcast({ type: 'group-updated', accountId: memberAccountId, groupId });
    const next = await update;
    assert.equal(next.window?.previousMessageId, '201');
    assert.deepEqual(
      next.window?.messages.map((row) => row.messageId),
      ['202'],
    );
    const task = once(current.socket, 'message', { signal: AbortSignal.timeout(3000) });
    await realtime.notifyTask(memberId, {
      type: 'task-updated',
      task: 'ai',
      accountId: memberAccountId,
      groupId,
      id: 'job',
      status: 'succeeded',
    });
    assert.equal(JSON.parse((await task)[0].toString()).id, 'job');
    assert.ok(foreign.frames.every((f) => f.type === 'ready'));
  });

  test('AI tokens see only their owner accounts, messages, users and resource keys', async () => {
    const auth = { authorization: `Bearer ${adminApiToken}` };
    const accounts = await app.inject({ method: 'GET', url: '/api/v1/accounts', headers: auth });
    assert.deepEqual(
      accounts.json().accounts.map((row: { accountId: string }) => row.accountId),
      ['admin-account'],
    );

    const messages = await app.inject({ method: 'GET', url: '/api/v1/messages', headers: auth });
    assert.deepEqual(
      messages.json().messages.map((row: { accountId: string }) => row.accountId),
      ['admin-account'],
    );

    const guessedMessage = await app.inject({
      method: 'POST',
      url: '/api/v1/messages/batch',
      headers: auth,
      payload: {
        keys: [{ accountId: 'member-account', groupId: 'member-group', messageId: 'member-message' }],
      },
    });
    assert.equal(guessedMessage.json().messages.length, 0);
    assert.equal(guessedMessage.json().missing.length, 1);

    const guessedUser = await app.inject({ method: 'GET', url: '/api/v1/users/member-user', headers: auth });
    assert.equal(guessedUser.statusCode, 404);
  });

  test('browser management rejects cross-user account, history, onboarding and API-token IDs', async () => {
    const headers = { cookie: adminCookie };
    const accounts = await app.inject({ method: 'GET', url: '/api/admin/accounts', headers });
    assert.deepEqual(
      accounts.json().accounts.map((row: { accountId: string }) => row.accountId),
      ['admin-account'],
    );

    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: `/api/ui/history/jobs/${memberHistoryJobId}`,
          headers,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/history/jobs/${memberHistoryJobId}/cancel`,
          headers,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: `/api/admin/onboarding/${memberOnboardingId}`,
          headers,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: `/api/admin/api-tokens/${memberApiTokenId}/audit`,
          headers,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/api-tokens/${memberApiTokenId}/revoke`,
          headers,
        })
      ).statusCode,
      404,
    );

    const trackedMutation = await app.inject({
      method: 'PATCH',
      url: '/api/admin/accounts/member-account/groups/member-group',
      headers,
      payload: { tracked: false },
    });
    assert.equal(trackedMutation.statusCode, 404);
    const memberGroup = (await db.groups.listGroups(memberAccountId)).find(
      (row) => row.groupId === 'member-group',
    );
    assert.equal(memberGroup?.tracked, 1);

    const historyMutation = await app.inject({
      method: 'POST',
      url: '/api/ui/history/jobs',
      headers,
      payload: { accountId: 'member-account', groupId: 'member-group' },
    });
    assert.equal(historyMutation.statusCode, 404);

    const profileSyncMutation = await app.inject({
      method: 'POST',
      headers,
      url: '/api/admin/accounts/member-account/groups/member-group/profile-sync',
    });
    assert.equal(profileSyncMutation.statusCode, 404);

    const assetRead = await app.inject({
      method: 'GET',
      headers,
      url: '/api/ui/assets/proxy?accountId=member-account&url=https%3A%2F%2Fwx1.sinaimg.cn%2Fprivate.jpg',
    });
    assert.equal(assetRead.statusCode, 404);

    const claimed = await app.inject({
      method: 'POST',
      url: '/api/admin/accounts',
      headers,
      payload: { accountId: memberAccountId, profileDir: '/tmp/admin-attempted-claim' },
    });
    assert.equal(claimed.statusCode, 409);
    assert.equal(claimed.json().code, 'ACCOUNT_ALREADY_OWNED');
  });

  test('notification channels, targets, rules, jobs and activity stay owner-scoped', async () => {
    const headers = { cookie: adminCookie };
    const adminTarget = (await db.targets.listTargets({ ownerUserId: adminId }))[0]!;
    const channels = await app.inject({ method: 'GET', url: '/api/admin/channels', headers });
    assert.deepEqual(
      channels.json().channels.map((row: { label: string }) => row.label),
      ['admin bot'],
    );
    await db.heartbeats.upsertHeartbeat({
      workerKey: `telegram-bot:${(await db.telegram.listTelegramBots(adminId))[0]!.id}`,
      owner: adminId,
      sessionStatus: 'active',
      breakerState: 'closed',
      touchLastPollOkAt: true,
      countersJson: { state: 'active', secret: 'admin-only' },
    });
    await db.heartbeats.upsertHeartbeat({
      workerKey: `telegram-bot:${(await db.telegram.listTelegramBots(memberId))[0]!.id}`,
      owner: memberId,
      sessionStatus: 'degraded',
      breakerState: 'open',
      countersJson: { state: 'degraded', secret: 'member-only' },
    });
    const channelsWithStatus = await app.inject({ method: 'GET', url: '/api/admin/channels', headers });
    const listedWithStatus = channelsWithStatus.json().channels[0] as {
      pollingStatus?: { sessionStatus?: string; counters?: { secret?: string } };
    };
    assert.equal(listedWithStatus.pollingStatus?.sessionStatus, 'active');
    assert.equal(listedWithStatus.pollingStatus?.counters?.secret, 'admin-only');
    assert.doesNotMatch(JSON.stringify(channelsWithStatus.json()), /member-only/u);
    const adminBot = (await db.telegram.listTelegramBots(adminId))[0]!;
    await db.telegram.setTelegramBotEnabled(adminBot.id, false, adminId);
    const disabledChannels = await app.inject({ method: 'GET', url: '/api/admin/channels', headers });
    assert.equal(disabledChannels.json().channels[0]?.pollingStatus, null);
    await db.telegram.setTelegramBotEnabled(adminBot.id, true, adminId);
    const targets = await app.inject({ method: 'GET', url: '/api/admin/targets', headers });
    assert.deepEqual(
      targets.json().targets.map((row: { chatId: string }) => row.chatId),
      ['admin-chat'],
    );
    const rules = await app.inject({ method: 'GET', url: '/api/admin/rules', headers });
    assert.deepEqual(
      rules.json().rules.map((row: { name: string }) => row.name),
      ['admin rule'],
    );
    const jobs = await app.inject({ method: 'GET', url: '/api/admin/push-jobs', headers });
    assert.deepEqual(
      jobs.json().jobs.map((row: { targetChat: string }) => row.targetChat),
      ['admin-chat'],
    );
    const activity = await app.inject({ method: 'GET', url: '/api/admin/activity-logs', headers });
    assert.deepEqual(
      activity.json().logs.map((row: { action: string }) => row.action),
      ['admin.private'],
    );

    await app.inject({
      method: 'PATCH',
      url: `/api/admin/targets/${memberTargetId}`,
      headers,
      payload: { displayName: 'tampered' },
    });
    assert.equal((await db.targets.getTarget(memberTargetId, memberId))?.displayName, 'member target');
    await app.inject({ method: 'DELETE', url: `/api/admin/rules/${memberRuleId}`, headers });
    assert.ok((await db.rules.listRules({ ownerUserId: memberId })).some((rule) => rule.id === memberRuleId));

    const invalidSource = await app.inject({
      method: 'POST',
      url: '/api/admin/rules',
      headers,
      payload: {
        platform: adminTarget.platform,
        channelConfigId: adminTarget.channelConfigId,
        targetId: adminTarget.id,
        keywords: ['private'],
        sourceAccounts: ['member-account'],
      },
    });
    assert.equal(invalidSource.statusCode, 400);
    assert.equal(invalidSource.json().error, '来源微博账户不属于当前用户');
  });

  test('notification rule REST configures destinations across multiple bots', async () => {
    const firstTarget = (await db.targets.listTargets({ ownerUserId: adminId, platform: 'telegram' }))[0]!;
    const secondBot = await db.telegram.upsertTelegramBot({
      ownerUserId: adminId,
      label: 'admin backup bot',
      botToken: 'admin-backup-bot-token',
      enabled: true,
    });
    const secondTarget = await db.targets.upsertTarget({
      ownerUserId: adminId,
      platform: 'telegram',
      channelConfigId: secondBot.id,
      chatId: 'admin-backup-chat',
      displayName: 'admin backup target',
    });

    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/rules',
      headers: { cookie: adminCookie },
      payload: {
        platform: 'telegram',
        targetIds: [firstTarget.id, secondTarget.id],
        name: 'cross bot rule',
        keywords: ['cross-bot'],
      },
    });

    assert.equal(created.statusCode, 200);
    const listed = await app.inject({
      method: 'GET',
      url: '/api/admin/rules?platform=telegram',
      headers: { cookie: adminCookie },
    });
    const rule = listed.json().rules.find((entry: { name: string }) => entry.name === 'cross bot rule');
    assert.deepEqual(
      rule.destinations
        .map((destination: { targetId: number }) => destination.targetId)
        .sort((a: number, b: number) => a - b),
      [firstTarget.id, secondTarget.id].sort((a, b) => a - b),
    );
  });

  test('matcher does not apply an all-accounts rule to another user account', async () => {
    const adminTarget = (await db.targets.listTargets({ ownerUserId: adminId }))[0]!;
    await db.rules.createRule({
      ownerUserId: adminId,
      platform: adminTarget.platform,
      channelConfigId: adminTarget.channelConfigId,
      targetId: adminTarget.id,
      name: 'must stay in admin tenant',
      keywords: ['member'],
      sourceAccounts: [],
    });
    const memberEvent = (await db.alerts.listRecentAlertEvents(20)).find(
      (row) => row.accountId === memberAccountId,
    )!;
    const result = await processAlertEvent(db, await db.rules.listEnabledRulesForMatcher(), memberEvent);
    assert.equal(result.outcome, 'processed');
    const adminJobs = await db.rules.listRecentPushJobs({ ownerUserId: adminId, limit: 100 });
    assert.equal(
      adminJobs.some((job) => job.alertEventId === memberEvent.id),
      false,
    );
  });

  test('the second user receives the same management surface for only their own data', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/accounts',
      headers: { cookie: memberCookie },
    });
    assert.deepEqual(
      response.json().accounts.map((row: { accountId: string }) => row.accountId),
      ['member-account'],
    );
  });

  test('realtime events are delivered only to sessions that own the event account', async () => {
    class FakeSocket {
      readyState: number = 1;
      closed = false;
      messages: unknown[] = [];
      handlers = new Map<string, (...args: unknown[]) => void>();
      send(raw: string): void {
        this.messages.push(JSON.parse(raw));
      }
      on(name: string, handler: (...args: unknown[]) => void): void {
        this.handlers.set(name, handler);
      }
      close(): void {
        this.readyState = 3;
        this.closed = true;
        this.handlers.get('close')?.();
      }
    }
    const adminSocket = new FakeSocket();
    const memberSocket = new FakeSocket();
    const realtime = createRealtimeBroadcaster(context);
    const sessionHash = (cookie: string) => hashSessionToken(cookie.slice(cookie.indexOf('=') + 1));
    const adminSessionHash = sessionHash(adminCookie);
    realtime.registerConnection(adminSocket as unknown as WebSocket, {
      ownerUserId: adminId,
      sessionTokenHash: adminSessionHash,
    });
    realtime.registerConnection(memberSocket as unknown as WebSocket, {
      ownerUserId: memberId,
      sessionTokenHash: sessionHash(memberCookie),
    });
    adminSocket.messages = [];
    memberSocket.messages = [];

    realtime.broadcast({ type: 'account-status', accountId: 'admin-account', online: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(adminSocket.messages.length, 1);
    assert.equal(memberSocket.messages.length, 0);

    await db.auth.revokeSession(adminSessionHash);
    realtime.broadcast({ type: 'account-status', accountId: 'admin-account', online: false });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(adminSocket.messages.length, 1);
    assert.equal(adminSocket.closed, true);
  });

  test('chat sockets use a read token, isolate group hints and resume through the REST window', async (t) => {
    const endpoint = address.replace('http:', 'ws:') + '/api/v1/chat/ws';
    const newToken = async (scope: 'api:read' | 'api:write') => {
      const key = generateApiToken();
      const token = await db.apiTokens.create({
        ownerUserId: memberId,
        name: 'chat client',
        tokenHash: hashApiToken(key),
        prefix: apiTokenPrefix(key),
        scopes: [scope],
      });
      return { headers: { authorization: `Bearer ${key}` }, id: token.id };
    };
    const writeOnly = await newToken('api:write');
    const member = await newToken('api:read');
    const open = async (headers: Record<string, string>) => {
      const socket = new WebSocket(endpoint, { headers, handshakeTimeout: 3000 });
      const frames: unknown[] = [];
      socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
      await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
      t.after(() => socket.terminate());
      assert.deepEqual(frames, [{ type: 'ready' }]);
      return { socket, frames };
    };
    await assert.rejects(open({ cookie: memberCookie }), /401/);
    await assert.rejects(open(writeOnly.headers), /403/);
    const first = await open(member.headers);
    const event = { type: 'group-updated', accountId: memberAccountId, groupId: 'member-group' } as const;
    const received = once(first.socket, 'message', { signal: AbortSignal.timeout(5000) });
    await realtime.broadcast({ ...event, accountId: 'admin-account', groupId: 'admin-group' });
    await realtime.broadcast({ type: 'account-status', accountId: memberAccountId, online: true });
    await realtime.broadcast(event);
    await received;
    assert.deepEqual(first.frames, [{ type: 'ready' }, event]);
    const disconnected = once(first.socket, 'close');
    first.socket.close();
    await disconnected;

    await db.messages.upsertMessage({
      accountId: memberAccountId,
      groupId: 'member-group',
      messageId: '101',
      messageTime: 2_000_000_000,
      content: 'while offline',
      rawJson: {},
    });
    const second = await open(member.headers);
    const query = new URLSearchParams({
      accountId: memberAccountId,
      groupId: 'member-group',
      afterMessageId: 'member-message',
    });
    const window = await app.inject({ url: `/api/v1/messages/window?${query}`, headers: member.headers });
    assert.equal(window.statusCode, 200);
    assert.deepEqual(
      window.json().messages.map((m: { messageId: string }) => m.messageId),
      ['101'],
    );

    await db.apiTokens.revoke(memberId, member.id);
    const closed = once(second.socket, 'close', { signal: AbortSignal.timeout(5000) });
    await realtime.broadcast(event);
    assert.equal((await closed)[0], 1008);
    assert.deepEqual(second.frames, [{ type: 'ready' }]);
    await assert.rejects(open(member.headers), /401/);
    const audit = await db.apiTokens.listAuditLogs(memberId, member.id);
    assert.equal(
      audit.logs.filter((row) => row.route === '/api/v1/chat/ws' && row.statusCode === 101).length,
      2,
    );
  });
});
