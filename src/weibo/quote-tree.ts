import type { ApiQuote } from '../types.js';
import { compareMessageId } from '../utils/message-id.js';
import { isMediaQuotePlaceholder } from './quote-parser.js';

export interface QuoteBoundary {
  messageId: string;
  messageTime: number | null;
}

export interface QuoteSource {
  messageId: string;
  messageTime: number | null;
  senderName: string | null;
  /** Stable source identity retained when the display nickname is absent. */
  senderUid?: string | null;
  /** The source's full message content, used to validate persisted links. */
  content: string | null;
  /** The visible reply text when the source itself is a quote envelope. */
  visibleText: string | null;
  /** The source message's own quote tree, when it has one. */
  quote: ApiQuote | null;
}

export interface QuoteResolver {
  findById(messageId: string): Promise<QuoteSource | undefined>;
  findByContent(
    quotedContent: string,
    quotedSender: string | null,
    before: QuoteBoundary,
  ): Promise<QuoteSource | undefined>;
}

export interface QuoteTreeResolution {
  quote: ApiQuote;
  changed: boolean;
  linkedCount: number;
}

export const MAX_QUOTE_TREE_DEPTH = 10 satisfies number;

/**
 * Normalize untrusted persisted quote JSON before recursive consumers inspect
 * it. Unknown fields are discarded; malformed nodes or trees deeper than the
 * parser's safety bound return null. Historical rows predating `nested` treat
 * that missing field as an explicit null.
 */
export function normalizeApiQuote(value: unknown, depth = 0): ApiQuote | null {
  if (depth > MAX_QUOTE_TREE_DEPTH || !value || typeof value !== 'object' || Array.isArray(value))
    return null;
  const candidate = value as Record<string, unknown>;
  const nestedValue: unknown = Object.hasOwn(candidate, 'nested') ? candidate.nested : null;
  if (
    (typeof candidate.sender !== 'string' && candidate.sender !== null) ||
    typeof candidate.text !== 'string' ||
    (nestedValue !== null && normalizeApiQuote(nestedValue, depth + 1) === null)
  ) {
    return null;
  }
  const normalized: ApiQuote = {
    sender: candidate.sender,
    text: candidate.text,
    nested: nestedValue === null ? null : normalizeApiQuote(nestedValue, depth + 1)!,
  };
  if (Object.hasOwn(candidate, 'senderUid')) {
    if (candidate.senderUid !== null && typeof candidate.senderUid !== 'string') return null;
    normalized.senderUid = candidate.senderUid;
  }
  if (Object.hasOwn(candidate, 'quotedContent')) {
    if (typeof candidate.quotedContent !== 'string') return null;
    normalized.quotedContent = candidate.quotedContent;
  }
  if (Object.hasOwn(candidate, 'messageId')) {
    if (candidate.messageId !== null && typeof candidate.messageId !== 'string') return null;
    normalized.messageId = candidate.messageId;
  }
  return normalized;
}

/** Return the visible reply text of a structured quote source. */
export function quoteVisibleText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const text: unknown = (value as { text?: unknown }).text;
  return typeof text === 'string' && text ? text : undefined;
}

/**
 * A source can be stored as a full quote envelope while Weibo displays only
 * the envelope's reply text when it is quoted again. Keep both forms in the
 * reverse-link candidate set.
 */
export function quoteSourceTexts(content: string | null, quote: unknown): string[] {
  const values: string[] = [content, quoteVisibleText(quote)].filter((value): value is string =>
    Boolean(value),
  );
  return [...new Set(values)];
}

/** True when any quote node needs source validation, linking, or sender fallback. */
export function quoteNeedsResolution(quote: ApiQuote | null | undefined): boolean {
  if (!quote) return false;
  if (quote.quotedContent && isMediaQuotePlaceholder(quote.quotedContent)) {
    return Boolean(quote.messageId) || quoteNeedsResolution(quote.nested);
  }
  if (quote.messageId) return true;
  if (quote.quotedContent && (!quote.messageId || !quote.sender)) {
    return true;
  }
  return quoteNeedsResolution(quote.nested);
}

export function quoteSourcePrecedes(source: QuoteSource, boundary: QuoteBoundary): boolean {
  if (source.messageId === boundary.messageId) return false;
  if (boundary.messageTime === null) {
    return compareMessageId(source.messageId, boundary.messageId) < 0;
  }
  const sourceTime: number = source.messageTime ?? 0;
  return (
    sourceTime < boundary.messageTime ||
    (sourceTime === boundary.messageTime && compareMessageId(source.messageId, boundary.messageId) < 0)
  );
}

function quoteTextMatches(quotedContent: string, candidates: Iterable<string>): boolean {
  const values: string[] = [...candidates];
  if (quotedContent.endsWith('…')) {
    const prefix: string = quotedContent.slice(0, -1);
    if (!prefix) return false;
    return values.some((candidate) => candidate.startsWith(prefix));
  }
  return values.includes(quotedContent);
}

export function quoteSourceMatchesContent(source: QuoteSource, quotedContent: string): boolean {
  const candidates: string[] = [source.content, source.visibleText].filter((value): value is string =>
    Boolean(value),
  );
  return quoteTextMatches(quotedContent, candidates);
}

/**
 * Persisted quote IDs are a cache, not an authoritative relationship. Verify
 * the source still contains the quoted text before trusting it. The sender is
 * intentionally not a hard requirement: Weibo can retain a historical display
 * name in a quote after the source user renames themselves.
 */
function sourceMatchesNode(source: QuoteSource, node: ApiQuote): boolean {
  // Older rows may have a linked ID but no quotedContent field. There is no
  // deterministic text available to validate in that shape, so preserve the
  // live, chronologically valid link rather than deleting it on recrawl.
  if (!node.quotedContent) return true;
  return quoteSourceMatchesContent(source, node.quotedContent);
}

/**
 * A reply can carry only the visible text of a quoted source. When that source
 * is itself a reply, graft its quote envelope onto the visible-text node so
 * the complete conversation chain remains available to every consumer.
 *
 * The current node wins for fields observed directly in the new envelope.
 * `quotedContent` from the inherited node is authoritative because the
 * current node's value may have described only the source's visible text
 * before this merge.
 */
function mergeSourceQuote(
  current: ApiQuote | null,
  inherited: ApiQuote,
  depth: number,
): { quote: ApiQuote | null; linkedCount: number } {
  if (depth > MAX_QUOTE_TREE_DEPTH) return { quote: current, linkedCount: 0 };

  let nested: ApiQuote | null = current?.nested ?? null;
  let linkedCount: number = 0;
  if (depth < MAX_QUOTE_TREE_DEPTH && inherited.nested) {
    const nestedMerge: ReturnType<typeof mergeSourceQuote> = mergeSourceQuote(
      current?.nested ?? null,
      inherited.nested,
      depth + 1,
    );
    nested = nestedMerge.quote;
    linkedCount += nestedMerge.linkedCount;
  }

  const merged: ApiQuote = {
    sender: current?.sender || inherited.sender || null,
    text: current?.text ?? inherited.text,
    nested,
  };
  const quotedContent: string | undefined = inherited.quotedContent ?? current?.quotedContent;
  if (quotedContent !== undefined) merged.quotedContent = quotedContent;
  const messageId: string | null | undefined = current?.messageId || inherited.messageId;
  if (messageId !== undefined) {
    merged.messageId = messageId;
    if (!current?.messageId && inherited.messageId) linkedCount += 1;
  }
  const senderUid: string | null | undefined = current?.senderUid ?? inherited.senderUid;
  if (senderUid !== undefined) merged.senderUid = senderUid;
  return { quote: merged, linkedCount };
}

function quoteJson(value: ApiQuote | null): string {
  return JSON.stringify(normalizeApiQuote(value));
}

/** True when a quote tree contains a content match for a newly inserted source. */
export function quoteTreeMatchesTexts(
  quote: ApiQuote | null | undefined,
  sourceTexts: ReadonlySet<string>,
): boolean {
  if (!quote) return false;
  if (quote.quotedContent && !isMediaQuotePlaceholder(quote.quotedContent)) {
    if (quoteTextMatches(quote.quotedContent, sourceTexts)) return true;
  }
  return quoteTreeMatchesTexts(quote.nested, sourceTexts);
}

/**
 * Resolve every level of a quote tree. A child quote is bounded by the source
 * resolved for its parent, so repeated text cannot jump over the direct source
 * into a later message.
 */
export async function resolveQuoteTree(
  root: ApiQuote,
  outerBoundary: QuoteBoundary,
  resolver: QuoteResolver,
): Promise<QuoteTreeResolution> {
  async function visit(
    node: ApiQuote,
    before: QuoteBoundary,
    depth: number,
    resolvingSourceIds: ReadonlySet<string>,
  ): Promise<QuoteTreeResolution> {
    let source: QuoteSource | undefined;
    let changed: boolean = false;
    let linkedCount: number = 0;
    let resolvedNode: ApiQuote = node;
    if (node.quotedContent && isMediaQuotePlaceholder(node.quotedContent)) {
      if (node.messageId) {
        const { messageId: _staleMessageId, ...withoutMessageId }: ApiQuote = node;
        resolvedNode = withoutMessageId;
        changed = true;
      }
    } else if (node.messageId) {
      source = await resolver.findById(node.messageId);
      if (source && quoteSourcePrecedes(source, before) && sourceMatchesNode(source, node)) {
        // Re-run the canonical content/sender matcher for linked rows too.
        // This repairs an ID that points at an older duplicate even when both
        // duplicate messages have the same sender name.
        if (node.quotedContent && !isMediaQuotePlaceholder(node.quotedContent)) {
          const preferred: QuoteSource | undefined = await resolver.findByContent(
            node.quotedContent,
            node.sender ?? null,
            before,
          );
          if (preferred && preferred.messageId !== source.messageId) {
            source = preferred;
            const { messageId: _staleMessageId, ...withoutMessageId }: ApiQuote = resolvedNode;
            resolvedNode = withoutMessageId;
            changed = true;
          }
        }
      } else {
        source = undefined;
      }
      if (!source) {
        const { messageId: _staleMessageId, ...withoutMessageId }: ApiQuote = resolvedNode;
        resolvedNode = withoutMessageId;
        changed = true;
      }
    }
    // If a stored ID was stale or pointed at a duplicate, retry using the
    // same bounded content/sender resolver used for an initially unlinked
    // quote. This lets a recrawl repair the arrow target in place.
    if (!source && node.quotedContent && !isMediaQuotePlaceholder(node.quotedContent)) {
      source = await resolver.findByContent(node.quotedContent, node.sender ?? null, before);
    }

    if (source) {
      const next: ApiQuote = { ...resolvedNode };
      if (!next.messageId) {
        next.messageId = source.messageId;
        linkedCount += 1;
        changed = true;
      }
      if (!next.sender && source.senderName) {
        next.sender = source.senderName;
        changed = true;
      }
      // A source can be identifiable by UID even when Weibo omitted its
      // profile payload. Keep that stable identity alongside the optional
      // display name so the viewer can still identify the quoted person.
      if (!next.sender && source.senderUid && next.senderUid !== source.senderUid) {
        next.senderUid = source.senderUid;
        changed = true;
      }
      resolvedNode = next;
    }

    if (resolvedNode.nested && depth < MAX_QUOTE_TREE_DEPTH) {
      const nestedBoundary: QuoteBoundary = source
        ? { messageId: source.messageId, messageTime: source.messageTime }
        : before;
      const nested: QuoteTreeResolution = await visit(
        resolvedNode.nested,
        nestedBoundary,
        depth + 1,
        resolvingSourceIds,
      );
      if (nested.changed) {
        resolvedNode = { ...resolvedNode, nested: nested.quote };
        changed = true;
      }
      linkedCount += nested.linkedCount;
    }

    if (source?.quote && depth < MAX_QUOTE_TREE_DEPTH) {
      let sourceQuote: ApiQuote = source.quote;
      if (!resolvingSourceIds.has(source.messageId)) {
        const nextResolvingSourceIds: Set<string> = new Set(resolvingSourceIds);
        nextResolvingSourceIds.add(source.messageId);
        const sourceResolution: QuoteTreeResolution = await visit(
          source.quote,
          { messageId: source.messageId, messageTime: source.messageTime },
          depth + 1,
          nextResolvingSourceIds,
        );
        sourceQuote = sourceResolution.quote;
        linkedCount += sourceResolution.linkedCount;
      } else {
        sourceQuote = { ...source.quote, nested: null };
      }
      const inherited: ReturnType<typeof mergeSourceQuote> = mergeSourceQuote(
        resolvedNode.nested,
        sourceQuote,
        depth + 1,
      );
      if (quoteJson(inherited.quote) !== quoteJson(resolvedNode.nested)) {
        resolvedNode = { ...resolvedNode, nested: inherited.quote };
        changed = true;
      }
      linkedCount += inherited.linkedCount;
    }

    return { quote: resolvedNode, changed, linkedCount };
  }

  return visit(root, outerBoundary, 0, new Set());
}
