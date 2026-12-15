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

interface GroupUpdateEvent {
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
interface GroupWindowEvent extends GroupUpdateEvent, Partial<GroupReadState> {
  messageCount?: number;
  window?: { previousMessageId: string | null; messages: ApiMessage[] };
}

export type TaskUpdateStage = 'mapping' | 'thinking' | 'tools' | 'answering';

export interface TaskUpdateEvent {
  type: 'task-updated';
  task: 'ai' | 'export';
  id: string;
  accountId: string;
  groupId: string;
  status: string;
  processedChunks?: number;
  totalChunks?: number;
  stage?: TaskUpdateStage;
  reasoningContent?: string | null;
  content?: string | null;
  thinkingDurationMs?: number | null;
  progress?: ExportJobProgress;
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

// ── API response shapes (shared subset) ───────────────────────────────────────

export const MAX_MESSAGE_CONTENT_LENGTH = 5000 satisfies number;

/** Internal title marker used until the fid metadata queue returns a filename. */
export const WEIBO_AUDIO_FID_MARKER = '__weibo_audio__' satisfies string;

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

export interface ApiSnippetHighlight {
  /** UTF-16 start offset relative to `snippet`. */
  start: number;
  /** Exclusive UTF-16 end offset relative to `snippet`. */
  end: number;
}

export type ApiSearchMode = 'lexical' | 'semantic' | 'hybrid';

export interface ApiSearchMatch {
  score: number;
  mode: ApiSearchMode;
  matchSource?: ApiSearchMode;
  lexicalScore: number | null;
  semanticScore: number | null;
  snippet: string | null;
  snippetHighlights?: ApiSnippetHighlight[];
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
export type ExportJobStatus = 'queued' | 'running' | 'ready' | 'failed' | 'canceled';

export type ExportProgressStage =
  | 'queued'
  | 'querying'
  | 'fetching_assets'
  | 'formatting'
  | 'packaging'
  | 'finalizing';

export interface ExportJobProgress {
  stage: ExportProgressStage;
  processed: number;
  total?: number;
  assetsDone?: number;
  assetsTotal?: number;
  bytesWritten?: number;
  percent?: number;
  updatedAt: number;
}

export interface ExportJobParams {
  from?: string;
  to?: string;
  senderUid?: string;
  keyword?: string;
  order?: string;
  limit?: number;
  locale?: string;
}

export interface ExportEstimateResponse {
  estimatedRows: number;
  truncated: boolean;
  limit: number;
  estimatedImages?: number;
  durationMs: number;
}

interface ExportJobResult {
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
  startedAt?: number | null;
  finishedAt: number | null;
  expiresAt: number | null;
  filename: string | null;
  contentType: string | null;
  size: number | null;
  errorCode: string | null;
  errorMessage?: string | null;
  progress?: ExportJobProgress;
  params?: ExportJobParams;
  /** Absent on older persisted jobs whose renderer did not record coverage. */
  result?: ExportJobResult;
}
