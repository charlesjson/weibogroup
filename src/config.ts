import { existsSync, readFileSync } from 'node:fs';
import { load as loadYaml } from 'js-yaml';

export interface AppConfig {
  chatUrl: string;
  profileDir: string;
  /** Root containing per-account browser profile directories created by onboarding. */
  profilesRootDir: string;
  databaseUrl: string;
  captureDir: string;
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
  /** Require a valid API token on /api/v1 routes. Defaults to false during development. */
  apiTokenRequired: boolean;
  governorMode: 'observe' | 'enforce';
  weiboRateLimit: {
    burst: number;
    intervalMs: number;
  };
  catchupIntervalMsRange: [number, number];
  /** IANA timezone used to resolve `YYYY-MM-DD` query filters to day boundaries. */
  timezone: string;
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

function parseBooleanSetting(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === true || value === 1 || value === 'true' || value === '1') return true;
  if (value === false || value === 0 || value === 'false' || value === '0') return false;
  throw new Error(`${name} must be one of true, false, 1, or 0`);
}

export function loadConfig(path?: string): AppConfig {
  const resolved = resolveConfigPath(path ?? process.env.WEIBO_CHAT_CONFIG);
  const text = readFileSync(resolved, 'utf8');
  const raw = (resolved.endsWith('.json') ? JSON.parse(text) : loadYaml(text)) as Partial<AppConfig> & {
    accounts?: unknown;
    targetGroups?: unknown;
  };

  if (raw.accounts != null || raw.targetGroups != null) {
    throw new Error(
      'Static accounts/targetGroups config is no longer supported. ' +
        'Remove those keys and configure accounts/groups from the admin UI backed by the database.',
    );
  }

  const rawCatchupRange = raw.catchupIntervalMsRange;
  const catchupIntervalMsRange: [number, number] = Array.isArray(rawCatchupRange) && rawCatchupRange.length >= 2
    ? [Number(rawCatchupRange[0]), Number(rawCatchupRange[1])]
    : [3000, 8000];
  const apiTokenRequired = parseBooleanSetting(
    process.env.API_TOKEN_REQUIRED !== undefined ? process.env.API_TOKEN_REQUIRED : raw.apiTokenRequired,
    'API_TOKEN_REQUIRED',
  ) ?? false;

  const result: AppConfig = {
    chatUrl: raw.chatUrl || 'https://api.weibo.com/chat#/chat',
    profileDir: raw.profileDir || '.weibo-profile',
    profilesRootDir: process.env.WEIBO_PROFILES_DIR
      || (typeof raw.profilesRootDir === 'string' && raw.profilesRootDir.trim() ? raw.profilesRootDir.trim() : 'profiles'),
    databaseUrl: raw.databaseUrl || process.env.WEIBO_CHAT_DB_URL || 'postgres://postgres:postgres@localhost:5432/weibogroup',
    captureDir: raw.captureDir || 'captures',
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
    adminToken: (process.env.ADMIN_TOKEN || process.env.WEIBO_ADMIN_TOKEN || undefined)
      ?? (typeof raw.adminToken === 'string' && raw.adminToken.trim() ? raw.adminToken : undefined),
    apiTokenRequired,
    governorMode: raw.governorMode === 'observe' ? 'observe' : 'enforce',
    weiboRateLimit: {
      burst: Number((raw.weiboRateLimit as { burst?: unknown } | undefined)?.burst ?? 3),
      intervalMs: Number((raw.weiboRateLimit as { intervalMs?: unknown } | undefined)?.intervalMs ?? 2000),
    },
    catchupIntervalMsRange,
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : 'Asia/Shanghai',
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
  if (!Number.isFinite(result.weiboRateLimit.burst) || result.weiboRateLimit.burst < 1) {
    throw new Error(`weiboRateLimit.burst must be >= 1, got ${result.weiboRateLimit.burst}`);
  }
  if (!Number.isFinite(result.weiboRateLimit.intervalMs) || result.weiboRateLimit.intervalMs < 100) {
    throw new Error(`weiboRateLimit.intervalMs must be >= 100, got ${result.weiboRateLimit.intervalMs}`);
  }
  if (
    !Number.isFinite(result.catchupIntervalMsRange[0])
    || !Number.isFinite(result.catchupIntervalMsRange[1])
    || result.catchupIntervalMsRange[0] < 0
    || result.catchupIntervalMsRange[1] < result.catchupIntervalMsRange[0]
  ) {
    throw new Error(`catchupIntervalMsRange must be [min,max] with 0 <= min <= max, got ${result.catchupIntervalMsRange.join(',')}`);
  }

  // chatUrl must be a valid URL
  try {
    new URL(result.chatUrl);
  } catch {
    throw new Error(`Invalid chatUrl: "${result.chatUrl}". Must be a valid URL.`);
  }

  // timezone must be a valid IANA zone (Intl throws RangeError otherwise)
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: result.timezone });
  } catch {
    throw new Error(`Invalid timezone: "${result.timezone}". Must be an IANA zone like "Asia/Shanghai".`);
  }

  return result;
}
