import type { SearchHighlight } from '../types';
import {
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

function normalizedRanges(
  value: string,
  highlights: readonly SearchHighlight[] | undefined,
  field: SearchHighlight['field'],
): NormalizedRange[] {
  if (!value || !highlights?.length) return [];
  const ranges = highlights
    .filter((highlight) => highlight.field === field)
    .map((highlight) => ({
      start: Math.max(0, Math.min(value.length, Math.floor(highlight.start))),
      end: Math.max(0, Math.min(value.length, Math.floor(highlight.end))),
    }))
    .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: NormalizedRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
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
  const ranges = normalizedRanges(value, highlights, field);
  if (!ranges.length) return [{ text: value, highlighted: false }];
  const parts: HighlightTextPart[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) parts.push({ text: value.slice(cursor, range.start), highlighted: false });
    parts.push({ text: value.slice(Math.max(cursor, range.start), range.end), highlighted: true });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < value.length) parts.push({ text: value.slice(cursor), highlighted: false });
  return parts.filter((part) => part.text.length > 0);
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
  const ranges = normalizedRanges(value, highlights, 'content');
  const segments = parseWeiboEmojiSegmentsWithRanges(value);
  if (!ranges.length) {
    return segments.map(({ sourceStart: _start, sourceEnd: _end, ...segment }) => ({
      ...segment,
      highlighted: false,
    }));
  }
  const result: HighlightedWeiboSegment[] = [];
  for (const segment of segments) {
    const matching = ranges.filter((range) => overlaps(segment, range));
    if (!matching.length || segment.href || segment.img || segment.text.length !== segment.sourceEnd - segment.sourceStart) {
      const { sourceStart: _start, sourceEnd: _end, ...plain } = segment;
      result.push({ ...plain, highlighted: matching.length > 0 });
      continue;
    }
    let cursor = segment.sourceStart;
    for (const range of matching) {
      const start = Math.max(segment.sourceStart, range.start);
      const end = Math.min(segment.sourceEnd, range.end);
      if (start > cursor) result.push({ text: value.slice(cursor, start), highlighted: false });
      if (end > start) result.push({ text: value.slice(start, end), highlighted: true });
      cursor = Math.max(cursor, end);
    }
    if (cursor < segment.sourceEnd) result.push({ text: value.slice(cursor, segment.sourceEnd), highlighted: false });
  }
  return result;
}
