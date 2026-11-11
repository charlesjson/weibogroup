import type { RuleInput } from '../../../db/repo/rules.js';

export interface MonitorIdParams {
  id: string;
}

export interface MonitorListQuery extends MonitorPageQuery {
  platform?: 'telegram' | 'discord';
  q?: string;
  enabled?: '0' | '1';
}

export interface MonitorPageQuery {
  limit?: number;
  offset?: number;
}

export type MonitorCreateBody = Omit<
  RuleInput,
  | 'ownerUserId'
  | 'createdBy'
  | 'channelConfigId'
  | 'targetId'
  | 'targetIds'
  | 'template'
  | 'pushStrategy'
  | 'sourceSenderNames'
> & { destinations: NonNullable<RuleInput['destinations']> };

export type MonitorPatchBody = Partial<Omit<MonitorCreateBody, 'platform'>>;
