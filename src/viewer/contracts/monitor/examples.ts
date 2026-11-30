import type { RuleWithDestinations } from '../../../db/repo/rules.js';
export const exampleRule = {
  id: 1,
  platform: 'telegram',
  name: 'Example watch',
  keywords: ['故障'],
  matchType: 'contains',
  sourceAccounts: ['account-id'],
  sourceGroups: ['group-id'],
  sourceSenderUids: [],
  sourceSenderNames: [],
  ingestSources: ['realtime', 'latest-poll'],
  enabled: 0,
  destinations: [
    {
      id: 1,
      targetId: 1,
      platform: 'telegram',
      channelConfigId: 1,
      targetChat: '-1000000000000',
      targetEnabled: 1,
      enabled: 1,
      template: '',
      pushStrategy: {},
    },
  ],
  createdAt: 1794355200,
  updatedAt: 1794355200,
  hitCount: 0,
} satisfies Partial<RuleWithDestinations> & Record<string, unknown>;

export const parameterExamples: {
  id: string;
  platform: string;
  q: string;
  enabled: string;
  limit: number;
  offset: number;
} = {
  id: '1',
  platform: 'telegram',
  q: 'Example',
  enabled: '1',
  limit: 20,
  offset: 0,
};

export const errorExamples: { 404: { description: string; example: { code: string; error: string } } } = {
  404: {
    description: 'Unknown rule or one belonging to another owner.',
    example: { code: 'RULE_NOT_FOUND', error: 'Monitor rule not found' },
  },
};
