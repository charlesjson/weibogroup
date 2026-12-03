export interface MessageReferenceSegment {
  text: string;
  messageId?: string;
}

const CITATION_PATTERN: RegExp = /\[([0-9]+(?:[，,\s|｜]+[0-9]+)*)\]/gu;
const CITATION_ID_PATTERN: RegExp = /[0-9]+/gu;

function appendText(segments: MessageReferenceSegment[], text: string): void {
  if (!text) return;
  const previous: MessageReferenceSegment | undefined = segments.at(-1);
  if (previous && previous.messageId === undefined) previous.text += text;
  else segments.push({ text });
}

export function messageReferenceSegments(content: string): MessageReferenceSegment[] {
  const segments: MessageReferenceSegment[] = [];
  let cursor: number = 0;
  for (const citation of content.matchAll(CITATION_PATTERN)) {
    const full: string = citation[0];
    const body: string = citation[1] ?? '';
    const start: number = citation.index;
    appendText(segments, content.slice(cursor, start));
    const ids: RegExpExecArray[] = [...body.matchAll(CITATION_ID_PATTERN)];
    if (ids.length === 1) {
      segments.push({ text: full, messageId: ids[0]![0] });
    } else {
      appendText(segments, '[');
      let bodyCursor: number = 0;
      for (const id of ids) {
        appendText(segments, body.slice(bodyCursor, id.index));
        segments.push({ text: id[0], messageId: id[0] });
        bodyCursor = id.index + id[0].length;
      }
      appendText(segments, body.slice(bodyCursor) + ']');
    }
    cursor = start + full.length;
  }
  appendText(segments, content.slice(cursor));
  return segments;
}

/**
 * Render numeric citations as Markdown links: `[123]` becomes `[[123]](href)`,
 * keeping the bracket group so rendered citations stay visually separated.
 * Grouped citations such as `[123, 456]` keep one outer bracket pair with a
 * link per id. The href is produced by the caller so exports can pick their
 * own base URL.
 */
export function renderMessageReferencesMarkdown(
  content: string,
  buildHref: (messageId: string) => string,
): string {
  let out: string = '';
  let cursor: number = 0;
  for (const citation of content.matchAll(CITATION_PATTERN)) {
    const full: string = citation[0];
    const body: string = citation[1] ?? '';
    const start: number = citation.index ?? 0;
    out += content.slice(cursor, start);
    const ids: RegExpExecArray[] = [...body.matchAll(CITATION_ID_PATTERN)];
    if (ids.length === 1) {
      const id: string = ids[0]![0];
      out += `[[${id}]](${buildHref(id)})`;
    } else if (ids.length > 0) {
      out += '[';
      let bodyCursor: number = 0;
      for (const id of ids) {
        out += body.slice(bodyCursor, id.index);
        out += `[${id[0]}](${buildHref(id[0])})`;
        bodyCursor = id.index + id[0].length;
      }
      out += `${body.slice(bodyCursor)}]`;
    } else {
      out += full;
    }
    cursor = start + full.length;
  }
  out += content.slice(cursor);
  return out;
}
