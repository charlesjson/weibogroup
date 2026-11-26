// Shared wire-format types come from the backend. Viewer-only types live here.

import type { ApiMessage, ApiSearchHighlight, ApiSearchMatch, ApiSearchMode } from '@backend/types';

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
  ViewerEvent,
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
