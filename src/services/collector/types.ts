export interface RuntimeAccount {
  sessionGeneration?: number;
  id: string;
  ownerUserId: string;
  configId: string;
  label: string;
  profileDir: string;
  enabled: boolean;
}

export interface ResolvedGroup {
  accountId: string;
  name: string;
  id: string;
}
