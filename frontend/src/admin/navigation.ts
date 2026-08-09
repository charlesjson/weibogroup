import type { AuthUser } from '../api/auth';

export type AdminIconName = 'account' | 'job' | 'trash' | 'people' | 'chart' | 'keyword'
  | 'cloud' | 'export' | 'ai' | 'notify' | 'shield' | 'key' | 'model' | 'market';

export type TabId = 'accounts' | 'applicationUsers' | 'security' | 'users' | 'stats' | 'userstats'
  | 'keywords' | 'wordcloud' | 'export' | 'jobs' | 'aiSchedules' | 'aiJobs' | 'trash' | 'telegram'
  | 'apiTokens' | 'llmSettings' | 'marketData';

export interface AdminNavigationItem {
  id: TabId;
  labelKey: string;
  icon: AdminIconName;
  adminOnly?: boolean;
  lazy?: boolean;
  needsGroups?: boolean;
}

export interface AdminNavigationGroup {
  id: 'collection' | 'data' | 'automation' | 'system';
  labelKey: string;
  items: AdminNavigationItem[];
}

export const DEFAULT_TAB: TabId = 'accounts';
export const TAB_PATHS: Record<TabId, string> = {
  accounts: '/admin/accounts', applicationUsers: '/admin/application-users', security: '/admin/security',
  users: '/admin/users', stats: '/admin/stats', userstats: '/admin/userstats', keywords: '/admin/keywords',
  wordcloud: '/admin/wordcloud', export: '/admin/export', jobs: '/admin/jobs',
  aiSchedules: '/admin/ai-schedules', aiJobs: '/admin/ai-jobs',
  trash: '/admin/trash', telegram: '/admin/telegram', apiTokens: '/admin/api-tokens',
  llmSettings: '/admin/llm-settings', marketData: '/admin/market-data',
};

const GROUPS: AdminNavigationGroup[] = [
  {
    id: 'collection', labelKey: 'admin.navGroups.collection', items: [
      { id: 'accounts', labelKey: 'admin.tabs.accounts', icon: 'account', needsGroups: true },
      { id: 'jobs', labelKey: 'admin.tabs.jobs', icon: 'job' },
      { id: 'trash', labelKey: 'admin.tabs.trash', icon: 'trash', needsGroups: true },
    ],
  },
  {
    id: 'data', labelKey: 'admin.navGroups.data', items: [
      { id: 'users', labelKey: 'admin.tabs.users', icon: 'people' },
      { id: 'userstats', labelKey: 'admin.tabs.userstats', icon: 'chart', needsGroups: true },
      { id: 'stats', labelKey: 'admin.tabs.stats', icon: 'chart', needsGroups: true },
      { id: 'keywords', labelKey: 'admin.tabs.keywords', icon: 'keyword', needsGroups: true },
      { id: 'wordcloud', labelKey: 'admin.tabs.wordcloud', icon: 'cloud', needsGroups: true },
      { id: 'export', labelKey: 'admin.tabs.export', icon: 'export', needsGroups: true },
    ],
  },
  {
    id: 'automation', labelKey: 'admin.navGroups.automation', items: [
      { id: 'aiSchedules', labelKey: 'admin.tabs.aiSchedules', icon: 'ai', needsGroups: true },
      { id: 'aiJobs', labelKey: 'admin.tabs.aiJobs', icon: 'ai', lazy: true },
      { id: 'telegram', labelKey: 'admin.tabs.telegram', icon: 'notify' },
    ],
  },
  {
    id: 'system', labelKey: 'admin.navGroups.system', items: [
      { id: 'applicationUsers', labelKey: 'admin.tabs.applicationUsers', icon: 'people', adminOnly: true, lazy: true },
      { id: 'security', labelKey: 'admin.tabs.security', icon: 'shield', lazy: true },
      { id: 'apiTokens', labelKey: 'admin.tabs.apiTokens', icon: 'key', lazy: true },
      { id: 'llmSettings', labelKey: 'admin.tabs.llmSettings', icon: 'model', adminOnly: true, lazy: true },
      { id: 'marketData', labelKey: 'admin.tabs.marketData', icon: 'market', adminOnly: true, lazy: true },
    ],
  },
];

export function navigationFor(role: AuthUser['role']): AdminNavigationGroup[] {
  return GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => !item.adminOnly || role === 'admin'),
  })).filter((group) => group.items.length > 0);
}

export function navigationItem(tab: TabId): AdminNavigationItem {
  return GROUPS.flatMap((group) => group.items).find((item) => item.id === tab)!;
}

export function isAdminOnlyTab(tab: TabId): boolean {
  return Boolean(navigationItem(tab).adminOnly);
}
