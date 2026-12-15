<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { copyToClipboard } from '../../utils/clipboard';

const props = withDefaults(
  defineProps<{
    content: string;
    effort?: string | null;
    isStreaming?: boolean;
    isThinking?: boolean;
    durationMs?: number | null;
    defaultExpanded?: boolean;
    partial?: boolean;
  }>(),
  {
    effort: null,
    isStreaming: false,
    isThinking: false,
    durationMs: null,
    defaultExpanded: false,
    partial: false,
  },
);

const KNOWN_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'max']);

type ThinkingInlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string };

type ThinkingBlock =
  | { kind: 'step'; level: number; tokens: ThinkingInlineToken[] }
  | { kind: 'ul'; items: ThinkingInlineToken[][] }
  | { kind: 'ol'; items: ThinkingInlineToken[][] }
  | { kind: 'paragraph'; tokens: ThinkingInlineToken[] };

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g;
const HEADING_RE = /^(#{2,4})\s+(.+)$/;
const UL_RE = /^[-*•]\s+(.+)$/;
const OL_RE = /^\d+[.)]\s+(.+)$/;

function parseInline(text: string): ThinkingInlineToken[] {
  const tokens: ThinkingInlineToken[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      tokens.push({ kind: 'text', text: text.slice(cursor, start) });
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    } else if (raw.startsWith('**') && raw.endsWith('**') && raw.length >= 4) {
      tokens.push({ kind: 'bold', text: raw.slice(2, -2) });
    } else {
      tokens.push({ kind: 'text', text: raw });
    }
    cursor = start + raw.length;
  }
  if (cursor < text.length) {
    tokens.push({ kind: 'text', text: text.slice(cursor) });
  }
  return tokens;
}

function parseThinkingBlocks(raw: string): ThinkingBlock[] {
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];
  const lines = normalized.split('\n');
  const blocks: ThinkingBlock[] = [];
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

    if (!trimmed) {
      flushParagraph();
      i += 1;
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      blocks.push({
        kind: 'step',
        level: headingMatch[1]!.length,
        tokens: parseInline(headingMatch[2]!),
      });
      i += 1;
      continue;
    }

    if (UL_RE.test(trimmed)) {
      flushParagraph();
      const items: ThinkingInlineToken[][] = [];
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
      const items: ThinkingInlineToken[][] = [];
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

const userToggled = ref<boolean>(false);
const expanded = ref<boolean>(Boolean(props.defaultExpanded || props.isThinking));

const scrollContainerRef = ref<HTMLElement | null>(null);
const autoScrollPaused = ref<boolean>(false);

const liveStartedAt = ref<number | null>(null);
const liveElapsedMs = ref<number>(0);
const frozenDurationMs = ref<number | null>(null);
let tickTimer: ReturnType<typeof setInterval> | null = null;

const copied = ref<boolean>(false);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

function startTicker(): void {
  stopTicker();
  const baseMs = typeof props.durationMs === 'number' && props.durationMs > 0 ? props.durationMs : 0;
  liveStartedAt.value = Date.now() - baseMs;
  liveElapsedMs.value = baseMs;
  tickTimer = setInterval(() => {
    if (liveStartedAt.value !== null) {
      liveElapsedMs.value = Math.max(0, Date.now() - liveStartedAt.value);
    }
  }, 100);
}

function stopTicker(): void {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  liveStartedAt.value = null;
}

onMounted(() => {
  if (props.isThinking) {
    startTicker();
  }
});

watch(
  () => props.isThinking,
  (next, prev) => {
    if (next) {
      autoScrollPaused.value = false;
      startTicker();
      if (!userToggled.value) {
        expanded.value = true;
      }
    } else if (prev === true && !next) {
      const captured =
        typeof props.durationMs === 'number' && props.durationMs >= 100
          ? props.durationMs
          : liveElapsedMs.value >= 100
            ? liveElapsedMs.value
            : null;
      if (captured !== null) frozenDurationMs.value = captured;
      stopTicker();
      if (!userToggled.value) {
        expanded.value = false;
      }
    }
  },
);

watch(
  () => props.defaultExpanded,
  (next) => {
    if (!userToggled.value) {
      expanded.value = next;
    }
  },
);

function onToggle(): void {
  userToggled.value = true;
  expanded.value = !expanded.value;
}

function onBodyScroll(): void {
  const el = scrollContainerRef.value;
  if (!el) return;
  const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  autoScrollPaused.value = distanceFromBottom > 24;
}

watch(
  [() => props.content, expanded],
  () => {
    if (!expanded.value || !props.isStreaming || autoScrollPaused.value) return;
    void nextTick(() => {
      const el = scrollContainerRef.value;
      if (!el || autoScrollPaused.value) return;
      el.scrollTop = el.scrollHeight;
    });
  },
  { flush: 'post' },
);

async function onCopyThinking(): Promise<void> {
  const text = props.content.trim();
  if (!text) return;
  try {
    await copyToClipboard(text);
    copied.value = true;
    if (copiedTimer !== null) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copied.value = false;
      copiedTimer = null;
    }, 1800);
  } catch {
    // ignore clipboard errors when blocked by browser permissions
  }
}

const displayDurationSeconds = computed<string | null>(() => {
  const ms = props.isThinking
    ? Math.max(props.durationMs ?? 0, liveElapsedMs.value)
    : typeof props.durationMs === 'number' && Number.isFinite(props.durationMs) && props.durationMs >= 100
      ? props.durationMs
      : frozenDurationMs.value;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 100) return null;
  return (ms / 1000).toFixed(1);
});

const charCount = computed<string>(() => {
  const len = props.content.trim().length;
  if (len >= 1000) return `${(len / 1000).toFixed(1)}k`;
  return String(len);
});

const hasContent = computed<boolean>(() => props.content.trim().length > 0);

const effortInfo = computed<{ i18nKey: string | null; raw: string | null }>(() => {
  if (!props.effort || props.effort === 'off') return { i18nKey: null, raw: null };
  if (KNOWN_EFFORTS.has(props.effort)) {
    return { i18nKey: `viewer.ai.efforts.${props.effort}`, raw: null };
  }
  return { i18nKey: null, raw: props.effort };
});

const blocks = computed<ThinkingBlock[]>(() => parseThinkingBlocks(props.content));

const previewSnippet = computed<string>(() => {
  const trimmed = props.content.trim();
  if (!trimmed) return '';
  const cleaned = trimmed
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(/^#{1,4}\s+/, '')
        .replace(/^[-*•]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1'),
    )
    .filter(Boolean)
    .join(' · ');
  return cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned;
});

onBeforeUnmount(() => {
  stopTicker();
  if (copiedTimer !== null) clearTimeout(copiedTimer);
});
</script>

<template>
  <section
    class="thinking-trace-card"
    :class="{
      'is-thinking': isThinking,
      'is-streaming': isStreaming,
      'is-expanded': expanded,
      'is-partial': partial,
    }"
    :aria-label="$t('viewer.ai.thoughtSectionLabel')"
  >
    <div class="thinking-trace-head">
      <button
        type="button"
        class="thinking-trace-toggle"
        :aria-expanded="expanded"
        @click="onToggle"
      >
        <span class="thinking-trace-icon" :class="{ pulsing: isThinking }" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
            <path
              d="M8 1.75a4.5 4.5 0 0 0-2.6 8.17c.35.25.6.64.6 1.08v.5a.75.75 0 0 0 .75.75h2.5a.75.75 0 0 0 .75-.75V11c0-.44.25-.83.6-1.08A4.5 4.5 0 0 0 8 1.75Z"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linejoin="round"
            />
            <path d="M6.25 14h3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
          </svg>
        </span>

        <span class="thinking-trace-title" :class="{ shimmer: isThinking }">
          <template v-if="isThinking">
            {{
              displayDurationSeconds
                ? $t('viewer.ai.thinkingLiveWithDuration', { seconds: displayDurationSeconds })
                : $t('viewer.ai.thinkingLiveTitle')
            }}
          </template>
          <template v-else>
            {{
              displayDurationSeconds
                ? $t('viewer.ai.thoughtCompletedWithDuration', { seconds: displayDurationSeconds })
                : $t('viewer.ai.thoughtCompleted')
            }}
          </template>
        </span>

        <span v-if="effortInfo.i18nKey || effortInfo.raw" class="thinking-trace-effort">
          {{ effortInfo.i18nKey ? $t(effortInfo.i18nKey) : effortInfo.raw }}
        </span>

        <span v-if="partial" class="thinking-trace-partial">
          {{ $t('viewer.ai.thoughtPartialBadge') }}
        </span>

        <span v-if="hasContent && (!displayDurationSeconds || expanded)" class="thinking-trace-chars">
          {{ $t('viewer.ai.thoughtChars', { count: charCount }) }}
        </span>

        <span class="thinking-trace-chevron" :class="{ open: expanded }" aria-hidden="true">
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none">
            <path
              d="M3 4.5 6 7.5 9 4.5"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
      </button>

      <button
        v-if="hasContent"
        type="button"
        class="thinking-copy-btn"
        data-testid="thinking-copy-btn"
        :title="$t('viewer.ai.copyThinking')"
        @click.stop="onCopyThinking"
      >
        {{ copied ? `✓ ${$t('viewer.ai.copied')}` : $t('viewer.ai.copyThinking') }}
      </button>
    </div>

    <div
      v-if="!expanded && previewSnippet"
      class="thinking-trace-preview"
      @click="onToggle"
    >
      {{ previewSnippet }}
    </div>

    <div v-if="expanded" class="thinking-trace-body">
      <div
        ref="scrollContainerRef"
        class="thinking-trace-content"
        :class="{ 'is-streaming': isStreaming }"
        @scroll="onBodyScroll"
      >
        <div class="thinking-rail">
          <template v-if="blocks.length > 0">
            <template v-for="(block, bIndex) in blocks" :key="bIndex">
              <div v-if="block.kind === 'step'" class="thinking-step-pill" :class="`level-${block.level}`">
                <span class="thinking-step-dot" aria-hidden="true" />
                <span class="thinking-step-text">
                  <template v-for="(token, tIndex) in block.tokens" :key="tIndex">
                    <code v-if="token.kind === 'code'" class="thinking-inline-code">{{ token.text }}</code>
                    <strong v-else-if="token.kind === 'bold'">{{ token.text }}</strong>
                    <template v-else>{{ token.text }}</template>
                  </template>
                </span>
              </div>

              <ul v-else-if="block.kind === 'ul'" class="thinking-list">
                <li v-for="(itemTokens, iIndex) in block.items" :key="iIndex">
                  <template v-for="(token, tIndex) in itemTokens" :key="tIndex">
                    <code v-if="token.kind === 'code'" class="thinking-inline-code">{{ token.text }}</code>
                    <strong v-else-if="token.kind === 'bold'">{{ token.text }}</strong>
                    <template v-else>{{ token.text }}</template>
                  </template>
                </li>
              </ul>

              <ol v-else-if="block.kind === 'ol'" class="thinking-list thinking-ol">
                <li v-for="(itemTokens, iIndex) in block.items" :key="iIndex">
                  <template v-for="(token, tIndex) in itemTokens" :key="tIndex">
                    <code v-if="token.kind === 'code'" class="thinking-inline-code">{{ token.text }}</code>
                    <strong v-else-if="token.kind === 'bold'">{{ token.text }}</strong>
                    <template v-else>{{ token.text }}</template>
                  </template>
                </li>
              </ol>

              <p v-else class="thinking-p">
                <template v-for="(token, tIndex) in block.tokens" :key="tIndex">
                  <code v-if="token.kind === 'code'" class="thinking-inline-code">{{ token.text }}</code>
                  <strong v-else-if="token.kind === 'bold'">{{ token.text }}</strong>
                  <template v-else>{{ token.text }}</template>
                </template>
                <span
                  v-if="isThinking && bIndex === blocks.length - 1"
                  class="thinking-cursor"
                  aria-hidden="true"
                />
              </p>
            </template>
            <span
              v-if="isThinking && blocks[blocks.length - 1]?.kind !== 'paragraph'"
              class="thinking-cursor"
              aria-hidden="true"
            />
          </template>
          <p v-else-if="isThinking" class="thinking-p thinking-waiting">
            {{ $t('viewer.ai.thinkingWaitingContent') }}
            <span class="thinking-cursor" aria-hidden="true" />
          </p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.thinking-trace-card {
  margin-top: 8px;
  min-width: 0;
  max-width: 100%;
  border: 1px solid color-mix(in srgb, var(--color-semantic) 22%, var(--color-line));
  border-radius: 9px;
  background: color-mix(in srgb, var(--color-semantic) 4%, var(--color-surface-subtle));
  overflow: hidden;
  transition: border-color 160ms ease, background 160ms ease;
}

.thinking-trace-card.is-thinking {
  border-color: color-mix(in srgb, var(--color-semantic) 40%, var(--color-line));
  background: color-mix(in srgb, var(--color-semantic) 6%, var(--color-surface-subtle));
}

.thinking-trace-card.is-partial {
  border-color: color-mix(in srgb, var(--color-warn) 38%, var(--color-line));
}

.thinking-trace-head {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding-right: 6px;
}

.thinking-trace-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  border: 0;
  padding: 7px 6px 7px 10px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  transition:
    background 140ms ease,
    color 140ms ease;
}

.thinking-trace-toggle:hover {
  background: color-mix(in srgb, var(--color-semantic) 7%, transparent);
  color: var(--color-ink);
}

.thinking-trace-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--color-semantic);
}

.thinking-trace-icon.pulsing {
  animation: thinking-icon-pulse 1.5s ease-in-out infinite;
}

@keyframes thinking-icon-pulse {
  0%,
  100% {
    opacity: 0.55;
    transform: scale(0.94);
  }
  50% {
    opacity: 1;
    transform: scale(1.08);
  }
}

.thinking-trace-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 550;
  color: var(--color-ink);
  font-variant-numeric: tabular-nums;
}

.thinking-trace-title.shimmer {
  background: linear-gradient(
    90deg,
    var(--color-ink) 0%,
    var(--color-semantic) 45%,
    var(--color-ink) 90%
  );
  background-size: 220% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: thinking-shimmer 2.1s linear infinite;
}

@keyframes thinking-shimmer {
  0% {
    background-position: 110% 0;
  }
  100% {
    background-position: -110% 0;
  }
}

.thinking-trace-effort {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
  font-size: 10px;
  font-weight: 600;
}

.thinking-trace-partial {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-warn) 16%, transparent);
  color: var(--color-warn);
  font-size: 10px;
  font-weight: 600;
}

.thinking-trace-chars {
  flex-shrink: 0;
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
}

.thinking-trace-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--color-muted);
  transition: transform 160ms ease;
}

.thinking-trace-chevron.open {
  transform: rotate(180deg);
}

.thinking-copy-btn {
  flex-shrink: 0;
  border: 1px solid var(--color-line);
  border-radius: 5px;
  padding: 2px 7px;
  background: var(--color-panel);
  color: var(--color-muted);
  font-size: 10px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition:
    border-color 140ms ease,
    color 140ms ease;
}

.thinking-copy-btn:hover {
  border-color: var(--color-semantic);
  color: var(--color-semantic);
}

.thinking-trace-preview {
  min-width: 0;
  max-width: 100%;
  padding: 0 12px 7px 29px;
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  opacity: 0.85;
}

.thinking-trace-preview:hover {
  opacity: 1;
}

.thinking-trace-body {
  border-top: 1px solid color-mix(in srgb, var(--color-semantic) 16%, var(--color-line));
  padding: 8px 10px 10px;
}

.thinking-trace-content {
  max-height: 22rem;
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 4px;
}

.thinking-trace-content.is-streaming {
  max-height: 280px;
}

.thinking-rail {
  display: flex;
  flex-direction: column;
  gap: 6px;
  border-left: 2px solid color-mix(in srgb, var(--color-semantic) 44%, var(--color-line));
  padding-left: 10px;
  color: var(--color-muted);
  font-size: 11.5px;
  line-height: 1.62;
  overflow-wrap: anywhere;
}

.thinking-step-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  margin-top: 3px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--color-semantic) 24%, var(--color-line));
  background: color-mix(in srgb, var(--color-semantic) 9%, var(--color-panel));
  color: var(--color-ink);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.4;
}

.thinking-step-pill:first-child {
  margin-top: 0;
}

.thinking-step-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--color-semantic);
  flex-shrink: 0;
}

.thinking-p {
  margin: 0;
  white-space: pre-wrap;
}

.thinking-waiting {
  font-style: italic;
  opacity: 0.8;
}

.thinking-list {
  margin: 0;
  padding-left: 17px;
  list-style-type: disc;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.thinking-ol {
  list-style-type: decimal;
}

.thinking-list li {
  white-space: pre-wrap;
}

.thinking-inline-code {
  padding: 0 4px;
  border-radius: 3px;
  border: 1px solid var(--color-line);
  background: var(--color-panel);
  color: var(--color-ink);
  font-family: var(--font-family-mono);
  font-size: 0.9em;
}

.thinking-cursor {
  display: inline-block;
  width: 6px;
  height: 12px;
  margin-left: 3px;
  vertical-align: -2px;
  border-radius: 1px;
  background: var(--color-semantic);
  animation: thinking-cursor-blink 1s steps(2, start) infinite;
}

@keyframes thinking-cursor-blink {
  0%,
  50% {
    opacity: 1;
  }
  51%,
  100% {
    opacity: 0.15;
  }
}

@media (prefers-reduced-motion: reduce) {
  .thinking-trace-icon.pulsing,
  .thinking-trace-title.shimmer,
  .thinking-cursor {
    animation: none;
  }
  .thinking-trace-title.shimmer {
    background: none;
    color: var(--color-ink);
  }
}
</style>
