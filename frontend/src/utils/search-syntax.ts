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

const FROM_AT_CARET_RE = /(?:^|[\s()&|!,\n])(from:("[^"]*|[^\s()&|!,\n"]*))$/iu;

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

function formatFromFilterValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\s()&|!"]/u.test(trimmed)) {
    // Go search.go lex() only supports \" inside quoted phrases (\\ is rejected).
    const safe = trimmed.replaceAll('\\', '').replaceAll('"', '\\"').trim();
    return safe ? `"${safe}"` : '';
  }
  return trimmed;
}

export function applyFromCompletion(
  text: string,
  token: FromToken,
  value: string,
  trailingSpace = true,
  fallbackValue = '',
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, token.start);
  const rawToken = text.slice(token.start, token.end);
  let after = text.slice(token.end);
  if (/^from:"/iu.test(rawToken) && after.startsWith('"')) {
    after = after.slice(1);
  }
  const rawTrimmed = value.trim();
  const hasUnsafeQuotedBackslash = /[\s()&|!"]/u.test(rawTrimmed) && rawTrimmed.includes('\\');
  const formatted =
    (hasUnsafeQuotedBackslash && fallbackValue.trim()
      ? formatFromFilterValue(fallbackValue)
      : formatFromFilterValue(rawTrimmed)) || formatFromFilterValue(fallbackValue);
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

export type SearchSyntaxErrorCode =
  | 'empty_query'
  | 'expected_double_op'
  | 'escaped_quote_outside'
  | 'adjacent_quote'
  | 'unsupported_escape'
  | 'unterminated_quote'
  | 'empty_term'
  | 'missing_from_value'
  | 'missing_msgtype_value'
  | 'unknown_msgtype'
  | 'expected_expr'
  | 'missing_closing_paren'
  | 'expected_term'
  | 'unexpected_closing_paren';

export interface SearchSyntaxError {
  code: SearchSyntaxErrorCode;
  start: number;
  end: number;
  detail?: string;
}

export type SearchTokenKind = '(' | ')' | '!' | '&' | '|' | 'text' | 'sender' | 'media';

export interface SearchSyntaxToken {
  kind: SearchTokenKind;
  value: string;
  raw: string;
  start: number;
  end: number;
  quoted: boolean;
}

export type SearchValidationResult =
  | { valid: true; tokens: SearchSyntaxToken[] }
  | { valid: false; error: SearchSyntaxError };

interface CodePoint {
  ch: string;
  start: number;
  end: number;
}

// Mirrors internal/jsvalue/scalar.go jsWhitespace.
const JS_WHITESPACE_CHAR_RE =
  /^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$/u;

function isSearchSpace(ch: string): boolean {
  return JS_WHITESPACE_CHAR_RE.test(ch);
}

function isSearchDelim(ch: string): boolean {
  return isSearchSpace(ch) || ch === '(' || ch === ')' || ch === '&' || ch === '|' || ch === '!';
}

function toCodePoints(raw: string): CodePoint[] {
  const out: CodePoint[] = [];
  let offset = 0;
  for (const ch of raw) {
    const end = offset + ch.length;
    out.push({ ch, start: offset, end });
    offset = end;
  }
  return out;
}

function lexSearchQuery(
  raw: string,
): { ok: true; tokens: SearchSyntaxToken[] } | { ok: false; error: SearchSyntaxError } {
  const cps = toCodePoints(raw);
  const out: SearchSyntaxToken[] = [];
  for (let i = 0; i < cps.length; ) {
    const cur = cps[i];
    if (isSearchSpace(cur.ch)) {
      i++;
      continue;
    }
    if (cur.ch === '(' || cur.ch === ')' || cur.ch === '!') {
      out.push({ kind: cur.ch, value: '', raw: cur.ch, start: cur.start, end: cur.end, quoted: false });
      i++;
      continue;
    }
    if (cur.ch === '&' || cur.ch === '|') {
      if (i + 1 === cps.length || cps[i + 1].ch !== cur.ch) {
        return {
          ok: false,
          error: {
            code: 'expected_double_op',
            start: cur.start,
            end: cur.end,
            detail: `${cur.ch}${cur.ch}`,
          },
        };
      }
      out.push({
        kind: cur.ch,
        value: '',
        raw: `${cur.ch}${cur.ch}`,
        start: cur.start,
        end: cps[i + 1].end,
        quoted: false,
      });
      i += 2;
      continue;
    }

    const tokenStart = cur.start;
    const literal = cur.ch === '"';
    let quoted = false;
    let valueBuf = '';
    while (i < cps.length && !isSearchDelim(cps[i].ch)) {
      const cp = cps[i];
      if (cp.ch !== '"') {
        if (cp.ch === '\\' && i + 1 < cps.length && cps[i + 1].ch === '"') {
          return {
            ok: false,
            error: {
              code: 'escaped_quote_outside',
              start: cp.start,
              end: cps[i + 1].end,
            },
          };
        }
        valueBuf += cp.ch;
        i++;
        continue;
      }
      const prefix = valueBuf.toLowerCase();
      if (quoted || (prefix !== '' && prefix !== 'from:' && prefix !== 'msgtype:')) {
        return {
          ok: false,
          error: {
            code: 'adjacent_quote',
            start: tokenStart,
            end: cp.end,
          },
        };
      }
      quoted = true;
      const quoteStart = cp.start;
      i++;
      while (i < cps.length && cps[i].ch !== '"') {
        if (cps[i].ch === '\\') {
          const escStart = cps[i].start;
          i++;
          if (i === cps.length || cps[i].ch !== '"') {
            return {
              ok: false,
              error: {
                code: 'unsupported_escape',
                start: escStart,
                end: i < cps.length ? cps[i].end : raw.length,
              },
            };
          }
        }
        valueBuf += cps[i].ch;
        i++;
      }
      if (i === cps.length) {
        return {
          ok: false,
          error: {
            code: 'unterminated_quote',
            start: quoteStart,
            end: raw.length,
          },
        };
      }
      const closeEnd = cps[i].end;
      i++;
      if (i < cps.length && !isSearchDelim(cps[i].ch)) {
        return {
          ok: false,
          error: {
            code: 'adjacent_quote',
            start: tokenStart,
            end: cps[i].end,
          },
        };
      }
      void closeEnd;
    }

    const tokenEnd = i > 0 ? cps[i - 1].end : tokenStart;
    const rawToken = raw.slice(tokenStart, tokenEnd);
    let value = valueBuf.trim();
    if (!value) {
      return {
        ok: false,
        error: { code: 'empty_term', start: tokenStart, end: tokenEnd },
      };
    }

    let kind: SearchTokenKind = 'text';
    if (!quoted) {
      const upper = value.toUpperCase();
      if (upper === 'AND') kind = '&';
      else if (upper === 'OR') kind = '|';
      else if (upper === 'NOT') kind = '!';
    }
    if (!literal && kind === 'text') {
      const low = value.toLowerCase();
      if (low.startsWith('from:')) {
        kind = 'sender';
        value = value.slice(5).trim();
        if (!value) {
          return {
            ok: false,
            error: { code: 'missing_from_value', start: tokenStart, end: tokenEnd },
          };
        }
      } else if (low.startsWith('msgtype:')) {
        kind = 'media';
        value = low.slice(8).trim();
        if (!value) {
          return {
            ok: false,
            error: { code: 'missing_msgtype_value', start: tokenStart, end: tokenEnd },
          };
        }
        if (!isValidBackendMsgType(value)) {
          return {
            ok: false,
            error: {
              code: 'unknown_msgtype',
              start: tokenStart,
              end: tokenEnd,
              detail: value,
            },
          };
        }
      }
    }
    out.push({ kind, value, raw: rawToken, start: tokenStart, end: tokenEnd, quoted });
  }
  return { ok: true, tokens: out };
}

/**
 * Validates a search query using the exact lexical and grammar rules of
 * backend `internal/viewer/search.go` (`lex` + `parseSearch`).
 */
export function validateSearchQuery(raw: string): SearchValidationResult {
  const lexed = lexSearchQuery(raw);
  if (!lexed.ok) return { valid: false, error: lexed.error };
  const tokens = lexed.tokens;
  if (tokens.length === 0) {
    return { valid: false, error: { code: 'empty_query', start: 0, end: raw.length } };
  }

  let i = 0;
  function parse(min: number, insideParen: boolean): SearchSyntaxError | null {
    if (i === tokens.length) {
      const pos = raw.length;
      return { code: 'expected_expr', start: pos, end: pos };
    }
    const t = tokens[i++];
    if (t.kind === '!') {
      const err = parse(3, insideParen);
      if (err) return err;
    } else if (t.kind === '(') {
      const err = parse(0, true);
      if (err) return err;
      if (i === tokens.length) {
        return { code: 'missing_closing_paren', start: t.start, end: raw.length };
      }
      if (tokens[i].kind !== ')') {
        return { code: 'missing_closing_paren', start: tokens[i].start, end: tokens[i].end };
      }
      i++;
    } else if (t.kind !== 'text' && t.kind !== 'sender' && t.kind !== 'media') {
      return { code: 'expected_term', start: t.start, end: t.end, detail: t.raw };
    }

    while (i < tokens.length && tokens[i].kind !== ')') {
      const next = tokens[i];
      const explicit = next.kind === '&' || next.kind === '|';
      const prec = next.kind === '|' ? 1 : 2;
      if (prec < min) break;
      if (explicit) i++;
      const err = parse(prec + 1, insideParen);
      if (err) return err;
    }
    return null;
  }

  const err = parse(0, false);
  if (err) return { valid: false, error: err };
  if (i < tokens.length) {
    const extra = tokens[i];
    return {
      valid: false,
      error: { code: 'unexpected_closing_paren', start: extra.start, end: extra.end, detail: extra.raw },
    };
  }
  return { valid: true, tokens };
}

export function formatSearchSyntaxError(
  error: SearchSyntaxError,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  switch (error.code) {
    case 'empty_query':
      return t('viewer.searchSyntaxError.emptyQuery');
    case 'expected_double_op':
      return t('viewer.searchSyntaxError.expectedDoubleOp', { op: error.detail ?? '&&' });
    case 'escaped_quote_outside':
      return t('viewer.searchSyntaxError.escapedQuoteOutside');
    case 'adjacent_quote':
      return t('viewer.searchSyntaxError.adjacentQuote');
    case 'unsupported_escape':
      return t('viewer.searchSyntaxError.unsupportedEscape');
    case 'unterminated_quote':
      return t('viewer.searchSyntaxError.unterminatedQuote');
    case 'empty_term':
      return t('viewer.searchSyntaxError.emptyTerm');
    case 'missing_from_value':
      return t('viewer.searchSyntaxError.missingFromValue');
    case 'missing_msgtype_value':
      return t('viewer.searchSyntaxError.missingMsgTypeValue');
    case 'unknown_msgtype':
      return t('viewer.searchSyntaxError.unknownMsgType', { value: error.detail ?? '' });
    case 'expected_expr':
      return t('viewer.searchSyntaxError.expectedExpr');
    case 'missing_closing_paren':
      return t('viewer.searchSyntaxError.missingClosingParen');
    case 'expected_term':
      return t('viewer.searchSyntaxError.expectedTerm');
    case 'unexpected_closing_paren':
      return t('viewer.searchSyntaxError.unexpectedClosingParen');
  }
}

export type SearchBuilderToken = 'from:' | 'msgtype:' | 'AND' | 'OR' | 'NOT' | '()' | ')' | '""';

export interface QueryBuilderState {
  canInsertBinaryOp: boolean;
  trailingBinaryOp: 'AND' | 'OR' | null;
  unclosedParens: number;
}

const TRAILING_BINARY_OP_RE = /(?:(?:^|[\s()&|!])(AND|OR)|(&&|\|\|))\s*$/iu;
const TRAILING_OPEN_OR_UNARY_RE = /(?:(?:^|[\s()&|!])NOT|[(!])\s*$/iu;
const TRAILING_INCOMPLETE_FIELD_RE = /(?:^|[\s()&|!])(?:from|msgtype):"?\s*$/iu;
const TRAILING_BARE_FIELD_RE = /(?:^|[\s()&|!])((?:from|msgtype):)$/iu;

function hasUnclosedQuote(text: string): boolean {
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < text.length) {
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    }
  }
  return inQuotes;
}

function countUnclosedParens(text: string): number {
  let depth = 0;
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < text.length) {
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')' && depth > 0) {
      depth--;
    }
  }
  return depth;
}

export function getQueryBuilderState(text: string, caret?: number): QueryBuilderState {
  const pos = caret === undefined ? text.length : Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, pos);
  const unclosedParens = countUnclosedParens(text);
  if (!before.trim() || hasUnclosedQuote(before)) {
    return { canInsertBinaryOp: false, trailingBinaryOp: null, unclosedParens };
  }
  const binaryMatch = TRAILING_BINARY_OP_RE.exec(before);
  if (binaryMatch) {
    const rawOp = (binaryMatch[1] ?? binaryMatch[2] ?? '').toUpperCase();
    const trailingBinaryOp = rawOp === 'OR' || rawOp === '||' ? 'OR' : 'AND';
    return { canInsertBinaryOp: true, trailingBinaryOp, unclosedParens };
  }
  if (TRAILING_OPEN_OR_UNARY_RE.test(before) || TRAILING_INCOMPLETE_FIELD_RE.test(before)) {
    return { canInsertBinaryOp: false, trailingBinaryOp: null, unclosedParens };
  }
  return { canInsertBinaryOp: true, trailingBinaryOp: null, unclosedParens };
}

export function insertSearchBuilderToken(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  token: SearchBuilderToken,
): { nextText: string; nextCaret: number } {
  const start = Math.max(0, Math.min(selectionStart, text.length));
  const end = Math.max(start, Math.min(selectionEnd, text.length));
  let before = text.slice(0, start);
  const selected = text.slice(start, end);
  let after = text.slice(end);

  const needsLeadingSpace =
    before.length > 0 && !isSearchSpace(before[before.length - 1]) && before[before.length - 1] !== '(' && before[before.length - 1] !== '!';
  const needsTrailingSpace = after.length > 0 && !isSearchSpace(after[0]) && after[0] !== ')';

  if (token === 'AND' || token === 'OR') {
    const binaryMatch = TRAILING_BINARY_OP_RE.exec(before);
    if (binaryMatch) {
      const matched = binaryMatch[0];
      const wordOp = binaryMatch[1];
      const opLen = wordOp ? wordOp.length : (binaryMatch[2]?.length ?? 0);
      const trailingWs = matched.length - matched.trimEnd().length;
      const opIndex = before.length - trailingWs - opLen;
      const keepPrefix = before.slice(0, opIndex).replace(/[\t ]+$/u, '');
      const lead = keepPrefix.length > 0 && keepPrefix[keepPrefix.length - 1] !== '(' ? ' ' : '';
      const insert = `${lead}${token} `;
      after = after.replace(/^\s+/u, '');
      return {
        nextText: `${keepPrefix}${insert}${after}`,
        nextCaret: keepPrefix.length + insert.length,
      };
    }
    const leadSpace = before.length > 0 && !isSearchSpace(before[before.length - 1]) ? ' ' : '';
    const trailSpace = after.length === 0 || !isSearchSpace(after[0]) ? ' ' : '';
    const inserted = `${leadSpace}${token}${trailSpace}`;
    return {
      nextText: `${before}${inserted}${after}`,
      nextCaret: before.length + inserted.length,
    };
  }

  if (token === ')') {
    before = before.replace(/[\t ]+$/u, '');
    const inserted = `)${needsTrailingSpace ? ' ' : ''}`;
    return {
      nextText: `${before}${inserted}${after}`,
      nextCaret: before.length + inserted.length,
    };
  }

  if (token === '()') {
    const lead = needsLeadingSpace ? ' ' : '';
    const trail = needsTrailingSpace ? ' ' : '';
    if (selected) {
      const inserted = `${lead}(${selected.trim()})${trail}`;
      return {
        nextText: `${before}${inserted}${after}`,
        nextCaret: before.length + inserted.length,
      };
    }
    const openPart = `${lead}(`;
    return {
      nextText: `${before}${openPart})${trail}${after}`,
      nextCaret: before.length + openPart.length,
    };
  }

  if (token === '""') {
    const attachToField = !selected && TRAILING_BARE_FIELD_RE.test(before);
    const lead = !attachToField && needsLeadingSpace ? ' ' : '';
    const trail = needsTrailingSpace ? ' ' : '';
    if (selected) {
      const escaped = selected.replaceAll('\\', '').replaceAll('"', '\\"');
      const inserted = `${lead}"${escaped}"${trail}`;
      return {
        nextText: `${before}${inserted}${after}`,
        nextCaret: before.length + inserted.length,
      };
    }
    const openPart = `${lead}"`;
    return {
      nextText: `${before}${openPart}"${trail}${after}`,
      nextCaret: before.length + openPart.length,
    };
  }

  if (token === 'NOT') {
    const lead = needsLeadingSpace ? ' ' : '';
    const trail = after.length === 0 || !isSearchSpace(after[0]) ? ' ' : '';
    const inserted = `${lead}NOT${trail}`;
    return {
      nextText: `${before}${inserted}${after}`,
      nextCaret: before.length + inserted.length,
    };
  }

  // 'from:' or 'msgtype:' — replace an empty bare prefix in place instead of leaving an orphan.
  if (!selected) {
    const bareMatch = TRAILING_BARE_FIELD_RE.exec(before);
    if (bareMatch) {
      const existing = bareMatch[1];
      const keepPrefix = before.slice(0, before.length - existing.length);
      const trail = needsTrailingSpace ? ' ' : '';
      return {
        nextText: `${keepPrefix}${token}${trail}${after}`,
        nextCaret: keepPrefix.length + token.length,
      };
    }
  }
  const lead = needsLeadingSpace ? ' ' : '';
  const inserted = `${lead}${token}`;
  const trail = needsTrailingSpace ? ' ' : '';
  return {
    nextText: `${before}${inserted}${trail}${after}`,
    nextCaret: before.length + inserted.length,
  };
}
