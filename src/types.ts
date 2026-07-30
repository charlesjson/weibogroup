// ── Shared wire-format types ──────────────────────────────────────────────────
// These types cross the network boundary (WebSocket / HTTP API), so they are the
// single source of truth imported by both backend (`src/`) and frontend
// (`frontend/src/`).  Keep them dependency-free — no imports from db.ts, no
// Drizzle types, no Node builtins.

// ── Realtime events (WebSocket broadcast) ─────────────────────────────────────

export type HistoryJobStatus = 'queued' | 'running' | 'paused' | 'succeeded' | 'failed' | 'canceling' | 'canceled';
export type HistoryJobRuntimeStatus = HistoryJobStatus;

export interface GroupUpdateEvent {
  type: 'group-updated';
  accountId: string;
  groupId: string;
  newestMessageId?: string;
  lastMessageTime?: number;
  source?: string;
}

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

export const MAX_MESSAGE_CONTENT_LENGTH = 5000;

export interface ApiAsset {
  accountId: string;
  groupId: string;
  messageId: string;
  assetKey: string;
  assetType: string;
  url: string | null;
  title: string | null;
}

export interface ApiSearchHighlight {
  field: 'content' | 'senderName' | 'senderUid';
  /** Character offset into the original field value. */
  start: number;
  /** Exclusive character offset into the original field value. */
  end: number;
  matchedText: string;
}

export interface ApiSearchMatch {
  score: number;
  snippet: string | null;
  highlights: ApiSearchHighlight[];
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
}

export interface ApiAccount {
  accountId: string;
  label: string | null;
  uid: string | null;
  screenName: string | null;
  avatarUrl: string | null;
  enabled: boolean;
  archivedAt: number | null;
  groupCount: number;
  messageCount: number;
  online?: boolean;
}

export interface ManagedApiAccount extends ApiAccount {
  configId: string | null;
  profileDir: string;
}

export interface ApiGroup {
  accountId: string;
  groupId: string;
  name: string;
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
