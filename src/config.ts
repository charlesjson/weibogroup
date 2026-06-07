import { readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';

export interface TargetGroupConfig {
  name: string;
  id?: string;
  tracked?: boolean;
}

export interface AccountConfig {
  id: string;
  label?: string;
  profileDir: string;
  enabled?: boolean;
  targetGroups: TargetGroupConfig[];
}

export interface AppConfig {
  chatUrl: string;
  profileDir: string;
  accounts: AccountConfig[];
  databasePath: string;
  captureDir: string;
  targetGroups: TargetGroupConfig[];
  pollIntervalMs: number;
  realtimeEnabled: boolean;
  realtimeConnectTimeoutMs: number;
  historyScrollPages: number;
  queryCount: number;
  webPort: number;
  headless: boolean;
  executablePath?: string;
  chromiumArgs: string[];
  redisUrl?: string;
  redisChannel: string;
}

export function loadConfig(path = process.env.WEIBO_CHAT_CONFIG || 'config.example.yaml'): AppConfig {
  const text = readFileSync(path, 'utf8');
  const raw = (path.endsWith('.json') ? JSON.parse(text) : loadYaml(text)) as Partial<AppConfig>;
  const legacyGroups = raw.targetGroups?.length ? raw.targetGroups : [{ name: '茧房建筑师协会', id: '4761715839862414' }];
  const accounts = raw.accounts?.length
    ? raw.accounts
    : [
        {
          id: 'default',
          label: '默认账号',
          profileDir: raw.profileDir || '.weibo-profile',
          enabled: true,
          targetGroups: legacyGroups,
        },
      ];

  return {
    chatUrl: raw.chatUrl || 'https://api.weibo.com/chat#/chat',
    profileDir: raw.profileDir || '.weibo-profile',
    accounts,
    databasePath: raw.databasePath || 'data/weibo-chat.sqlite',
    captureDir: raw.captureDir || 'captures',
    targetGroups: raw.targetGroups?.length ? raw.targetGroups : [{ name: '茧房建筑师协会' }],
    pollIntervalMs: raw.pollIntervalMs ?? 15_000,
    realtimeEnabled: raw.realtimeEnabled ?? true,
    realtimeConnectTimeoutMs: raw.realtimeConnectTimeoutMs ?? 30_000,
    historyScrollPages: raw.historyScrollPages ?? 30,
    queryCount: raw.queryCount ?? 20,
    webPort: raw.webPort ?? 8787,
    headless: raw.headless ?? true,
    executablePath: raw.executablePath,
    chromiumArgs: Array.isArray(raw.chromiumArgs) ? raw.chromiumArgs.map((value) => String(value)) : [],
    redisUrl: typeof raw.redisUrl === 'string' && raw.redisUrl.trim() ? raw.redisUrl : undefined,
    redisChannel: typeof raw.redisChannel === 'string' && raw.redisChannel.trim() ? raw.redisChannel : 'weibogroup:group-updates',
  };
}
