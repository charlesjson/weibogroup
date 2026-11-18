<script setup lang="ts">
import { computed, type ComputedRef } from 'vue';
import { buildMessageUrl } from '../composables/useUrlState';
import { messageReferenceSegments, type MessageReferenceSegment } from '../utils/message-links';

const props = defineProps<{
  content: string;
  accountId: string;
  groupId: string;
}>();

const segments: ComputedRef<MessageReferenceSegment[]> = computed(() =>
  messageReferenceSegments(props.content),
);

function href(messageId: string): string {
  return buildMessageUrl(props.accountId, props.groupId, messageId);
}
</script>

<template>
  <span class="ai-answer-text">
    <template v-for="(segment, index) in segments" :key="`${index}:${segment.messageId ?? ''}`">
      <a
        v-if="segment.messageId"
        class="ai-message-link"
        :href="href(segment.messageId)"
        :title="`消息 ${segment.messageId}`"
        >{{ segment.text }}</a
      ><template v-else>{{ segment.text }}</template>
    </template>
  </span>
</template>

<style scoped>
.ai-answer-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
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
