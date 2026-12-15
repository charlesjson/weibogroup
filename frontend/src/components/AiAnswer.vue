<script setup lang="ts">
import { computed, type ComputedRef } from 'vue';
import { buildMessageUrl } from '../composables/useUrlState';
import { messageReferenceSegments, type MessageReferenceSegment } from '../utils/message-links';

const props = defineProps<{
  content: string;
  accountId: string;
  groupId: string;
}>();

type InlineToken =
  | { kind: 'text'; segments: MessageReferenceSegment[] }
  | { kind: 'bold'; segments: MessageReferenceSegment[] }
  | { kind: 'code'; text: string };

type AnswerBlock =
  | { kind: 'heading'; level: number; tokens: InlineToken[] }
  | { kind: 'paragraph'; tokens: InlineToken[] }
  | { kind: 'ul'; items: InlineToken[][] }
  | { kind: 'ol'; items: InlineToken[][] }
  | { kind: 'code'; lang: string; text: string };

const INLINE_PATTERN = /(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g;

function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      tokens.push({ kind: 'text', segments: messageReferenceSegments(text.slice(cursor, start)) });
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    } else if (raw.startsWith('**') && raw.endsWith('**') && raw.length >= 4) {
      tokens.push({ kind: 'bold', segments: messageReferenceSegments(raw.slice(2, -2)) });
    } else {
      tokens.push({ kind: 'text', segments: messageReferenceSegments(raw) });
    }
    cursor = start + raw.length;
  }
  if (cursor < text.length) {
    tokens.push({ kind: 'text', segments: messageReferenceSegments(text.slice(cursor)) });
  }
  return tokens;
}

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const UL_RE = /^[-*•]\s+(.+)$/;
const OL_RE = /^\d+[.)]\s+(.+)$/;
const FENCE_RE = /^```([a-zA-Z0-9_-]*)\s*$/;

function parseBlocks(content: string): AnswerBlock[] {
  const normalized = content.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: AnswerBlock[] = [];
  let paragraphLines: string[] = [];

  function flushParagraph(): void {
    if (paragraphLines.length === 0) return;
    blocks.push({ kind: 'paragraph', tokens: parseInline(paragraphLines.join('\n')) });
    paragraphLines = [];
  }

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      flushParagraph();
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_RE.test((lines[i] ?? '').trim())) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      i += 1;
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      blocks.push({
        kind: 'heading',
        level: headingMatch[1]!.length,
        tokens: parseInline(headingMatch[2]!),
      });
      i += 1;
      continue;
    }

    if (UL_RE.test(trimmed)) {
      flushParagraph();
      const items: InlineToken[][] = [];
      while (i < lines.length) {
        const ulMatch = UL_RE.exec((lines[i] ?? '').trim());
        if (!ulMatch) break;
        items.push(parseInline(ulMatch[1]!));
        i += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    if (OL_RE.test(trimmed)) {
      flushParagraph();
      const items: InlineToken[][] = [];
      while (i < lines.length) {
        const olMatch = OL_RE.exec((lines[i] ?? '').trim());
        if (!olMatch) break;
        items.push(parseInline(olMatch[1]!));
        i += 1;
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }

    paragraphLines.push(line);
    i += 1;
  }

  flushParagraph();
  return blocks;
}

const blocks: ComputedRef<AnswerBlock[]> = computed(() => parseBlocks(props.content));

function href(messageId: string): string {
  return buildMessageUrl(props.accountId, props.groupId, messageId);
}
</script>

<template>
  <div class="ai-answer-text">
    <template v-for="(block, bIndex) in blocks" :key="bIndex">
      <h4 v-if="block.kind === 'heading'" class="ai-answer-heading" :class="`level-${block.level}`">
        <template v-for="(token, tIndex) in block.tokens" :key="tIndex">
          <code v-if="token.kind === 'code'" class="ai-inline-code">{{ token.text }}</code>
          <strong v-else-if="token.kind === 'bold'">
            <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
              <a
                v-if="segment.messageId"
                class="ai-message-link"
                :href="href(segment.messageId)"
                :title="`消息 ${segment.messageId}`"
                >{{ segment.text }}</a
              ><template v-else>{{ segment.text }}</template>
            </template>
          </strong>
          <template v-else>
            <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
              <a
                v-if="segment.messageId"
                class="ai-message-link"
                :href="href(segment.messageId)"
                :title="`消息 ${segment.messageId}`"
                >{{ segment.text }}</a
              ><template v-else>{{ segment.text }}</template>
            </template>
          </template>
        </template>
      </h4>

      <pre v-else-if="block.kind === 'code'" class="ai-code-block"><code>{{ block.text }}</code></pre>

      <ul v-else-if="block.kind === 'ul'" class="ai-answer-list">
        <li v-for="(itemTokens, itemIndex) in block.items" :key="itemIndex">
          <template v-for="(token, tIndex) in itemTokens" :key="tIndex">
            <code v-if="token.kind === 'code'" class="ai-inline-code">{{ token.text }}</code>
            <strong v-else-if="token.kind === 'bold'">
              <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
                <a
                  v-if="segment.messageId"
                  class="ai-message-link"
                  :href="href(segment.messageId)"
                  :title="`消息 ${segment.messageId}`"
                  >{{ segment.text }}</a
                ><template v-else>{{ segment.text }}</template>
              </template>
            </strong>
            <template v-else>
              <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
                <a
                  v-if="segment.messageId"
                  class="ai-message-link"
                  :href="href(segment.messageId)"
                  :title="`消息 ${segment.messageId}`"
                  >{{ segment.text }}</a
                ><template v-else>{{ segment.text }}</template>
              </template>
            </template>
          </template>
        </li>
      </ul>

      <ol v-else-if="block.kind === 'ol'" class="ai-answer-list ai-answer-ol">
        <li v-for="(itemTokens, itemIndex) in block.items" :key="itemIndex">
          <template v-for="(token, tIndex) in itemTokens" :key="tIndex">
            <code v-if="token.kind === 'code'" class="ai-inline-code">{{ token.text }}</code>
            <strong v-else-if="token.kind === 'bold'">
              <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
                <a
                  v-if="segment.messageId"
                  class="ai-message-link"
                  :href="href(segment.messageId)"
                  :title="`消息 ${segment.messageId}`"
                  >{{ segment.text }}</a
                ><template v-else>{{ segment.text }}</template>
              </template>
            </strong>
            <template v-else>
              <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
                <a
                  v-if="segment.messageId"
                  class="ai-message-link"
                  :href="href(segment.messageId)"
                  :title="`消息 ${segment.messageId}`"
                  >{{ segment.text }}</a
                ><template v-else>{{ segment.text }}</template>
              </template>
            </template>
          </template>
        </li>
      </ol>

      <p v-else class="ai-answer-p">
        <template v-for="(token, tIndex) in block.tokens" :key="tIndex">
          <code v-if="token.kind === 'code'" class="ai-inline-code">{{ token.text }}</code>
          <strong v-else-if="token.kind === 'bold'">
            <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
              <a
                v-if="segment.messageId"
                class="ai-message-link"
                :href="href(segment.messageId)"
                :title="`消息 ${segment.messageId}`"
                >{{ segment.text }}</a
              ><template v-else>{{ segment.text }}</template>
            </template>
          </strong>
          <template v-else>
            <template v-for="(segment, sIndex) in token.segments" :key="`${sIndex}:${segment.messageId ?? ''}`">
              <a
                v-if="segment.messageId"
                class="ai-message-link"
                :href="href(segment.messageId)"
                :title="`消息 ${segment.messageId}`"
                >{{ segment.text }}</a
              ><template v-else>{{ segment.text }}</template>
            </template>
          </template>
        </template>
      </p>
    </template>
  </div>
</template>

<style scoped>
.ai-answer-text {
  display: flex;
  flex-direction: column;
  gap: 7px;
  overflow-wrap: anywhere;
  white-space: normal;
}

.ai-answer-p {
  margin: 0;
  white-space: pre-wrap;
}

.ai-answer-heading {
  margin: 4px 0 0;
  color: var(--color-ink);
  font-size: 13px;
  font-weight: 700;
  line-height: 1.45;
}

.ai-answer-heading.level-1 {
  font-size: 14px;
}

.ai-answer-list {
  margin: 0;
  padding-left: 20px;
  list-style-type: disc;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ai-answer-ol {
  list-style-type: decimal;
}

.ai-answer-list li {
  white-space: pre-wrap;
}

.ai-inline-code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--color-surface-subtle);
  border: 1px solid var(--color-line);
  font-family: var(--font-family-mono);
  font-size: 0.9em;
}

.ai-code-block {
  margin: 2px 0;
  padding: 9px 11px;
  border-radius: 7px;
  border: 1px solid var(--color-line);
  background: var(--color-surface-subtle);
  overflow-x: auto;
  font-family: var(--font-family-mono);
  font-size: 11.5px;
  line-height: 1.55;
  white-space: pre;
}

.ai-message-link {
  color: var(--color-accent);
  font-family: var(--font-family-mono);
  font-size: 0.92em;
  font-weight: 650;
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}

.ai-message-link:hover {
  text-decoration-thickness: 2px;
}
</style>
