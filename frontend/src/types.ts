export interface Account {
  accountId: string;
  label?: string;
  screenName?: string;
  avatarUrl?: string;
  profileDir?: string;
  groupCount?: number;
  messageCount?: number;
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

export interface ScrollSnapshot {
  previousHeight: number;
  previousTop: number;
}
