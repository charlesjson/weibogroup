// Browser DTOs for the Viewer HTTP and realtime protocols.

export type HistoryJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'canceling'
  | 'canceled';
export type HistoryJobRuntimeStatus = HistoryJobStatus;

export interface GroupUpdateEvent {
  type: 'group-updated';
  accountId: string;
  groupId: string;
  newestMessageId?: string;
  lastMessageTime?: number;
  source?: string;
}

export interface GroupReadState {
  readMessageId: string | null;
  readMessageTime: number | null;
  unreadCount: number;
  firstUnreadMessageId: string | null;
}
export interface GroupWindowEvent extends GroupUpdateEvent, Partial<GroupReadState> {
  messageCount?: number;
  window?: { previousMessageId: string | null; messages: ApiMessage[] };
}

export interface TaskUpdateEvent {
  type: 'task-updated';
  task: 'ai' | 'export';
  id: string;
  accountId: string;
  groupId: string;
  status: string;
  processedChunks?: number;
  totalChunks?: number;
}

export type ViewerEvent = GroupWindowEvent | HistoryJobUpdateEvent | AccountStatusEvent | TaskUpdateEvent;

export interface HistoryJobUpdateEvent {
  type: 'history-job-updated';
  id: number;
  accountId: string;
  groupId: string;
  status: HistoryJobStatus;
  fetchedCount?: number;
  savedCount?: number;
  exhausted?: boolean;
  cursorMid?: string;
  error?: string;
}

export interface AccountStatusEvent {
  type: 'account-status';
  accountId: string;
  online: boolean;
  sessionStatus?: 'unknown' | 'active' | 'degraded' | 'needs-login';
}

export type RealtimeEvent = GroupUpdateEvent | HistoryJobUpdateEvent | AccountStatusEvent;

// ── API response shapes (shared subset) ───────────────────────────────────────

export const MAX_MESSAGE_CONTENT_LENGTH = 5000 satisfies number;

/**
 * Numeric message codes emitted by the Weibo web-im group-chat API.
 *
 * These are deliberately kept as constants instead of being used as a
 * validation allow-list: Weibo occasionally adds client-specific codes and
 * unknown values must still be persisted and rendered through the fallback
 * path.
 */
export const WEIBO_MESSAGE_TYPES = {
  /** Legacy text envelope still present in older fixtures/clients. */
  LEGACY_CHAT: 1,
  /** Normal group-chat message envelope. */
  CHAT: 321,
  /** Group lifecycle/notice message (join, leave, role changes, etc.). */
  SYSTEM_NOTICE: 322,
  /** Placeholder emitted after a message is recalled. */
  RECALL: 344,
} as const;

/**
 * Sub-type codes observed in otherwise ordinary chat envelopes.
 *
 * `sub_type=101` is the platform-generated safety/fraud reminder for a normal
 * chat envelope. The same wire value is also attached to recall placeholders,
 * so both contextual names are kept as aliases instead of scattering `101`.
 */
export const WEIBO_SUB_TYPES = {
  SAFETY_NOTICE: 101,
  RECALL_PLACEHOLDER: 101,
} as const;

/** Internal title marker used until the fid metadata queue returns a filename. */
export const WEIBO_AUDIO_FID_MARKER = '__weibo_audio__' satisfies string;

export type WeiboMessageTypeCode = (typeof WEIBO_MESSAGE_TYPES)[keyof typeof WEIBO_MESSAGE_TYPES];
export type WeiboSubTypeCode = (typeof WEIBO_SUB_TYPES)[keyof typeof WEIBO_SUB_TYPES];

/**
 * Media codes currently observed in web-im history responses. A media code is
 * a hint, not a guarantee: some older records only carry a fid or a nested
 * URL, so the renderer also inspects attachment metadata and file extensions.
 */
export const WEIBO_MEDIA_TYPES = {
  TEXT: 0,
  IMAGE: 1,
  AUDIO: 4,
  FILE: 5,
  EMOTICON_CARD: 9,
  VIDEO: 10,
  LINK: 11,
  /** Also reused for linked shares; inspect payload before classifying. */
  RED_ENVELOPE: 13,
  WEIBO_STATUS: 14,
  ANIMATED_EMOJI: 15,
} as const;

export type WeiboMediaTypeCode = (typeof WEIBO_MEDIA_TYPES)[keyof typeof WEIBO_MEDIA_TYPES];

/** Stable semantic categories used by normalizers and viewer fallbacks. */
export type WeiboMessageCategory =
  | 'text'
  | 'image'
  | 'animated_emoji'
  | 'audio'
  | 'video'
  | 'file'
  | 'link'
  | 'emoticon_card'
  | 'weibo_status'
  | 'red_envelope'
  | 'location'
  | 'card'
  | 'forward'
  | 'system_notice'
  | 'unknown';

/** Shared numeric-media lookup used by both the ingestion and viewer seams. */
export const WEIBO_MEDIA_CATEGORIES: Record<number, WeiboMessageCategory> = {
  [WEIBO_MEDIA_TYPES.TEXT]: 'text',
  [WEIBO_MEDIA_TYPES.IMAGE]: 'image',
  [WEIBO_MEDIA_TYPES.AUDIO]: 'audio',
  [WEIBO_MEDIA_TYPES.FILE]: 'file',
  [WEIBO_MEDIA_TYPES.EMOTICON_CARD]: 'emoticon_card',
  [WEIBO_MEDIA_TYPES.VIDEO]: 'video',
  [WEIBO_MEDIA_TYPES.LINK]: 'link',
  [WEIBO_MEDIA_TYPES.RED_ENVELOPE]: 'red_envelope',
  [WEIBO_MEDIA_TYPES.WEIBO_STATUS]: 'weibo_status',
  [WEIBO_MEDIA_TYPES.ANIMATED_EMOJI]: 'animated_emoji',
};

export interface ApiWeiboAuthor {
  name: string;
  url?: string;
  avatarUrl?: string;
}

export interface ApiWeiboPost {
  url?: string;
  text: string;
  author?: ApiWeiboAuthor;
  images?: string[];
  videoUrl?: string;
  /** Video page/short link to resolve on demand when no stream was archived. */
  videoPageUrl?: string;
  thumbnailUrl?: string;
  truncated?: boolean;
  quotedPost?: ApiWeiboPost;
}

/** Bounded presentation fields; never includes the raw upstream object. */
export interface ApiAssetMetadata {
  kind?: 'post' | 'card' | 'profile' | 'sticker' | 'location' | 'red_envelope';
  title?: string;
  text?: string;
  description?: string;
  author?: ApiWeiboAuthor;
  images?: string[];
  thumbnailUrl?: string;
  videoUrl?: string;
  videoPageUrl?: string;
  targetUrl?: string;
  /** Equivalent URLs explicitly paired by the upstream linked-share object. */
  urlAliases?: string[];
  durationSeconds?: number;
  sizeBytes?: number;
  location?: { latitude: number; longitude: number; address?: string };
  truncated?: boolean;
  quotedPost?: ApiWeiboPost;
}

export interface ApiAsset {
  accountId: string;
  groupId: string;
  messageId: string;
  assetKey: string;
  assetType: string;
  url: string | null;
  title: string | null;
  metadata?: ApiAssetMetadata;
}

export interface ApiSearchHighlight {
  field: 'content' | 'senderName' | 'senderUid';
  /** Character offset into the original field value. */
  start: number;
  /** Exclusive character offset into the original field value. */
  end: number;
  matchedText: string;
}

export type ApiSearchMode = 'lexical' | 'semantic' | 'hybrid';

export interface ApiSearchMatch {
  score: number;
  mode: ApiSearchMode;
  lexicalScore: number | null;
  semanticScore: number | null;
  snippet: string | null;
  highlights: ApiSearchHighlight[];
}

/**
 * Structured Weibo quote/reply data. Each node describes one quote envelope;
 * `messageId`, when present, is the deterministic ID of that node's direct
 * source message. The nested node is the quoted content carried by that
 * source message and may itself contain another quote envelope.
 */
export interface ApiQuote {
  sender: string | null;
  /** Stable source UID used when Weibo omitted a display nickname. */
  senderUid?: string | null;
  text: string;
  nested: ApiQuote | null;
  quotedContent?: string;
  messageId?: string | null;
}

export interface ApiMessage {
  messageId: string;
  accountId: string;
  groupId: string;
  groupName: string | null;
  messageTime: number | null;
  messageKind: string;
  isSystem: boolean;
  senderUid: string | null;
  senderName: string | null;
  senderAvatarUrl: string | null;
  senderProfileUrl: string | null;
  content: string | null;
  messageType: number | null;
  subType: number | null;
  mediaType: number | null;
  recallStatus: number | null;
  isRecalled: boolean;
  assets: ApiAsset[];
  search?: ApiSearchMatch;
  rawJson?: Record<string, unknown>;
  quote?: ApiQuote | null;
}

export interface ApiAccount {
  sessionStatus?: string;
  accountId: string;
  label: string | null;
  uid: string | null;
  screenName: string | null;
  avatarUrl: string | null;
  enabled: boolean;
  archivedAt: number | null;
  displayOrder: number | null;
  groupCount: number;
  messageCount: number;
  online?: boolean;
}

export interface ManagedApiAccount extends ApiAccount {
  purgeConfirmation?: string;
  configId: string | null;
  profileDir: string;
}

export interface ApiGroup extends Partial<GroupReadState> {
  accountId: string;
  groupId: string;
  name: string;
  avatarUrl?: string | null;
  tracked: boolean;
  displayOrder: number | null;
  active: boolean;
  messageCount: number;
  firstMessageTime: number | null;
  lastMessageTime: number | null;
  newestMid: string | null;
  oldestMid: string | null;
  lastPollAt: number | null;
  gapFilledAt: number | null;
  openGapCount: number;
  hasOpenGap: boolean;
}

export interface ApiHistoryJob {
  id: number;
  accountId: string;
  groupId: string;
  status: HistoryJobStatus;
  runtimeStatus?: HistoryJobRuntimeStatus;
  workerOnline?: boolean;
  jobKind: string;
  requestCount: number;
  requestedPages: number;
  intervalSeconds: number;
  durationSeconds: number;
  fetchedCount: number;
  savedCount: number;
  exhausted: boolean;
  cursorMid?: string;
  error?: string;
  pausedAt?: number;
  retryOfJobId?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

export interface ApiUserProfile {
  uid: string;
  screenName: string | null;
  gender: string | null;
  birthday: string | null;
  location: string | null;
  education: string | null;
  workExperience: string | null;
  sunshineCredit: number | null;
  registeredAt: string | null;
  statusesCount: number | null;
  friendsCount: number | null;
  followersCount: number | null;
  description: string | null;
  profileUrl: string | null;
  avatarUrl: string | null;
  avatarHdUrl: string | null;
  weiboLevel: number | null;
  memberLevel: number | null;
  verified: number;
  verifiedType: number | null;
  verifiedReason: string | null;
  scrapedAt: number;
  updatedAt: number;
}

export interface ApiAdminStats {
  trackedGroups: number;
  totalMessages: number;
  scrapedUsers: number;
  totalMembers: number;
}

/** Wire types shared by the export queue and its browser clients. */
export type ExportJobStatus = 'queued' | 'running' | 'ready' | 'failed';

export interface ExportJobResult {
  messageCount: number;
  truncated: boolean;
  rowLimit?: number;
  assetCount?: number;
  failedAssetCount?: number;
}

export interface ExportJob {
  id: string;
  kind: 'messages' | 'user';
  accountId: string;
  groupId: string;
  format: string;
  status: ExportJobStatus;
  createdAt: number;
  finishedAt: number | null;
  expiresAt: number | null;
  filename: string | null;
  contentType: string | null;
  size: number | null;
  errorCode: string | null;
  /** Absent on older persisted jobs whose renderer did not record coverage. */
  result?: ExportJobResult;
}
