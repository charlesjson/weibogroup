// Boundary module: re-exports shared wire-format types from the backend so
// there's a single source of truth. Together with utils/telegram.ts these are
// the ONLY files allowed to use the @backend alias — everything else imports
// backend shapes through here. Frontend-only types (ScrollSnapshot,
// SearchResult) stay in this file.

import type { ApiMessage } from '@backend/types';

export { MAX_MESSAGE_CONTENT_LENGTH } from '@backend/types';

export type {
  GroupUpdateEvent,
  HistoryJobStatus,
  HistoryJobRuntimeStatus,
  HistoryJobUpdateEvent,
  AccountStatusEvent,
  RealtimeEvent,
  ApiAsset as Asset,
  ApiAccount as Account,
  ApiGroup as Group,
  ApiHistoryJob as HistoryJob,
  ApiUserProfile as UserProfile,
  ApiAdminStats as AdminStats,
} from '@backend/types';

export type Message = ApiMessage;

export interface SearchResult extends Message {
  // same shape, aliased for clarity in search contexts
}

export interface ScrollSnapshot {
  previousHeight: number;
  previousTop: number;
}
