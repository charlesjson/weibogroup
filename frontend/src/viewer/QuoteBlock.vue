<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchGroupMessagesLive } from '../api/messages';
import { localizedError } from '../utils/api';
import type { LiveGroupMessage, Quote, SearchHighlight } from '../types';
import type {
  HighlightedWeiboSegment,
  HighlightTextPart,
  SearchHighlightSource,
} from '../utils/search-highlights';
import {
  highlightWeiboSegments,
  highlightTextParts,
  projectContentHighlights,
  projectQuoteSenderHighlights,
  quoteChildSource,
} from '../utils/search-highlights';
import WeiboContentSegments from './WeiboContentSegments.vue';

const props = defineProps<{
  accountId: string;
  groupId?: string | null;
  quotedBy: string | null;
  quote: Quote;
  sourceMessageId?: string | null;
  /** Offsets into the parent message's raw content; projected per quote node. */
  highlights?: readonly SearchHighlight[];
  /** Exact raw envelope for this quote node, when available. */
  source?: SearchHighlightSource;
  /** Exact raw envelope containing this node's visible sender prefix. */
  senderSource?: SearchHighlightSource;
}>();
const emit = defineEmits<{
  (e: 'source-click', messageId: string): void;
  (e: 'refetch-quote', messageId: string): void;
}>();

const { t } = useI18n({ useScope: 'global' });

const refetching = ref<boolean>(false);
const refetchedMessage = ref<LiveGroupMessage | null>(null);
const refetchError = ref<string>('');

watch(
  () => [props.accountId, props.groupId, props.sourceMessageId],
  () => {
    refetching.value = false;
    refetchedMessage.value = null;
    refetchError.value = '';
  },
);

const canRefetchSource = computed<boolean>(() =>
  Boolean(props.sourceMessageId && /^\d+$/u.test(props.sourceMessageId) && props.accountId && props.groupId),
);

function onSourceClick(event: MouseEvent): void {
  if (!props.sourceMessageId) return;
  event.preventDefault();
  emit('source-click', props.sourceMessageId);
}

async function onRefetchClick(event: MouseEvent): Promise<void> {
  if (!props.sourceMessageId || refetching.value) return;
  event.preventDefault();
  event.stopPropagation();
  emit('refetch-quote', props.sourceMessageId);
  if (!props.accountId || !props.groupId || !/^\d+$/u.test(props.sourceMessageId)) return;
  refetching.value = true;
  refetchError.value = '';
  try {
    const results: LiveGroupMessage[] = await fetchGroupMessagesLive(props.accountId, props.groupId, [
      props.sourceMessageId,
    ]);
    const match: LiveGroupMessage | undefined =
      results.find((m) => String(m.messageId) === String(props.sourceMessageId)) ?? results[0];
    if (match) {
      refetchedMessage.value = match;
    } else {
      refetchError.value = t('viewer.refetchMessageNotFound');
    }
  } catch (err: unknown) {
    refetchError.value = localizedError(err);
  } finally {
    refetching.value = false;
  }
}

const effectiveQuoteText = computed<string>(() => refetchedMessage.value?.content || props.quote.text);
const effectiveQuotedBy = computed<string | null>(
  () => props.quotedBy || refetchedMessage.value?.senderName || refetchedMessage.value?.senderUid || null,
);

const bodySegments = computed<HighlightedWeiboSegment[]>(() =>
  highlightWeiboSegments(
    effectiveQuoteText.value,
    refetchedMessage.value
      ? undefined
      : projectContentHighlights(props.quote.text, props.highlights, props.source),
  ),
);
const senderLabel = computed<string>(() => (effectiveQuotedBy.value ? `@${effectiveQuotedBy.value}` : ''));
const senderParts = computed<HighlightTextPart[]>(() =>
  highlightTextParts(
    senderLabel.value,
    refetchedMessage.value
      ? undefined
      : projectQuoteSenderHighlights(senderLabel.value, props.highlights, props.senderSource),
    'content',
  ),
);
const nestedSource = computed<SearchHighlightSource | undefined>(() =>
  props.quote.nested ? quoteChildSource(props.source) : undefined,
);
</script>

<template>
  <div class="quote-block">
    <div class="quote-line">
      <span v-if="effectiveQuotedBy" class="quote-sender">
        <template v-for="(part, i) in senderParts" :key="i">
          <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
          <template v-else>{{ part.text }}</template>
        </template>
      </span>
      <span v-if="effectiveQuotedBy" class="quote-separator">：</span>
      <span class="quote-body">
        <WeiboContentSegments :segments="bodySegments" :account-id="accountId" />
      </span>
      <button
        v-if="sourceMessageId"
        type="button"
        class="quote-source"
        :title="$t('viewer.quotedMessageLink')"
        :aria-label="$t('viewer.quotedMessageLink')"
        @click="onSourceClick"
      >
        ↗
      </button>
      <button
        v-if="canRefetchSource"
        type="button"
        class="quote-refetch"
        :disabled="refetching"
        :title="$t('viewer.refetchQuotedMessage')"
        :aria-label="$t('viewer.refetchQuotedMessage')"
        @click="onRefetchClick"
      >
        {{ refetching ? '…' : '↻' }}
      </button>
      <span v-if="refetchError" class="quote-refetch-error" role="status">{{ refetchError }}</span>
    </div>
    <div v-if="quote.nested" class="quote-nested">
      <QuoteBlock
        :account-id="accountId"
        :group-id="groupId"
        :quoted-by="quote.sender || quote.senderUid || null"
        :quote="quote.nested"
        :source-message-id="quote.messageId"
        :highlights="highlights"
        :source="nestedSource"
        :sender-source="source"
        @source-click="emit('source-click', $event)"
        @refetch-quote="emit('refetch-quote', $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.quote-block {
  border-left: 3px solid color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  padding: 5px 10px;
  margin: 2px 0 6px;
  background: color-mix(in srgb, var(--color-ink) 4.5%, transparent);
  border-radius: 0 6px 6px 0;
  font-size: 12.5px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}

.quote-line {
  color: var(--color-muted);
  white-space: pre-wrap;
}

.quote-sender {
  color: var(--color-accent);
  font-weight: 600;
  font-size: 11.5px;
}

.quote-separator {
  color: var(--color-muted);
  font-weight: 500;
}

.quote-body {
  display: inline;
}

.quote-body a {
  color: var(--color-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.quote-source,
.quote-refetch {
  display: inline-block;
  padding: 0;
  border: 0;
  background: transparent;
  margin-left: 5px;
  color: var(--color-accent);
  font-family: inherit;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  text-decoration: none;
  cursor: pointer;
}

.quote-refetch {
  color: var(--color-muted);
  font-weight: 600;
}

.quote-refetch:hover:not(:disabled) {
  color: var(--color-accent);
}

.quote-refetch:disabled {
  opacity: 0.6;
  cursor: wait;
}

.quote-refetch-error {
  margin-left: 6px;
  color: var(--color-danger);
  font-size: 11px;
}

.quote-source:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.quote-nested {
  margin-top: 4px;
}

.quote-nested .quote-block {
  font-size: 11.5px;
  opacity: 0.92;
}

.search-term-highlight {
  border-radius: 3px;
  background: color-mix(in srgb, var(--color-accent) 30%, transparent);
  color: inherit;
  padding: 0 1px;
}

img.search-term-highlight {
  outline: 2px solid color-mix(in srgb, var(--color-accent) 48%, transparent);
  outline-offset: 1px;
}
</style>
