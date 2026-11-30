import type { EventPublisher } from '../event-bus.js';
import type { Logger } from '../logger.js';
import type { QueryMessagesResult, WeiboMessage } from '../weibo/api.js';
import type { WeiboGateway } from '../weibo/gateway.js';

export const weiboFailureFixtures = {
  authExpired: {
    error: 'login required',
    error_code: 100002,
    msg: '请先登录',
  },
  rateLimited: {
    error: 'rate limit exceeded',
    error_code: 10023,
    msg: '操作太频繁，请稍后再试',
  },
  riskControl: {
    ok: 0,
    msg: '系统检测到您的帐号存在异常，请完成安全验证',
    redirect: 'https://passport.weibo.com/visitor/visitor',
  },
  malformedUnknown: {
    ok: 1,
    data: { unexpected: true },
  },
  genuineEmptyPage: {
    result: true,
    messages: [],
  } satisfies QueryMessagesResult,
} as const;

export interface GatewayRequest {
  groupId: string;
  maxMid: string;
  count: number;
}

type GatewayStep =
  | QueryMessagesResult
  | Error
  | ((request: GatewayRequest) => QueryMessagesResult | Promise<QueryMessagesResult>);

export class ScriptedWeiboGateway implements WeiboGateway {
  readonly requests: GatewayRequest[] = [];

  constructor(private readonly steps: GatewayStep[] = []) {}

  async queryMessages(groupId: string, maxMid: string, count: number): Promise<QueryMessagesResult> {
    const request: { groupId: string; maxMid: string; count: number } = { groupId, maxMid, count };
    this.requests.push(request);
    const step: GatewayStep | undefined = this.steps.shift();
    if (!step) return { messages: [] };
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return await step(request);
    return step;
  }
}

export function rawWeiboMessage(
  id: string,
  time: number,
  overrides: Partial<WeiboMessage> = {},
): WeiboMessage {
  return {
    id,
    mid: id,
    time,
    from_uid: overrides.from_uid ?? 'sender-1',
    from_user: overrides.from_user ?? { id: overrides.from_uid ?? 'sender-1', screen_name: 'Sender 1' },
    content: overrides.content ?? `message-${id}`,
    sub_type: overrides.sub_type ?? 0,
    ...overrides,
  };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej: (reason?: unknown) => void) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function createPublisherStub(): EventPublisher & {
  groupUpdates: Array<Record<string, unknown>>;
  historyUpdates: Array<Record<string, unknown>>;
  accountStatuses: Array<Record<string, unknown>>;
} {
  const groupUpdates: Array<Record<string, unknown>> = [];
  const historyUpdates: Array<Record<string, unknown>> = [];
  const accountStatuses: Array<Record<string, unknown>> = [];
  return {
    groupUpdates,
    historyUpdates,
    accountStatuses,
    async publishGroupUpdated(event) {
      groupUpdates.push(event as unknown as Record<string, unknown>);
    },
    async publishHistoryJobUpdated(event) {
      historyUpdates.push(event as unknown as Record<string, unknown>);
    },
    async publishAccountStatus(event) {
      accountStatuses.push(event as unknown as Record<string, unknown>);
    },
    async close() {},
  };
}

export function createSilentLogger(parent: Logger): Logger {
  return parent.child({ test: true });
}
