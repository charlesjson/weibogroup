// Add local presentation state to the HTTP and WebSocket DTOs.

import type {
  ApiAsset,
  ApiMessage,
  ApiSearchHighlight,
  ApiSearchMatch,
  ApiSearchMode,
  ApiSnippetHighlight,
} from './api/wire';

export { MAX_MESSAGE_CONTENT_LENGTH } from './api/wire';
export {
  WEIBO_MEDIA_TYPES,
  WEIBO_MEDIA_CATEGORIES,
  WEIBO_AUDIO_FID_MARKER,
  type WeiboMessageCategory,
} from './api/wire';

export type {
  HistoryJobStatus,
  HistoryJobRuntimeStatus,
  HistoryJobUpdateEvent,
  AccountStatusEvent,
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
  ExportJob,
  ExportJobStatus,
  ExportJobProgress,
  ExportProgressStage,
  ExportJobParams,
  ExportEstimateResponse,
} from './api/wire';

export type Message = ApiMessage & {
  delivery?: import('./composables/useOutbox').Delivery;
  confirmedMessageId?: string;
  localPreview?: { url: string; kind: 'image' | 'video' | 'file'; name: string; sizeBytes?: number };
};

export type SearchMode = ApiSearchMode;

export type SearchHighlight = ApiSearchHighlight;

export type SnippetHighlight = ApiSnippetHighlight;

export type SearchMatch = ApiSearchMatch;

export type SearchSortOrder = 'newest' | 'relevance';

export type SearchScopeMode = 'group' | 'account';

export interface SearchFilterOptions {
  mode: SearchMode;
  sort: SearchSortOrder;
  scope: SearchScopeMode;
  from: string;
  to: string;
  mediaType: string;
  sender: string;
}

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
  pinned?: boolean;
  blocked?: boolean;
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
  isRecalled?: boolean;
}

export interface WeiboUserCandidate {
  uid: string;
  screenName: string;
  avatarUrl: string;
  verified?: boolean;
  description?: string;
}

export type ConversationPinTargetType = 'dm' | 'group';

export interface ConversationPinResult {
  ok: boolean;
  targetType: ConversationPinTargetType;
  targetId: string;
  pinned: boolean;
}

export interface GroupNotificationSettingResult {
  ok: boolean;
  groupId: string;
  muted: boolean;
}

export interface DirectMessageUserBlockStatus {
  blocked: boolean;
  blockedInteractive: boolean;
}

export interface DirectMessageBlockStatusResult {
  users: Record<string, DirectMessageUserBlockStatus>;
  publicBlocked: boolean | null;
}

export interface DirectMessageBlockResult {
  ok: boolean;
  blocked: boolean;
  uids: string[];
}

export interface PublicDirectMessageBlockResult {
  ok: boolean;
  blocked: boolean;
}

export interface DirectMessageActionReceipt {
  ok: boolean;
  mid: string;
}

export interface LiveGroupMessage {
  messageId: string;
  senderUid: string;
  senderName: string;
  content: string;
  messageTime: number;
  mediaType?: number;
  raw?: Record<string, unknown>;
}

export interface ShortUrlInfo {
  urlShort: string;
  urlLong: string;
  title: string;
  description: string;
  type: number;
  result: boolean;
}

export interface WeiboEmojiManifest {
  emojis: Record<string, string>;
  updatedAt: number | null;
  count: number;
}

export interface SyncWeiboEmojisResult {
  ok: boolean;
  total: number;
  added: number;
  updatedAt: number | null;
  emojis: Record<string, string>;
}
