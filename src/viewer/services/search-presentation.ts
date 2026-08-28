import { parseSearchQuery } from '../../db/utils.js';
import type { MessageSearchMode } from '../../db/types.js';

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

const SNIPPET_MAX_LENGTH = 240;
const SNIPPET_LEADING_CONTEXT = 80;

function stringField(row: Record<string, unknown>, field: SearchHighlightField): string {
  const value = row[field];
  return typeof value === 'string' ? value : '';
}

function allOccurrences(value: string, term: string): Array<{ start: number; end: number; matchedText: string }> {
  if (!value || !term) return [];
  const matches: Array<{ start: number; end: number; matchedText: string }> = [];
  let cursor = 0;
  while (cursor <= value.length - term.length) {
    const start = value.indexOf(term, cursor);
    if (start < 0) break;
    matches.push({ start, end: start + term.length, matchedText: value.slice(start, start + term.length) });
    cursor = start + Math.max(1, term.length);
  }
  return matches;
}

function collectHighlights(row: Record<string, unknown>, rawSearch: string): SearchHighlight[] {
  const parsed = parseSearchQuery(rawSearch);
  const candidates: Array<{ term: string; fields: SearchHighlightField[] }> = [
    ...parsed.positiveTextTerms.map((term) => ({ term, fields: ['content', 'senderName', 'senderUid'] as SearchHighlightField[] })),
    ...parsed.positiveSenderTerms.map((term) => ({ term, fields: ['senderName', 'senderUid'] as SearchHighlightField[] })),
  ];
  const highlights: SearchHighlight[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    for (const field of candidate.fields) {
      for (const match of allOccurrences(stringField(row, field), candidate.term)) {
        const key = `${field}\0${match.start}\0${match.end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        highlights.push({ field, ...match });
      }
    }
  }
  return highlights.sort((left, right) => (
    left.field.localeCompare(right.field) || left.start - right.start || left.end - right.end
  ));
}

function buildSnippet(content: string, highlights: SearchHighlight[]): string | null {
  if (!content) return null;
  const contentHit = highlights.find((highlight) => highlight.field === 'content');
  if (!contentHit) {
    return content.length <= SNIPPET_MAX_LENGTH
      ? content
      : `${content.slice(0, SNIPPET_MAX_LENGTH - 1)}…`;
  }
  let start = Math.max(0, contentHit.start - SNIPPET_LEADING_CONTEXT);
  let end = Math.min(content.length, start + SNIPPET_MAX_LENGTH);
  if (end - start < SNIPPET_MAX_LENGTH) start = Math.max(0, end - SNIPPET_MAX_LENGTH);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < content.length ? '…' : '';
  return `${prefix}${content.slice(start, end)}${suffix}`;
}

/**
 * Convert the internal SQL score into a stable, structured AI-facing search
 * explanation. Highlights are character offsets into the original field; no
 * HTML is injected into API responses.
 */
export function presentSearchMatch(row: Record<string, unknown>, rawSearch: string): SearchMatchPresentation {
  const highlights = collectHighlights(row, rawSearch);
  const rawScore = row._searchScore;
  const score = typeof rawScore === 'number' && Number.isFinite(rawScore)
    ? Math.round(rawScore * 1_000_000) / 1_000_000
    : 0;
  const rawMode = row._searchMode;
  const mode: MessageSearchMode = rawMode === 'semantic' || rawMode === 'hybrid' ? rawMode : 'lexical';
  const rawLexicalScore = row._lexicalScore ?? (mode === 'lexical' ? rawScore : undefined);
  const lexicalScore = typeof rawLexicalScore === 'number' && Number.isFinite(rawLexicalScore)
    ? Math.round(rawLexicalScore * 1_000_000) / 1_000_000
    : null;
  const rawSemanticScore = row._semanticScore;
  const semanticScore = typeof rawSemanticScore === 'number' && Number.isFinite(rawSemanticScore)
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
): Array<Record<string, unknown>> {
  return rows.map((row) => {
    const {
      _searchScore: _discardedScore,
      _searchMode: _discardedMode,
      _lexicalScore: _discardedLexical,
      _semanticScore: _discardedSemantic,
      ...publicRow
    } = row;
    return rawSearch?.trim()
      ? { ...publicRow, search: presentSearchMatch(row, rawSearch) }
      : publicRow;
  });
}
