import type { SearchHighlight } from '../types';
import {
  parseWeiboEmojiSegments,
  parseWeiboEmojiSegmentsWithRanges,
  type RangedWeiboEmojiSegment,
  type WeiboEmojiSegment,
} from './weibo-emoji';

export interface HighlightTextPart {
  text: string;
  highlighted: boolean;
}

export interface HighlightedWeiboSegment extends WeiboEmojiSegment {
  highlighted: boolean;
}

interface NormalizedRange {
  start: number;
  end: number;
}

export interface SearchHighlightSource {
  /** The raw message/quote envelope containing the rendered text. */
  rawText: string;
  /** UTF-16 offset of rawText in the original message content. */
  start: number;
}

// Keep this wire-format delimiter in one place for exact quote offset
// projection. The fallback path below still handles old/malformed envelopes.
const QUOTE_SEPARATOR = '」\n- - - - - - - - - - - - - - -\n' satisfies string;
const QUOTE_SENDER_PREFIX_RE: RegExp = /^@([^:：]{1,80})[:：]/u;
const QUOTE_VISIBLE_SENDER_PREFIX_RE: RegExp = /^「(@[^:：]{1,80})[:：]/u;

/** Return the nested quote's raw source region, when the envelope is intact. */
export function quoteChildSource(
  source: SearchHighlightSource | undefined,
): SearchHighlightSource | undefined {
  if (!source?.rawText) return undefined;
  const separatorIndex: number = source.rawText.lastIndexOf(QUOTE_SEPARATOR);
  if (separatorIndex <= 0) return undefined;
  const quotedSection: string = source.rawText.slice(1, separatorIndex);
  const senderPrefixLength: number = QUOTE_SENDER_PREFIX_RE.exec(quotedSection)?.[0].length ?? 0;
  const childStart: number = 1 + senderPrefixLength;
  if (childStart > separatorIndex) return undefined;
  return {
    rawText: source.rawText.slice(childStart, separatorIndex),
    start: source.start + childStart,
  };
}

/** Project raw content matches onto a visible @sender quote label. */
export function projectQuoteSenderHighlights(
  value: string | null | undefined,
  highlights: readonly SearchHighlight[] | undefined,
  source?: SearchHighlightSource,
): SearchHighlight[] {
  if (!value || !source?.rawText || !highlights?.length) return [];
  const senderMatch: RegExpExecArray | null = QUOTE_VISIBLE_SENDER_PREFIX_RE.exec(source.rawText);
  if (!senderMatch || senderMatch[1] !== value) return [];
  const localStart: number = senderMatch.index + senderMatch[0].indexOf(value);
  const sourceStart: number = source.start + localStart;
  const sourceEnd: number = sourceStart + value.length;
  return highlights
    .filter(
      (highlight: SearchHighlight): boolean =>
        highlight.field === 'content' &&
        highlight.start >= sourceStart &&
        highlight.end <= sourceEnd &&
        source.rawText.slice(highlight.start - source.start, highlight.end - source.start) ===
          highlight.matchedText,
    )
    .map(
      (highlight: SearchHighlight): SearchHighlight => ({
        ...highlight,
        start: highlight.start - sourceStart,
        end: highlight.end - sourceStart,
      }),
    );
}

/**
 * Project content matches onto a separately rendered text value (for example
 * a quote's visible reply text). Search API offsets intentionally refer to
 * the message's raw content, so the projection first translates exact source
 * offsets; legacy normalized rows fall back to the API's exact `matchedText`.
 * Sender/media highlights are not applicable to rendered content.
 */
export function projectContentHighlights(
  value: string | null | undefined,
  highlights: readonly SearchHighlight[] | undefined,
  source?: SearchHighlightSource,
): SearchHighlight[] {
  if (!value || !highlights?.length) return [];

  // A quote node's visible text is a suffix of its raw envelope (or the full
  // source for a plain nested quote). When that relationship is available,
  // translate the API offsets exactly and never fall back to matching terms in
  // unrelated quote levels.
  let sourceRange: { start: number; end: number } | undefined;
  if (source?.rawText) {
    const localStart: number | undefined =
      source.rawText === value
        ? 0
        : source.rawText.endsWith(value)
          ? source.rawText.length - value.length
          : undefined;
    if (localStart !== undefined) {
      sourceRange = {
        start: source.start + localStart,
        end: source.start + localStart + value.length,
      };
    }
  }
  if (sourceRange) {
    return highlights
      .filter(
        (highlight) =>
          highlight.field === 'content' &&
          highlight.start >= sourceRange!.start &&
          highlight.end <= sourceRange!.end &&
          source!.rawText.slice(highlight.start - source!.start, highlight.end - source!.start) ===
            highlight.matchedText,
      )
      .map((highlight) => ({
        ...highlight,
        start: highlight.start - sourceRange!.start,
        end: highlight.end - sourceRange!.start,
      }));
  }

  // Legacy rows can contain a normalized quote tree whose text no longer
  // exactly matches the raw envelope. In that case matchedText is the only
  // safe mapping available; this deliberately highlights only that visible
  // node's occurrences, never sender/media atoms.
  const projected: SearchHighlight[] = [];
  for (const highlight of highlights) {
    if (highlight.field !== 'content' || !highlight.matchedText) continue;
    let cursor: number = 0;
    while (cursor <= value.length - highlight.matchedText.length) {
      const start: number = value.indexOf(highlight.matchedText, cursor);
      if (start < 0) break;
      projected.push({
        ...highlight,
        start,
        end: start + highlight.matchedText.length,
      });
      cursor = start + Math.max(1, highlight.matchedText.length);
    }
  }
  return projected;
}

function normalizedRanges(
  value: string,
  highlights: readonly SearchHighlight[] | undefined,
  field: SearchHighlight['field'],
): NormalizedRange[] {
  if (!value || !highlights?.length) return [];
  const ranges: { start: number; end: number }[] = highlights
    .filter((highlight) => highlight.field === field)
    .map((highlight) => ({
      start: Math.max(0, Math.min(value.length, Math.floor(highlight.start))),
      end: Math.max(0, Math.min(value.length, Math.floor(highlight.end))),
    }))
    .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: NormalizedRange[] = [];
  for (const range of ranges) {
    const previous: NormalizedRange | undefined = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  return merged;
}

/** Split a safe text value into plain/highlighted parts using API offsets. */
export function highlightTextParts(
  value: string | null | undefined,
  highlights: readonly SearchHighlight[] | undefined,
  field: SearchHighlight['field'],
): HighlightTextPart[] {
  if (!value) return [];
  const ranges: NormalizedRange[] = normalizedRanges(value, highlights, field);
  if (!ranges.length) return [{ text: value, highlighted: false }];
  const parts: HighlightTextPart[] = [];
  let cursor: number = 0;
  for (const range of ranges) {
    if (range.start > cursor) parts.push({ text: value.slice(cursor, range.start), highlighted: false });
    parts.push({ text: value.slice(Math.max(cursor, range.start), range.end), highlighted: true });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < value.length) parts.push({ text: value.slice(cursor), highlighted: false });
  return parts.filter((part) => part.text.length > 0);
}

/** Split a backend search snippet using its relative UTF-16 `snippetHighlights` spans. */
export function highlightSnippetParts(
  snippet: string | null | undefined,
  snippetHighlights: readonly { start: number; end: number }[] | undefined,
): HighlightTextPart[] {
  if (!snippet) return [];
  if (!snippetHighlights?.length) return [{ text: snippet, highlighted: false }];
  const ranges: NormalizedRange[] = snippetHighlights
    .map((h) => ({
      start: Math.max(0, Math.min(snippet.length, Math.floor(h.start))),
      end: Math.max(0, Math.min(snippet.length, Math.floor(h.end))),
    }))
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (!ranges.length) return [{ text: snippet, highlighted: false }];
  const merged: NormalizedRange[] = [];
  for (const range of ranges) {
    const prev = merged.at(-1);
    if (prev && range.start <= prev.end) prev.end = Math.max(prev.end, range.end);
    else merged.push(range);
  }
  const parts: HighlightTextPart[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) parts.push({ text: snippet.slice(cursor, range.start), highlighted: false });
    parts.push({ text: snippet.slice(Math.max(cursor, range.start), range.end), highlighted: true });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < snippet.length) parts.push({ text: snippet.slice(cursor), highlighted: false });
  return parts.filter((part) => part.text.length > 0);
}

/**
 * Render the sender label while keeping a UID match visible. Most messages
 * show the friendly name, but a `from:<uid>` query can only match the UID;
 * append that identity in the search result so its highlight is not hidden by
 * the name-preferred label.
 */
export function highlightSenderParts(
  senderName: string | null | undefined,
  senderUid: string | null | undefined,
  highlights: readonly SearchHighlight[] | undefined,
): HighlightTextPart[] {
  const name: string = senderName || '';
  const uid: string = senderUid || '';
  const nameParts: HighlightTextPart[] = highlightTextParts(name, highlights, 'senderName');
  const uidParts: HighlightTextPart[] = highlightTextParts(uid, highlights, 'senderUid');
  const uidHighlighted: boolean = uidParts.some((part) => part.highlighted);
  if (!name) return uidParts;
  if (!uid || !uidHighlighted) return nameParts;
  return [...nameParts, { text: ' (', highlighted: false }, ...uidParts, { text: ')', highlighted: false }];
}

function overlaps(segment: RangedWeiboEmojiSegment, range: NormalizedRange): boolean {
  return range.start < segment.sourceEnd && range.end > segment.sourceStart;
}

/**
 * Preserve the Viewer’s link/emoji rendering while applying content offsets.
 * Image tokens and URLs are kept intact and receive a highlight as a whole if
 * a query overlaps their source span.
 */
export function highlightWeiboSegments(
  value: string | null | undefined,
  highlights: readonly SearchHighlight[] | undefined,
): HighlightedWeiboSegment[] {
  if (!value) return [];
  const ranges: NormalizedRange[] = normalizedRanges(value, highlights, 'content');
  if (!ranges.length) {
    if (!value.includes('[') && !value.includes('http://') && !value.includes('https://')) {
      return [{ text: value, highlighted: false }];
    }
    return parseWeiboEmojiSegments(value).map((segment) => ({
      ...segment,
      highlighted: false,
    }));
  }
  const segments: RangedWeiboEmojiSegment[] = parseWeiboEmojiSegmentsWithRanges(value);
  const result: HighlightedWeiboSegment[] = [];
  for (const segment of segments) {
    const matching: NormalizedRange[] = ranges.filter((range) => overlaps(segment, range));
    if (
      !matching.length ||
      segment.href ||
      segment.img ||
      segment.text.length !== segment.sourceEnd - segment.sourceStart
    ) {
      const { sourceStart: _start, sourceEnd: _end, ...plain }: RangedWeiboEmojiSegment = segment;
      result.push({ ...plain, highlighted: matching.length > 0 });
      continue;
    }
    let cursor: number = segment.sourceStart;
    for (const range of matching) {
      const start: number = Math.max(segment.sourceStart, range.start);
      const end: number = Math.min(segment.sourceEnd, range.end);
      if (start > cursor) result.push({ text: value.slice(cursor, start), highlighted: false });
      if (end > start) result.push({ text: value.slice(start, end), highlighted: true });
      cursor = Math.max(cursor, end);
    }
    if (cursor < segment.sourceEnd)
      result.push({ text: value.slice(cursor, segment.sourceEnd), highlighted: false });
  }
  return result;
}
