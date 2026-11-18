export interface NotificationTarget {
  platform: string;
  channelConfigId: number;
  chatId: string;
}

export interface NotificationMessage {
  text: string;
  parseMode?: string;
}

export interface NotificationProvider {
  validateCredentials(): Promise<{ ok: boolean; error?: string }>;
  resolveChatInput(
    raw: string,
  ): Promise<{ chatId: string; chatType?: string; displayName?: string; username?: string } | null>;
  sendMessage(
    target: NotificationTarget,
    message: NotificationMessage,
  ): Promise<{ ok: boolean; errorCode?: number; description?: string }>;
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
