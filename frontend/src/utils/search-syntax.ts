import type { MonitorMessageType } from '../api/notify-types';

export interface MsgTypeOption {
  value: MonitorMessageType;
  labelKey: string;
  aliases: readonly string[];
}

export const MSG_TYPE_CATALOG: ReadonlyArray<MsgTypeOption> = [
  { value: 'red_envelope', labelKey: 'viewer.searchMediaRedEnvelope', aliases: ['hongbao', 'redenvelope', '红包'] },
  { value: 'image', labelKey: 'viewer.searchMediaImage', aliases: ['img', '图片'] },
  { value: 'video', labelKey: 'viewer.searchMediaVideo', aliases: ['视频'] },
  { value: 'file', labelKey: 'viewer.searchMediaFile', aliases: ['文件'] },
  { value: 'audio', labelKey: 'viewer.searchMediaAudio', aliases: ['voice', '语音'] },
  { value: 'link', labelKey: 'viewer.searchMediaLink', aliases: ['url', '链接', '卡片'] },
  { value: 'weibo_status', labelKey: 'viewer.searchMediaPost', aliases: ['微博', '微博动态', '微博分享', '转发', '动态'] },
  { value: 'emoticon', labelKey: 'viewer.searchMediaEmoticon', aliases: ['emoji', '表情'] },
  { value: 'text', labelKey: 'viewer.searchMediaText', aliases: ['文本', '纯文本', '文字'] },
  { value: 'system', labelKey: 'viewer.searchMediaSystem', aliases: ['system_notice', '系统', '系统消息'] },
  { value: 'recall', labelKey: 'viewer.searchMediaRecall', aliases: ['撤回', '撤回消息'] },
];

const BACKEND_SEARCH_ALIASES = new Set<string>([
  'red_envelope',
  'redenvelope',
  'hongbao',
  '红包',
  'image',
  'img',
  '图片',
  'video',
  '视频',
  'file',
  '文件',
  'audio',
  'voice',
  '语音',
  'link',
  'url',
  '链接',
  '卡片',
  'weibo_status',
  '微博',
  '微博动态',
  '微博分享',
  '动态',
  '转发',
  'emoticon',
  'emoji',
  '表情',
  'text',
  '文本',
  '纯文本',
  '文字',
  'system',
  'system_notice',
  '系统',
  '系统消息',
  'recall',
  '撤回',
  '撤回消息',
]);

const ALIAS_TO_CANONICAL: Map<string, MonitorMessageType> = (() => {
  const map = new Map<string, MonitorMessageType>();
  for (const opt of MSG_TYPE_CATALOG) {
    map.set(opt.value.toLowerCase(), opt.value);
    for (const alias of opt.aliases) {
      map.set(alias.toLowerCase(), opt.value);
    }
  }
  return map;
})();

export function resolveCanonicalMsgType(raw: string): MonitorMessageType | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return ALIAS_TO_CANONICAL.get(trimmed) ?? null;
}

export function isValidBackendMsgType(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return Boolean(trimmed && BACKEND_SEARCH_ALIASES.has(trimmed));
}

export interface MsgTypeToken {
  start: number;
  end: number;
  fragment: string;
}

const MSGTYPE_AT_CARET_RE = /(?:^|[\s()&|!,\n])(msgtype:([^\s()&|!,\n]*))$/iu;

export function detectMsgTypeToken(text: string, caretPos?: number): MsgTypeToken | null {
  const end = caretPos === undefined ? text.length : Math.max(0, Math.min(caretPos, text.length));
  const prefix = text.slice(0, end);
  const match = MSGTYPE_AT_CARET_RE.exec(prefix);
  if (!match) return null;
  const fullToken = match[1];
  const fragment = match[2] ?? '';
  const start = end - fullToken.length;
  return { start, end, fragment };
}

export function filterMsgTypeOptions(
  fragment: string,
  getLabel: (opt: MsgTypeOption) => string,
): MsgTypeOption[] {
  const q = fragment.trim().toLowerCase();
  if (!q) return [...MSG_TYPE_CATALOG];
  return MSG_TYPE_CATALOG.filter((opt) => {
    if (opt.value.toLowerCase().includes(q)) return true;
    if (getLabel(opt).toLowerCase().includes(q)) return true;
    return opt.aliases.some((alias) => alias.toLowerCase().includes(q));
  });
}

export function applyMsgTypeCompletion(
  text: string,
  token: MsgTypeToken,
  value: string,
  trailingSpace = true,
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const needsSpace = trailingSpace && (after.length === 0 || !/^\s/u.test(after));
  const inserted = `msgtype:${value}${needsSpace ? ' ' : ''}`;
  return {
    nextText: `${before}${inserted}${after}`,
    nextCaret: before.length + inserted.length,
  };
}

export interface FromToken {
  start: number;
  end: number;
  fragment: string;
}

const FROM_AT_CARET_RE = /(?:^|[\s()&|!,\n])(from:("[^"]*|[^\s()&|!,\n]*))$/iu;

export function detectFromToken(text: string, caretPos?: number): FromToken | null {
  const end = caretPos === undefined ? text.length : Math.max(0, Math.min(caretPos, text.length));
  const prefix = text.slice(0, end);
  const match = FROM_AT_CARET_RE.exec(prefix);
  if (!match) return null;
  const fullToken = match[1];
  let fragment = match[2] ?? '';
  if (fragment.startsWith('"')) {
    fragment = fragment.slice(1);
  }
  const start = end - fullToken.length;
  return { start, end, fragment };
}

export function applyFromCompletion(
  text: string,
  token: FromToken,
  value: string,
  trailingSpace = true,
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const cleaned = value.trim().replace(/"/g, '');
  const needsQuotes = /[\s()&|!]/u.test(cleaned);
  const formatted = needsQuotes ? `"${cleaned}"` : cleaned;
  const needsSpace = trailingSpace && (after.length === 0 || !/^\s/u.test(after));
  const inserted = `from:${formatted}${needsSpace ? ' ' : ''}`;
  return {
    nextText: `${before}${inserted}${after}`,
    nextCaret: before.length + inserted.length,
  };
}

export function removeMsgTypeToken(
  text: string,
  token: MsgTypeToken,
): { nextText: string; nextCaret: number } {
  let before = text.slice(0, token.start);
  let after = text.slice(token.end);
  if (before && after && /[\s,]+$/u.test(before) && /^[\s,]+/u.test(after)) {
    after = after.replace(/^[\s,]+/u, '');
  } else if (!before) {
    after = after.replace(/^[\s,]+/u, '');
  } else if (!after) {
    before = before.replace(/[\s,]+$/u, '');
  }
  const nextText = `${before}${after}`;
  return {
    nextText,
    nextCaret: Math.min(before.length, nextText.length),
  };
}

const MSGTYPE_GLOBAL_RE = /(?:^|\s)msgtype:([^\s]+)/giu;

export function extractMsgTypeQueryFilters(rawQuery: string): {
  types: MonitorMessageType[];
  remainingText: string;
} {
  const types: MonitorMessageType[] = [];
  const seen = new Set<MonitorMessageType>();
  const remaining = rawQuery
    .replace(MSGTYPE_GLOBAL_RE, (full, rawVal: string) => {
      const canonical = resolveCanonicalMsgType(rawVal);
      if (canonical) {
        if (!seen.has(canonical)) {
          seen.add(canonical);
          types.push(canonical);
        }
        return ' ';
      }
      return full;
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { types, remainingText: remaining };
}
