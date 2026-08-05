import { accountContracts } from './accounts.js';
import { adminContracts } from './admin.js';
import { apiTokenContracts } from './api-tokens.js';
import { applicationUserContracts } from './application-users.js';
import { aiContracts } from './ai.js';
import { assetContracts } from './assets.js';
import { authContracts } from './auth.js';
import { crawlerStatusContracts } from './crawler-status.js';
import { historyContracts } from './history.js';
import { notifyContracts } from './notify.js';
import { onboardingContracts } from './onboarding.js';
import { semanticSearchContracts } from './semantic-search.js';
import { llmSettingsContracts } from './llm-settings.js';
import { marketDataContracts } from './market-data.js';
import {
  aiV1Contracts,
  resolveQueryRouteContract,
  sendGroupImageContract,
  sendGroupMessageContract,
} from './v1/routes.js';

export const absoluteViewerContracts = [
  ...authContracts,
  ...applicationUserContracts,
  ...aiContracts,
  ...apiTokenContracts,
  ...semanticSearchContracts,
  ...llmSettingsContracts,
  ...marketDataContracts,
  ...crawlerStatusContracts,
  ...accountContracts,
  ...onboardingContracts,
  ...historyContracts,
  ...assetContracts,
  ...adminContracts,
  ...notifyContracts,
] as const;

export const viewerRouteRegistrations = [
  ...absoluteViewerContracts,
  ...aiV1Contracts.map((contract) => ({
    ...resolveQueryRouteContract('external', contract),
    boundary: 'external' as const,
  })),
  ...aiV1Contracts.map((contract) => ({
    ...resolveQueryRouteContract('browser', contract),
    boundary: 'browser' as const,
  })),
  {
    ...resolveQueryRouteContract('browser', sendGroupMessageContract),
    boundary: 'browser' as const,
  },
  {
    ...resolveQueryRouteContract('browser', sendGroupImageContract),
    boundary: 'browser' as const,
  },
] as const;

export { aiV1Contracts } from './v1/routes.js';
