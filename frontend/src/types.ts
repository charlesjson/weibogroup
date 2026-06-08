// Re-export shared wire-format types from the backend so there's a single source
// of truth.  Frontend-only types (ScrollSnapshot, SearchResult) stay here.

import type { ApiMessage } from '../../src/types';

export type {
  GroupUpdateEvent,
  HistoryJobUpdateEvent,
  AccountStatusEvent,
  RealtimeEvent,
  ApiAsset as Asset,
  ApiAccount as Account,
  ApiGroup as Group,
  ApiHistoryJob as HistoryJob,
  ApiUserProfile as UserProfile,
  ApiAdminStats as AdminStats,
} from '../../src/types';

export type Message = ApiMessage;

export interface SearchResult extends Message {
  // same shape, aliased for clarity in search contexts
}

export interface ScrollSnapshot {
  previousHeight: number;
  previousTop: number;
}
