import type { ChatDatabase } from '../../db/index.js';
import { normalizeAuthCode, redeemAuthCode } from '../../notify/auth.js';

export interface TelegramBindingChat {
  id?: string | number;
  type?: string;
  title?: string;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramBindingActor {
  id?: string | number;
  username?: string;
}

export interface TelegramBindingInput {
  db: ChatDatabase;
  botId: number;
  ownerUserId: string;
  rawCode: string;
  chat?: TelegramBindingChat;
  actor?: TelegramBindingActor;
}

export type TelegramBindingResult =
  | {
      ok: true;
      level: string;
      chatId: string;
      chatType: string;
      userId: string;
      grantId: number;
      authCodeId: number;
    }
  | { ok: false; reason: 'missing_chat' | 'missing_code' | 'invalid' | 'expired' };

export function telegramBindingChatType(chat?: TelegramBindingChat): string {
  const type: string = chat?.type || '';
  if (type === 'private') return 'user';
  if (type === 'group' || type === 'supergroup') return 'group';
  if (type === 'channel') return 'channel';
  return type;
}

export function telegramBindingDisplayName(chat?: TelegramBindingChat): string {
  if (!chat) return '';
  return (
    chat.title ||
    [chat.first_name, chat.last_name].filter(Boolean).join(' ') ||
    (chat.username ? '@' + chat.username : '')
  );
}

export async function bindTelegramChat(input: TelegramBindingInput): Promise<TelegramBindingResult> {
  const code: string = normalizeAuthCode(input.rawCode);
  if (!code) return { ok: false, reason: 'missing_code' };
  if (input.chat?.id == null) return { ok: false, reason: 'missing_chat' };

  const chatId: string = String(input.chat.id);
  const chatType: string = telegramBindingChatType(input.chat);
  const displayName: string = telegramBindingDisplayName(input.chat);
  const username: string = input.chat.username ? '@' + input.chat.username : '';
  const actorId: string = input.actor?.id != null ? String(input.actor.id) : '';
  const userId: string = chatType === 'channel' ? '' : actorId;
  const userName: string = input.actor?.username || '';
  const bot: Awaited<ReturnType<typeof input.db.telegram.getTelegramBotById>> =
    await input.db.telegram.getTelegramBotById(input.botId, input.ownerUserId);
  if (!bot) return { ok: false, reason: 'invalid' };
  const ownerUserId: string = bot.ownerUserId;

  await input.db.targets.upsertTarget({
    ownerUserId,
    platform: 'telegram',
    channelConfigId: input.botId,
    chatId,
    chatType,
    displayName,
    username,
    source: 'bot',
  });

  const result: Awaited<ReturnType<typeof redeemAuthCode>> = await redeemAuthCode(input.db, {
    ownerUserId,
    code,
    platform: 'telegram',
    channelConfigId: input.botId,
    chatId,
    chatType,
    displayName,
    userId,
    userName,
    source: 'bot',
  });
  if (!result.ok) return result;

  if (chatType === 'group' && userId) {
    await input.db.whitelist.upsertGrant({
      ownerUserId,
      platform: 'telegram',
      channelConfigId: input.botId,
      chatId,
      chatType,
      displayName,
      userId: '',
      userName: '',
      level: 'viewer',
      source: 'bot',
      authCodeId: result.authCodeId,
      enabled: true,
      verifiedAt: Math.floor(Date.now() / 1000),
    });
  }

  return {
    ok: true,
    level: result.level,
    chatId,
    chatType,
    userId,
    grantId: result.grantId,
    authCodeId: result.authCodeId,
  };
}
