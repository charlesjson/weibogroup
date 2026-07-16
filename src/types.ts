// ── Shared wire-format types ──────────────────────────────────────────────────
// These types cross the network boundary (WebSocket / HTTP API), so they are the
// single source of truth imported by both backend (`src/`) and frontend
// (`frontend/src/`).  Keep them dependency-free — no imports from db.ts, no
// Drizzle types, no Node builtins.

// ── Realtime events (WebSocket broadcast) ─────────────────────────────────────

export type HistoryJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceling' | 'canceled';
export type HistoryJobRuntimeStatus = HistoryJobStatus | 'paused';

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
  assetKey: string;
  assetType: string;
  url?: string;
  title?: string;
}

export interface ApiMessage {
  messageId: string;
  accountId: string;
  groupId: string;
  groupName?: string;
  messageTime?: number;
  messageKind?: string;
  isSystem?: number | boolean;
  senderUid?: string;
  senderName?: string;
  senderAvatarUrl?: string;
  content?: string;
  mediaType?: number;
  isRecalled?: number | boolean;
  assets?: ApiAsset[];
}

export interface ApiAccount {
  accountId: string;
  label?: string;
  screenName?: string;
  avatarUrl?: string;
  profileDir?: string;
  enabled?: number | boolean;
  groupCount?: number;
  messageCount?: number;
  online?: boolean;
}

export interface ApiGroup {
  groupId: string;
  name: string;
  tracked?: number | boolean;
  displayOrder?: number;
  active?: boolean;
  messageCount?: number;
  firstMessageTime?: number | null;
  lastMessageTime?: number;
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
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

export interface ApiUserProfile {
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
  scrapedAt?: number;
  updatedAt?: number;
}

export interface ApiAdminStats {
  trackedGroups: number;
  totalMessages: number;
  scrapedUsers: number;
  totalMembers: number;
}
