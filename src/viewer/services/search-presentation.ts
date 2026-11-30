import { parseSearchQuery } from '../../db/utils.js';
import type { MessageSearchMode, ParsedSearchQuery, SearchAtom, SearchExpression } from '../../db/types.js';
import { WEIBO_AUDIO_FID_MARKER, WEIBO_MEDIA_TYPES, WEIBO_MESSAGE_TYPES } from '../../types.js';
import { hasLinkedSharePayload } from '../../weibo/payload-shape.js';

export type SearchHighlightField = 'content' | 'senderName' | 'senderUid';

export interface SearchHighlight {
  field: SearchHighlightField;
  start: number;
  end: number;
  matchedText: string;
}

export interface SearchMatchPresentation {
  score: number;
  mode: MessageSearchMode;
  lexicalScore: number | null;
  semanticScore: number | null;
  snippet: string | null;
  highlights: SearchHighlight[];
}

interface SearchOccurrence {
  start: number;
  end: number;
  matchedText: string;
}

interface SearchHighlightCandidate {
  term: string;
  fields: SearchHighlightField[];
}

const SNIPPET_MAX_LENGTH = 240 satisfies number;
const SNIPPET_LEADING_CONTEXT = 80 satisfies number;

function stringField(row: Record<string, unknown>, field: SearchHighlightField): string {
  const value: unknown = row[field];
  return typeof value === 'string' ? value : '';
}

function allOccurrences(value: string, term: string): SearchOccurrence[] {
  if (!value || !term) return [];
  const matches: SearchOccurrence[] = [];
  let cursor: number = 0;
  while (cursor <= value.length - term.length) {
    const start: number = value.indexOf(term, cursor);
    if (start < 0) break;
    matches.push({ start, end: start + term.length, matchedText: value.slice(start, start + term.length) });
    cursor = start + Math.max(1, term.length);
  }
  return matches;
}

interface SearchEvaluation {
  matched: boolean;
  /** Positive text/sender atoms from branches that actually satisfy the row. */
  highlightAtoms: SearchAtom[];
}

function numericField(row: Record<string, unknown>, field: string): number | undefined {
  const value: unknown = row[field];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed: number = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function truthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

/** Keep media filters in presentation in lockstep with their SQL predicate. */
function matchesMediaType(row: Record<string, unknown>, filter: string): boolean {
  const mediaType: number | undefined = numericField(row, 'mediaType');
  const messageType: number | undefined = numericField(row, 'messageType');
  const assets: Array<Record<string, unknown>> = Array.isArray(row.assets)
    ? row.assets.filter(
        (asset): asset is Record<string, unknown> =>
          typeof asset === 'object' && asset !== null && !Array.isArray(asset),
      )
    : [];
  switch (filter.toLowerCase()) {
    case 'img':
    case 'image':
      return mediaType === WEIBO_MEDIA_TYPES.IMAGE;
    case 'video':
      return mediaType === WEIBO_MEDIA_TYPES.VIDEO;
    case 'file':
      return mediaType === WEIBO_MEDIA_TYPES.FILE;
    case 'link':
    case 'url':
      return mediaType === WEIBO_MEDIA_TYPES.LINK;
    case 'emoticon':
    case 'emoji':
      return mediaType === WEIBO_MEDIA_TYPES.EMOTICON_CARD || mediaType === WEIBO_MEDIA_TYPES.ANIMATED_EMOJI;
    case 'red_envelope':
    case 'redenvelope':
    case 'hongbao':
      return mediaType === WEIBO_MEDIA_TYPES.RED_ENVELOPE && !hasLinkedSharePayload(row.rawJson);
    case 'system':
    case 'system_notice':
      return truthyFlag(row.isSystem);
    case 'recall':
      return messageType === WEIBO_MESSAGE_TYPES.RECALL;
    case 'text':
      return (mediaType ?? WEIBO_MEDIA_TYPES.TEXT) === WEIBO_MEDIA_TYPES.TEXT;
    case 'audio':
    case 'voice':
      return (
        mediaType === WEIBO_MEDIA_TYPES.AUDIO ||
        assets.some(
          (asset) =>
            asset.assetType === 'audio' ||
            (asset.assetType === 'fid' && asset.title === WEIBO_AUDIO_FID_MARKER),
        )
      );
    default:
      return false;
  }
}

function atomMatches(row: Record<string, unknown>, atom: SearchAtom): boolean {
  if (atom.kind === 'mediaType') return matchesMediaType(row, atom.filter);
  if (atom.kind === 'sender') {
    return [stringField(row, 'senderName'), stringField(row, 'senderUid')].some((value) =>
      value.includes(atom.term),
    );
  }
  return [stringField(row, 'content'), stringField(row, 'senderName'), stringField(row, 'senderUid')].some(
    (value) => value.includes(atom.term),
  );
}

/**
 * Evaluate the parsed expression against one result row. `positive` describes
 * whether this subtree contributes a normal (rather than negated) truth
 * value. Applying De Morgan's law while evaluating a negated AND/OR is
 * important: `NOT (NOT foo OR bar)` is `foo AND NOT bar`, so a matching `foo`
 * must still be eligible for highlighting.
 */
function evaluateSearchExpression(
  row: Record<string, unknown>,
  expression: SearchExpression,
  positive = true,
): SearchEvaluation {
  if (expression.type === 'atom') {
    const atomMatched: boolean = atomMatches(row, expression.atom);
    return {
      matched: positive ? atomMatched : !atomMatched,
      highlightAtoms:
        positive && atomMatched && expression.atom.kind !== 'mediaType' ? [expression.atom] : [],
    };
  }
  if (expression.type === 'not') {
    return evaluateSearchExpression(row, expression.expression, !positive);
  }

  const left: SearchEvaluation = evaluateSearchExpression(row, expression.left, positive);
  const right: SearchEvaluation = evaluateSearchExpression(row, expression.right, positive);
  const useAnd: boolean = positive === (expression.type === 'and');
  if (useAnd) {
    return {
      matched: left.matched && right.matched,
      highlightAtoms: left.matched && right.matched ? [...left.highlightAtoms, ...right.highlightAtoms] : [],
    };
  }
  const matched: boolean = left.matched || right.matched;
  return {
    matched,
    highlightAtoms: matched
      ? [...(left.matched ? left.highlightAtoms : []), ...(right.matched ? right.highlightAtoms : [])]
      : [],
  };
}

function collectHighlights(row: Record<string, unknown>, parsed: ParsedSearchQuery): SearchHighlight[] {
  const evaluation: SearchEvaluation = evaluateSearchExpression(row, parsed.expression);
  const candidates: SearchHighlightCandidate[] = evaluation.highlightAtoms
    .filter((atom): atom is Extract<SearchAtom, { kind: 'text' | 'sender' }> => atom.kind !== 'mediaType')
    .map((atom) =>
      atom.kind === 'sender'
        ? { term: atom.term, fields: ['senderName', 'senderUid'] as SearchHighlightField[] }
        : { term: atom.term, fields: ['content', 'senderName', 'senderUid'] as SearchHighlightField[] },
    );
  const highlights: SearchHighlight[] = [];
  const seen: Set<string> = new Set<string>();
  for (const candidate of candidates) {
    for (const field of candidate.fields) {
      for (const match of allOccurrences(stringField(row, field), candidate.term)) {
        const key: string = `${field}\0${match.start}\0${match.end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        highlights.push({ field, ...match });
      }
    }
  }
  return highlights.sort(
    (left, right) =>
      left.field.localeCompare(right.field) || left.start - right.start || left.end - right.end,
  );
}

function buildSnippet(content: string, highlights: SearchHighlight[]): string | null {
  if (!content) return null;
  const contentHit: SearchHighlight | undefined = highlights.find(
    (highlight) => highlight.field === 'content',
  );
  if (!contentHit) {
    return content.length <= SNIPPET_MAX_LENGTH ? content : `${content.slice(0, SNIPPET_MAX_LENGTH - 1)}…`;
  }
  let start: number = Math.max(0, contentHit.start - SNIPPET_LEADING_CONTEXT);
  let end: number = Math.min(content.length, start + SNIPPET_MAX_LENGTH);
  if (end - start < SNIPPET_MAX_LENGTH) start = Math.max(0, end - SNIPPET_MAX_LENGTH);
  const prefix: string = start > 0 ? '…' : '';
  const suffix: string = end < content.length ? '…' : '';
  return `${prefix}${content.slice(start, end)}${suffix}`;
}

/**
 * Convert the internal SQL score into a stable, structured AI-facing search
 * explanation. Highlights are character offsets into the original field; no
 * HTML is injected into API responses.
 */
export function presentSearchMatch(row: Record<string, unknown>, rawSearch: string): SearchMatchPresentation {
  return presentParsedSearchMatch(row, parseSearchQuery(rawSearch));
}

function presentParsedSearchMatch(
  row: Record<string, unknown>,
  parsed: ParsedSearchQuery,
): SearchMatchPresentation {
  const highlights: SearchHighlight[] = collectHighlights(row, parsed);
  const rawScore: unknown = row._searchScore;
  const score: number =
    typeof rawScore === 'number' && Number.isFinite(rawScore)
      ? Math.round(rawScore * 1_000_000) / 1_000_000
      : 0;
  const rawMode: unknown = row._searchMode;
  const mode: MessageSearchMode = rawMode === 'semantic' || rawMode === 'hybrid' ? rawMode : 'lexical';
  const rawLexicalScore: unknown = row._lexicalScore ?? (mode === 'lexical' ? rawScore : undefined);
  const lexicalScore: number | null =
    typeof rawLexicalScore === 'number' && Number.isFinite(rawLexicalScore)
      ? Math.round(rawLexicalScore * 1_000_000) / 1_000_000
      : null;
  const rawSemanticScore: unknown = row._semanticScore;
  const semanticScore: number | null =
    typeof rawSemanticScore === 'number' && Number.isFinite(rawSemanticScore)
      ? Math.round(rawSemanticScore * 1_000_000) / 1_000_000
      : null;
  return {
    score,
    mode,
    lexicalScore,
    semanticScore,
    snippet: buildSnippet(stringField(row, 'content'), highlights),
    highlights,
  };
}

/** Remove internal search columns and attach metadata only for real searches. */
export function presentSearchRows(
  rows: Array<Record<string, unknown>>,
  rawSearch: string | undefined,
  includeSearchMetadata = true,
): Array<Record<string, unknown>> {
  const parsed: ParsedSearchQuery | undefined =
    includeSearchMetadata && rows.length && rawSearch?.trim() ? parseSearchQuery(rawSearch) : undefined;
  return rows.map((row: Record<string, unknown>): Record<string, unknown> => {
    const {
      _searchScore: _discardedScore,
      _searchMode: _discardedMode,
      _lexicalScore: _discardedLexical,
      _semanticScore: _discardedSemantic,
      ...publicFields
    }: Record<string, unknown> = row;
    const publicRow: Record<string, unknown> = publicFields;
    return parsed ? { ...publicRow, search: presentParsedSearchMatch(row, parsed) } : publicRow;
  });
}
