export type BotLocale = 'zh-CN' | 'en';

export type BotTextKey =
  | 'telegram.missingChat'
  | 'telegram.bind.usage'
  | 'telegram.bind.invalid'
  | 'telegram.bind.successPrivate'
  | 'telegram.bind.successChannel'
  | 'telegram.bind.successGroup'
  | 'telegram.bind.startPrompt';

const messages: Record<BotLocale, Record<BotTextKey, string>> = {
  'zh-CN': {
    'telegram.missingChat': '无法识别当前会话。',
    'telegram.bind.usage': '用法：/bind <授权码>',
    'telegram.bind.invalid': '⚠️ 授权码无效或已过期。请在后台重新生成。',
    'telegram.bind.successPrivate': '✅ 绑定成功，当前权限：{level}',
    'telegram.bind.successChannel': '✅ 本频道已加入白名单',
    'telegram.bind.successGroup': '✅ 本群已加入白名单（操作者：{actor}，权限：{level}）',
    'telegram.bind.startPrompt': '请发送后台生成的授权码完成绑定。群组/频道请使用 /bind <授权码>，并确保 Bot 有权限删除包含授权码的消息。',
  },
  en: {
    'telegram.missingChat': 'Unable to identify this chat.',
    'telegram.bind.usage': 'Usage: /bind <auth_code>',
    'telegram.bind.invalid': '⚠️ The auth code is invalid or expired. Generate a new one in the admin console.',
    'telegram.bind.successPrivate': '✅ Binding complete. Current permission: {level}',
    'telegram.bind.successChannel': '✅ This channel has been added to the whitelist.',
    'telegram.bind.successGroup': '✅ This group has been added to the whitelist. Operator: {actor}; permission: {level}.',
    'telegram.bind.startPrompt': 'Send an auth code from the admin console to finish binding. For groups/channels, use /bind <auth_code> and make sure the bot can delete messages that contain auth codes.',
  },
};

export function botLocale(languageCode?: string): BotLocale {
  const normalized = String(languageCode || '').toLowerCase();
  if (normalized.startsWith('en')) return 'en';
  return 'zh-CN';
}

export function botText(locale: BotLocale, key: BotTextKey, params: Record<string, unknown> = {}): string {
  return messages[locale][key].replace(/\{(\w+)\}/g, (match: string, name: string) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  ));
}
