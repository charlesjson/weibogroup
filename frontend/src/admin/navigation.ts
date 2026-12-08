import type { AuthUser } from '../api/auth';

export type AdminIconName =
  | 'account'
  | 'job'
  | 'trash'
  | 'filter'
  | 'star'
  | 'people'
  | 'chart'
  | 'export'
  | 'ai'
  | 'notify'
  | 'shield'
  | 'key'
  | 'model';

export type TabId =
  | 'accounts'
  | 'applicationUsers'
  | 'security'
  | 'users'
  | 'stats'
  | 'export'
  | 'jobs'
  | 'aiSchedules'
  | 'aiJobs'
  | 'trash'
  | 'messageFilters'
  | 'specialFollows'
  | 'telegram'
  | 'apiTokens'
  | 'llmSettings';

export interface AdminNavigationItem {
  id: TabId;
  labelKey: string;
  icon: AdminIconName;
  adminOnly?: boolean;
  lazy?: boolean;
}

export interface AdminNavigationGroup {
  id: 'collection' | 'data' | 'automation' | 'system';
  labelKey: string;
  items: AdminNavigationItem[];
}

export const DEFAULT_TAB: TabId = 'accounts';
export const TAB_PATHS: Record<TabId, string> = {
  accounts: '/admin/accounts',
  applicationUsers: '/admin/application-users',
  security: '/admin/security',
  users: '/admin/users',
  stats: '/admin/stats',
  export: '/admin/export',
  jobs: '/admin/jobs',
  aiSchedules: '/admin/ai-schedules',
  aiJobs: '/admin/ai-jobs',
  trash: '/admin/trash',
  messageFilters: '/admin/message-filters',
  specialFollows: '/admin/special-follows',
  telegram: '/admin/telegram',
  apiTokens: '/admin/api-tokens',
  llmSettings: '/admin/llm-settings',
};

const GROUPS: AdminNavigationGroup[] = [
  {
    id: 'collection',
    labelKey: 'admin.navGroups.collection',
    items: [
      { id: 'accounts', labelKey: 'admin.tabs.accounts', icon: 'account' },
      { id: 'jobs', labelKey: 'admin.tabs.jobs', icon: 'job' },
      { id: 'trash', labelKey: 'admin.tabs.trash', icon: 'trash' },
      { id: 'messageFilters', labelKey: 'admin.tabs.messageFilters', icon: 'filter', lazy: true },
      { id: 'specialFollows', labelKey: 'admin.tabs.specialFollows', icon: 'star', lazy: true },
    ],
  },
  {
    id: 'data',
    labelKey: 'admin.navGroups.data',
    items: [
      { id: 'users', labelKey: 'admin.tabs.users', icon: 'people' },
      { id: 'stats', labelKey: 'admin.tabs.stats', icon: 'chart' },
      { id: 'export', labelKey: 'admin.tabs.export', icon: 'export' },
    ],
  },
  {
    id: 'automation',
    labelKey: 'admin.navGroups.automation',
    items: [
      { id: 'aiSchedules', labelKey: 'admin.tabs.aiSchedules', icon: 'ai' },
      { id: 'aiJobs', labelKey: 'admin.tabs.aiJobs', icon: 'ai', lazy: true },
      { id: 'telegram', labelKey: 'admin.tabs.telegram', icon: 'notify' },
    ],
  },
  {
    id: 'system',
    labelKey: 'admin.navGroups.system',
    items: [
      {
        id: 'applicationUsers',
        labelKey: 'admin.tabs.applicationUsers',
        icon: 'people',
        adminOnly: true,
        lazy: true,
      },
      { id: 'security', labelKey: 'admin.tabs.security', icon: 'shield', lazy: true },
      { id: 'apiTokens', labelKey: 'admin.tabs.apiTokens', icon: 'key', lazy: true },
      { id: 'llmSettings', labelKey: 'admin.tabs.llmSettings', icon: 'model', adminOnly: true, lazy: true },
    ],
  },
];

export type StatisticsSection = 'messages' | 'users' | 'keywords';

export function statisticsSection(pathname: string, search: string): StatisticsSection {
  const path: string = pathname.replace(/\/+$/, '');
  if (path === '/admin/userstats') return 'users';
  if (path === '/admin/keywords') return 'keywords';
  const section: string | null = new URLSearchParams(search).get('view');
  return section === 'users' || section === 'keywords' ? section : 'messages';
}

export function statisticsPath(section: StatisticsSection): string {
  return TAB_PATHS.stats + (section === 'messages' ? '' : `?view=${section}`);
}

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
