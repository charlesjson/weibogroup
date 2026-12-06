// Add local presentation state to the HTTP and WebSocket DTOs.

import type { ApiAsset, ApiMessage, ApiSearchHighlight, ApiSearchMatch, ApiSearchMode } from './api/wire';

export { MAX_MESSAGE_CONTENT_LENGTH } from './api/wire';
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
} from './api/wire';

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
} from './api/wire';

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

export type ConversationTab = 'all' | 'groups' | 'dms' | 'unread';

export interface DirectMessageContact {
  uid: string;
  screenName: string;
  avatarUrl: string;
  verified?: boolean;
  description?: string;
  lastMessage: string;
  lastMessageTime: number;
  unreadCount: number;
  isUnfollowed?: boolean;
  messageCount?: number;
  syncedAt?: number;
}

export interface DirectMessageItem {
  messageId: string;
  senderUid: string;
  senderName: string;
  senderAvatarUrl?: string;
  recipientUid: string;
  content: string;
  messageTime: number;
  mediaType?: number;
  assets?: ApiAsset[];
}
