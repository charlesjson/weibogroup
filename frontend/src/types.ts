export interface Account {
  accountId: string;
  label?: string;
  screenName?: string;
  avatarUrl?: string;
  profileDir?: string;
  groupCount?: number;
  messageCount?: number;
  online?: boolean;
}

export interface Group {
  groupId: string;
  name: string;
  tracked?: number | boolean;
  active?: boolean;
  messageCount?: number;
  lastMessageTime?: number;
}

export interface Asset {
  assetKey: string;
  assetType: string;
  url?: string;
  title?: string;
}

export interface Message {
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
  assets?: Asset[];
}

export interface SearchResult extends Message {
  // same shape, aliased for clarity in search contexts
}

export interface GroupUpdateEvent {
  type: 'group-updated';
  accountId: string;
  groupId: string;
  newestMessageId?: string;
  lastMessageTime?: number;
  source?: string;
}

export interface HistoryJob {
  id: number;
  accountId: string;
  groupId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  requestCount: number;
  requestedPages: number;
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

export interface HistoryJobUpdateEvent {
  type: 'history-job-updated';
  id: number;
  accountId: string;
  groupId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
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
}

export type RealtimeEvent = GroupUpdateEvent | HistoryJobUpdateEvent | AccountStatusEvent;

export interface UserProfile {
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

export interface AdminStats {
  trackedGroups: number;
  totalMessages: number;
  scrapedUsers: number;
  totalMembers: number;
}

export interface ScrollSnapshot {
  previousHeight: number;
  previousTop: number;
}
