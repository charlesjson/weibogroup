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
  redisConnectTimeoutMs: number;
  adminToken?: string;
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

  // Accounts are now sourced primarily from the database (created via browser
  // onboarding). A config-defined account is optional / legacy: it seeds the DB
  // on first run. An empty list is valid — the collector idles until an account
  // is onboarded through the admin UI.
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
      : [];

  const result: AppConfig = {
    chatUrl: raw.chatUrl || 'https://api.weibo.com/chat#/chat',
    profileDir: raw.profileDir || '.weibo-profile',
    accounts,
    databaseUrl: raw.databaseUrl || process.env.WEIBO_CHAT_DB_URL || 'postgres://postgres:postgres@localhost:5432/weibogroup',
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
    redisConnectTimeoutMs: raw.redisConnectTimeoutMs ?? 2000,
    adminToken: typeof raw.adminToken === 'string' && raw.adminToken.trim()
      ? raw.adminToken
      : (process.env.ADMIN_TOKEN || process.env.WEIBO_ADMIN_TOKEN || undefined),
  };

  // ── Validation ────────────────────────────────────────────────────────────

  // Port range
  if (result.webPort < 1 || result.webPort > 65535) {
    throw new Error(`Invalid webPort: ${result.webPort}. Must be 1–65535.`);
  }
  if (result.pollIntervalMs < 1000) {
    throw new Error(`pollIntervalMs must be >= 1000, got ${result.pollIntervalMs}`);
  }
  if (result.queryCount < 1 || result.queryCount > 200) {
    throw new Error(`queryCount must be 1–200, got ${result.queryCount}`);
  }
  if (result.realtimeConnectTimeoutMs < 1000) {
    throw new Error(`realtimeConnectTimeoutMs must be >= 1000, got ${result.realtimeConnectTimeoutMs}`);
  }

  // chatUrl must be a valid URL
  try {
    new URL(result.chatUrl);
  } catch {
    throw new Error(`Invalid chatUrl: "${result.chatUrl}". Must be a valid URL.`);
  }

  // Duplicate account IDs
  const ids = result.accounts.map((a) => a.id);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length > 0) {
    throw new Error(`Duplicate account IDs: ${[...new Set(dupes)].join(', ')}`);
  }

  return result;
}
