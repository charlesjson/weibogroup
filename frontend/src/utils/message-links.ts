// Browser adapter for the shared citation parser. URL composition stays with
// the Viewer navigation module because it knows the current deployment path.
export {
  messageReferenceSegments,
  renderMessageReferencesMarkdown,
  type MessageReferenceSegment,
} from '@backend/utils/message-links';
