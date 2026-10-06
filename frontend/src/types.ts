// Boundary module: re-exports shared wire-format types from the backend so
// there's a single source of truth. Together with utils/telegram.ts these are
// the ONLY files allowed to use the @backend alias — everything else imports
// backend shapes through here. Frontend-only types (ScrollSnapshot,
// SearchResult) stay in this file.

import type {
  ApiMessage,
  ApiSearchHighlight,
  ApiSearchMatch,
  ApiSearchMode,
} from '@backend/types';

export { MAX_MESSAGE_CONTENT_LENGTH } from '@backend/types';
export {
  WEIBO_MEDIA_TYPES,
  WEIBO_MEDIA_CATEGORIES,
  WEIBO_MESSAGE_TYPES,
  WEIBO_SUB_TYPES,
  WEIBO_AUDIO_FID_MARKER,
  type WeiboMessageCategory,
  type WeiboMediaTypeCode,
  type WeiboMessageTypeCode,
  type WeiboSubTypeCode,
} from '@backend/types';

export type {
  GroupUpdateEvent,
  HistoryJobStatus,
  HistoryJobRuntimeStatus,
  HistoryJobUpdateEvent,
  AccountStatusEvent,
  RealtimeEvent,
  ApiQuote as Quote,
  ApiAsset as Asset,
  ApiAssetMetadata as AssetMetadata,
  ApiWeiboPost as WeiboPost,
  ApiWeiboAuthor as WeiboAuthor,
  ApiAccount as Account,
  ManagedApiAccount as ManagedAccount,
  ApiGroup as Group,
  ApiHistoryJob as HistoryJob,
  ApiUserProfile as UserProfile,
  ApiAdminStats as AdminStats,
} from '@backend/types';

export type Message = ApiMessage & {
  delivery?: import('./composables/useOutbox').Delivery;
  confirmedMessageId?: string;
  localPreview?: { url: string; kind: 'image' | 'video'; name: string };
};

export type SearchMode = ApiSearchMode;

export type SearchHighlight = ApiSearchHighlight;

export type SearchMatch = ApiSearchMatch;

export interface SearchResult extends Message {
  search?: SearchMatch;
}

export interface ScrollSnapshot {
  previousHeight: number;
  previousTop: number;
}
