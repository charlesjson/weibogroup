import { existsSync, readFileSync } from 'node:fs';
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
  databaseUrl: string;
  databasePath: string;
  sqliteImportPath?: string;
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

function resolveConfigPath(envPath?: string): string {
  if (envPath && existsSync(envPath)) return envPath;

  // Search in order: config/config.yaml (Docker), config.yaml (local), then fail.
  const candidates = ['config/config.yaml', 'config.yaml'];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(
    `No config file found. Searched: ${candidates.join(', ')}.\n` +
      'Set WEIBO_CHAT_CONFIG=/path/to/config.yaml or copy config.example.yaml to config.yaml.',
  );
}

export function loadConfig(path?: string): AppConfig {
  const resolved = resolveConfigPath(path ?? process.env.WEIBO_CHAT_CONFIG);
  const text = readFileSync(resolved, 'utf8');
  const raw = (resolved.endsWith('.json') ? JSON.parse(text) : loadYaml(text)) as Partial<AppConfig>;

  const accounts = raw.accounts?.length
    ? raw.accounts
    : raw.targetGroups?.length
      ? [
          {
            id: 'default',
            label: '默认账号',
            profileDir: raw.profileDir || '.weibo-profile',
            enabled: true,
            targetGroups: raw.targetGroups,
          },
        ]
      : undefined;

  if (!accounts || !accounts.length) {
    const pathHint = resolved ? ` (loaded from ${resolved})` : '';
    throw new Error(
      `No accounts configured${pathHint}. ` +
        'Define at least one account with targetGroups in your config file.',
    );
  }

  return {
    chatUrl: raw.chatUrl || 'https://api.weibo.com/chat#/chat',
    profileDir: raw.profileDir || '.weibo-profile',
    accounts,
    databaseUrl: raw.databaseUrl || process.env.WEIBO_CHAT_DB_URL || 'postgres://postgres:postgres@localhost:5432/weibogroup',
    databasePath: raw.databasePath || raw.sqliteImportPath || 'data/weibo-chat.sqlite',
    sqliteImportPath: raw.sqliteImportPath || raw.databasePath,
    captureDir: raw.captureDir || 'captures',
    targetGroups: raw.targetGroups || [],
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
