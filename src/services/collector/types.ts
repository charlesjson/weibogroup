import type { TargetGroupConfig } from '../../config.js';

export interface RuntimeAccount {
  id: string;
  configId: string;
  label: string;
  profileDir: string;
  enabled: boolean;
  configuredGroups: TargetGroupConfig[];
}

export interface ResolvedGroup {
  accountId: string;
  name: string;
  id: string;
}
