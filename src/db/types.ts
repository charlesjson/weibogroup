import type { MessageKind } from '../weibo/classifier.js';
import { userProfiles } from './schema.js';

export interface StoredAccount {
  accountId: string;
  /** Application user that owns the account. System callers must pass the bootstrap owner explicitly. */
  ownerUserId: string;
  configId?: string;
  label?: string;
  profileDir: string;
  uid?: string;
  screenName?: string;
  avatarUrl?: string;
  enabled?: boolean;
  rawJson?: unknown;
  cookiesJson?: unknown;
  sessionStatus?: AccountSessionStatus;
  sessionCheckedAt?: number;
  archivedAt?: number;
}

export type AccountSessionStatus = 'unknown' | 'active' | 'degraded' | 'needs-login';

export type OnboardingMode = 'qr' | 'sms';
export type OnboardingStatus =
  | 'pending'
  | 'launching'
  | 'awaiting_scan'
  | 'awaiting_confirm'
  | 'awaiting_code'
  | 'awaiting_verification'
  | 'success'
  | 'failed'
  | 'expired'
  | 'canceled';

export interface OnboardingSession {
  targetAccountId?: string;
  targetUid?: string;
  id: number;
  ownerUserId: string;
  label: string;
  mode: OnboardingMode;
  status: OnboardingStatus;
  phone?: string;
  codeInput?: string;
  codeRequestedAt?: number;
  smsResendRequestedAt?: number;
  qrImage?: string;
  qrExpiresAt?: number;
  verificationImage?: string;
  verificationPrompt?: string;
  verificationInput?: string;
  verificationRequestedAt?: number;
  accountId?: string;
  profileDir?: string;
  error?: string;
  claimedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredUser {
  accountId: string;
  uid: string;
  screenName?: string;
  profileUrl?: string;
  avatarUrl?: string;
  rawJson: unknown;
}

export interface StoredMessage {
  accountId: string;
  groupId: string;
  messageId: string;
  messageTime?: number;
  senderUid?: string;
  senderName?: string;
  content?: string;
  messageType?: number;
  subType?: number;
  mediaType?: number;
  recallStatus?: number;
  isRecalled?: boolean;
  isSystem?: boolean;
  messageKind?: MessageKind;
  /** Ingestion path that produced this write ('realtime', 'backfill', …). First write wins. */
  source?: string;
  /** Durable alert policy: may this message ever raise an alert? Only ever upgrades 0 → 1. */
  alertEligible?: boolean;
  rawJson: unknown;
  quote?: unknown;
}

export interface StoredUserProfile {
  uid: string;
  screenName?: string;
  gender?: string;
  birthday?: string;
  location?: string;
  education?: string;
  workExperience?: string;
  sunshineCredit?: number;
  registeredAt?: string;
  statusesCount?: number;
  friendsCount?: number;
  followersCount?: number;
  description?: string;
  profileUrl?: string;
  avatarUrl?: string;
  avatarHdUrl?: string;
  weiboLevel?: number;
  memberLevel?: number;
  verified?: number;
  verifiedType?: number;
  verifiedReason?: string;
  rawJson?: unknown;
}

export interface CachedAsset {
  contentType: string;
  data: Buffer;
  expiresAt: number | null;
}

export interface StoredWeiboEmojiAsset {
  filename: string;
  sourceUrl: string;
  contentType: 'image/png' | 'image/gif';
  data: Buffer;
  fetchedAt?: number;
}

export interface StoredAsset {
  accountId: string;
  groupId: string;
  messageId: string;
  assetType: string;
  assetKey: string;
  url?: string;
  title?: string;
  rawJson?: unknown;
}

export interface MessageQuery {
  /** Restrict request-facing reads to accounts owned by this application user. */
  ownerUserId?: string;
  accountId?: string;
  groupId?: string;
  search?: string;
  senderUid?: string;
  /** Inclusive lower bound on message_time (epoch seconds). */
  fromTs?: number;
  /** Inclusive upper bound on message_time (epoch seconds). */
  toTs?: number;
  limit: number;
}

export type MessageSearchMode = 'lexical' | 'semantic' | 'hybrid';

export interface MessagePageCursor {
  messageTime: number;
  messageId: string;
  accountId: string;
  groupId: string;
  /** Present only for relevance-sorted search pages. */
  relevance?: number;
  /** Applied search mode, used to keep fallback pagination stable. */
  searchMode?: MessageSearchMode;
  /** Embedding model used by semantic/hybrid cursors. */
  embeddingModel?: string;
}

export interface MessagePageQuery extends MessageQuery {
  /** Cursor returned by the previous page. */
  cursor?: MessagePageCursor;
  /** Sort order for the returned page; defaults to newest-first at the route layer. */
  order?: 'asc' | 'desc';
  /** Chronological by default; relevance requires a non-blank search query. */
  sort?: 'time' | 'relevance';
  /** Requested relevance engine; semantic/hybrid are valid only with sort=relevance. */
  searchMode?: MessageSearchMode;
}

export interface MessagePage {
  messages: Array<Record<string, unknown>>;
  nextCursor?: MessagePageCursor;
}

export interface MessageContextQuery {
  ownerUserId?: string;
  accountId: string;
  groupId: string;
  messageId: string;
  before?: number;
  after?: number;
}

export interface MessageWindowQuery {
  ownerUserId?: string;
  accountId: string;
  groupId: string;
  limit: number;
  beforeMessageId?: string;
  afterMessageId?: string;
  afterMessageTime?: number;
  senderUid?: string;
}

export interface GroupRealtimeState {
  accountId: string;
  groupId: string;
  newestMessageId?: string;
  lastMessageTime?: number;
  messageCount: number;
  quoteRevision?: number;
}

export type HistoryJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'canceling'
  | 'canceled';

/** Why a history job reached a terminal state — surfaced to the admin UI. */
export type HistoryJobCompletionReason =
  | 'exhausted'
  | 'target-reached'
  | 'page-limit'
  | 'duration'
  | 'operator'
  | 'error'
  // A catch-up job that could not reach its target because the upstream API
  // stopped returning history (empty pages / non-advancing cursor) before the
  // gap was filled. The gap stays OPEN and the reconciler will requeue it — this
  // is deliberately NOT `succeeded`, so a green job never masks an unfilled gap
  // (bug-2026-07-15 defect 3).
  | 'source-exhausted'
  | 'superseded-duplicate';

export interface HistoryJobRecord {
  id: number;
  accountId: string;
  groupId: string;
  status: HistoryJobStatus;
  jobKind: string;
  requestCount: number;
  requestedPages: number;
  intervalSeconds: number;
  durationSeconds: number;
  fetchedCount: number;
  savedCount: number;
  exhausted: boolean;
  cursorMid?: string;
  targetMid?: string;
  sessionId?: number;
  payloadJson?: unknown;
  error?: string;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  /** Fencing token bumped on every claim; guards terminal transitions. */
  claimGeneration: number;
  nextRunAt: number;
  attempts: number;
  pagesDone: number;
  completionReason?: HistoryJobCompletionReason;
  pausedAt?: number;
  retryOfJobId?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

export interface WorkerHeartbeatRecord {
  workerKey: string;
  owner: string;
  sessionStatus: AccountSessionStatus;
  breakerState: 'closed' | 'open' | 'half-open';
  lastBeatAt: number;
  lastRealtimeAt?: number;
  lastPollOkAt?: number;
  requestsLastMin: number;
  externalRequestsPending: number;
  countersJson?: unknown;
  updatedAt: number;
}

export type CrawlCommandKind = 'sync-latest' | 'fetch-older' | 'repair-fids';
export type CrawlCommandStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'expired';

export interface CrawlCommandRecord {
  id: number;
  accountId: string;
  groupId: string;
  kind: CrawlCommandKind;
  payloadJson?: unknown;
  status: CrawlCommandStatus;
  resultJson?: unknown;
  error?: string;
  claimedBy?: string;
  claimedAt?: number;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CrawlSessionRecord {
  id: number;
  accountId: string;
  groupId: string;
  sessionNewest: string;
  sessionOldest: string;
  gapFilledAt?: number;
  lastPollAt?: number;
  lastHistoryAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface GapRecord {
  sessionId: number;
  cursorMid: string;
  targetMid: string;
}

export interface ParsedSearchQuery {
  /** Parsed expression tree. The tree is evaluated against one message row. */
  expression: SearchExpression;
  /** True when the query included an explicit operator or parenthesized group. */
  hasExplicitOperators: boolean;
  /** All atoms grouped by field, retained for ranking/embedding callers. */
  senderTerms: string[];
  textTerms: string[];
  mediaTypeFilters: string[];
  /** Atoms that are not under an odd number of NOT operators. */
  positiveSenderTerms: string[];
  positiveTextTerms: string[];
  positiveMediaTypeFilters: string[];
}

export type SearchAtom =
  | { kind: 'text'; term: string }
  | { kind: 'sender'; term: string }
  | { kind: 'mediaType'; filter: string };

export type SearchExpression =
  | { type: 'atom'; atom: SearchAtom }
  | { type: 'not'; expression: SearchExpression }
  | { type: 'and' | 'or'; left: SearchExpression; right: SearchExpression };

export function mapCrawlSessionRow(row: Record<string, unknown> | undefined): CrawlSessionRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    accountId: String(row.accountId),
    groupId: String(row.groupId),
    sessionNewest: String(row.sessionNewest),
    sessionOldest: String(row.sessionOldest),
    gapFilledAt: row.gapFilledAt == null ? undefined : Number(row.gapFilledAt),
    lastPollAt: row.lastPollAt == null ? undefined : Number(row.lastPollAt),
    lastHistoryAt: row.lastHistoryAt == null ? undefined : Number(row.lastHistoryAt),
    createdAt: Number(row.createdAt || 0),
    updatedAt: Number(row.updatedAt || 0),
  };
}

export function mapHistoryJobRow(row: Record<string, unknown> | undefined): HistoryJobRecord | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    accountId: String(row.accountId),
    groupId: String(row.groupId),
    status: String(row.status) as HistoryJobStatus,
    jobKind: row.jobKind == null ? 'manual' : String(row.jobKind),
    requestCount: Number(row.requestCount || 0),
    requestedPages: Number(row.requestedPages || 0),
    intervalSeconds: Number(row.intervalSeconds ?? 6),
    durationSeconds: Number(row.durationSeconds ?? 0),
    fetchedCount: Number(row.fetchedCount || 0),
    savedCount: Number(row.savedCount || 0),
    exhausted: Number(row.exhausted || 0) !== 0,
    cursorMid: row.cursorMid == null ? undefined : String(row.cursorMid),
    targetMid: row.targetMid == null ? undefined : String(row.targetMid),
    sessionId: row.sessionId == null ? undefined : Number(row.sessionId),
    payloadJson: row.payloadJson == null ? undefined : row.payloadJson,
    error: row.error == null ? undefined : String(row.error),
    leaseOwner: row.leaseOwner == null ? undefined : String(row.leaseOwner),
    leaseExpiresAt: row.leaseExpiresAt == null ? undefined : Number(row.leaseExpiresAt),
    claimGeneration: Number(row.claimGeneration || 0),
    nextRunAt: Number(row.nextRunAt || 0),
    attempts: Number(row.attempts || 0),
    pagesDone: Number(row.pagesDone || 0),
    completionReason:
      row.completionReason == null ? undefined : (String(row.completionReason) as HistoryJobCompletionReason),
    pausedAt: row.pausedAt == null ? undefined : Number(row.pausedAt),
    retryOfJobId: row.retryOfJobId == null ? undefined : Number(row.retryOfJobId),
    createdAt: Number(row.createdAt || 0),
    startedAt: row.startedAt == null ? undefined : Number(row.startedAt),
    finishedAt: row.finishedAt == null ? undefined : Number(row.finishedAt),
    updatedAt: Number(row.updatedAt || 0),
  };
}

export const USER_PROFILE_FIELDS = {
  uid: userProfiles.uid,
  screenName: userProfiles.screenName,
  gender: userProfiles.gender,
  birthday: userProfiles.birthday,
  location: userProfiles.location,
  education: userProfiles.education,
  workExperience: userProfiles.workExperience,
  sunshineCredit: userProfiles.sunshineCredit,
  registeredAt: userProfiles.registeredAt,
  statusesCount: userProfiles.statusesCount,
  friendsCount: userProfiles.friendsCount,
  followersCount: userProfiles.followersCount,
  description: userProfiles.description,
  profileUrl: userProfiles.profileUrl,
  avatarUrl: userProfiles.avatarUrl,
  avatarHdUrl: userProfiles.avatarHdUrl,
  weiboLevel: userProfiles.weiboLevel,
  memberLevel: userProfiles.memberLevel,
  verified: userProfiles.verified,
  verifiedType: userProfiles.verifiedType,
  verifiedReason: userProfiles.verifiedReason,
  scrapedAt: userProfiles.scrapedAt,
  updatedAt: userProfiles.updatedAt,
} as const;
