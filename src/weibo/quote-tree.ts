import type { ApiQuote } from '../types.js';
import { isMediaQuotePlaceholder } from './quote-parser.js';

export interface QuoteBoundary {
  messageId: string;
  messageTime: number | null;
}

export interface QuoteSource {
  messageId: string;
  messageTime: number | null;
  senderName: string | null;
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

/** Return the visible reply text of a structured quote source. */
export function quoteVisibleText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const text = (value as { text?: unknown }).text;
  return typeof text === 'string' && text ? text : undefined;
}

/**
 * A source can be stored as a full quote envelope while Weibo displays only
 * the envelope's reply text when it is quoted again. Keep both forms in the
 * reverse-link candidate set.
 */
export function quoteSourceTexts(content: string | null, quote: unknown): string[] {
  const values = [content, quoteVisibleText(quote)].filter((value): value is string => Boolean(value));
  return [...new Set(values)];
}

/** True when any quote node still has a deterministic source/name to resolve. */
export function quoteNeedsResolution(quote: ApiQuote | null | undefined): boolean {
  if (!quote) return false;
  if (
    quote.quotedContent
    && !isMediaQuotePlaceholder(quote.quotedContent)
    && (!quote.messageId || !quote.sender)
  ) {
    return true;
  }
  return quoteNeedsResolution(quote.nested);
}

/** True when a quote tree contains a content match for a newly inserted source. */
export function quoteTreeMatchesTexts(
  quote: ApiQuote | null | undefined,
  sourceTexts: ReadonlySet<string>,
): boolean {
  if (!quote) return false;
  if (quote.quotedContent && !isMediaQuotePlaceholder(quote.quotedContent)) {
    const prefix = quote.quotedContent.endsWith('…') ? quote.quotedContent.slice(0, -1) : null;
    if (sourceTexts.has(quote.quotedContent)) return true;
    if (prefix !== null && [...sourceTexts].some((text) => text.startsWith(prefix))) return true;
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
  ): Promise<QuoteTreeResolution> {
    let source: QuoteSource | undefined;
    if (node.messageId) {
      source = await resolver.findById(node.messageId);
    } else if (
      node.quotedContent
      && !isMediaQuotePlaceholder(node.quotedContent)
    ) {
      source = await resolver.findByContent(node.quotedContent, node.sender ?? null, before);
    }

    let changed = false;
    let linkedCount = 0;
    let resolvedNode = node;
    if (source) {
      const next: ApiQuote = { ...node };
      if (!next.messageId) {
        next.messageId = source.messageId;
        linkedCount += 1;
        changed = true;
      }
      if (!next.sender && source.senderName) {
        next.sender = source.senderName;
        changed = true;
      }
      resolvedNode = next;
    }

    if (resolvedNode.nested) {
      const nestedBoundary = source
        ? { messageId: source.messageId, messageTime: source.messageTime }
        : before;
      const nested = await visit(resolvedNode.nested, nestedBoundary);
      if (nested.changed) {
        resolvedNode = { ...resolvedNode, nested: nested.quote };
        changed = true;
      }
      linkedCount += nested.linkedCount;
    }

    return { quote: resolvedNode, changed, linkedCount };
  }

  return visit(root, outerBoundary);
}
