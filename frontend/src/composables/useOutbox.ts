import { reactive, type InjectionKey } from 'vue';
import type { Account, Message } from '../types';
import { HttpError, localizedError } from '../utils/api';

export interface SendReceipt {
  event?: { newestMessageId?: string };
}
export type Delivery = {
  state: 'sending' | 'sent' | 'failed' | 'unknown';
  error?: string;
  retry: () => void;
};
export interface OutgoingDraft {
  accountId: string;
  groupId: string;
  groupName: string;
  content: string;
  quote?: Message['quote'];
  file?: Blob;
  fileName?: string;
  kind?: 'image' | 'video' | 'file';
}
export function createOutbox(accountFor: (id: string) => Account | undefined) {
  const entries = reactive<Message[]>([]);
  const urls = new Map<string, string>();
  let disposed: boolean = false;
  function remove(message: Message) {
    const index: number = entries.indexOf(message);
    if (index >= 0) entries.splice(index, 1);
    const url: string | undefined = urls.get(message.messageId);
    if (url) URL.revokeObjectURL(url);
    urls.delete(message.messageId);
  }
  async function send(
    draft: OutgoingDraft,
    request: (requestKey: string) => Promise<SendReceipt>,
  ): Promise<void> {
    const account: Account | undefined = accountFor(draft.accountId);
    const id: string = `local-${crypto.randomUUID()}`;
    const url: string | undefined = draft.file ? URL.createObjectURL(draft.file) : undefined;
    if (url) urls.set(id, url);
    const message = reactive<Message>({
      messageId: id,
      accountId: draft.accountId,
      groupId: draft.groupId,
      groupName: draft.groupName,
      messageTime: Date.now() / 1000,
      messageKind: 'user_message',
      isSystem: false,
      senderUid: account?.uid ?? null,
      senderName: account?.screenName ?? account?.label ?? null,
      senderAvatarUrl: account?.avatarUrl ?? null,
      senderProfileUrl: null,
      content: draft.content,
      messageType: null,
      subType: null,
      mediaType: null,
      recallStatus: null,
      isRecalled: false,
      assets: [],
      quote: draft.quote,
      localPreview: url
        ? { url, kind: draft.kind!, name: draft.fileName ?? '', sizeBytes: draft.file?.size }
        : undefined,
    });
    let running: boolean = false;
    async function attempt(): Promise<void> {
      if (running || disposed) return;
      running = true;
      const priorState = message.delivery?.state;
      message.delivery = {
        state: 'sending',
        retry: () => {
          void attempt().catch(() => undefined);
        },
      };
      try {
        const result: SendReceipt = await request(id);
        if (disposed) return;
        const mid: string | undefined = result.event?.newestMessageId;
        message.confirmedMessageId = mid && /^\d+$/.test(mid) ? mid : undefined;
        message.delivery.state = 'sent';
      } catch (error: unknown) {
        if (!disposed) {
          // A timeout/5xx may arrive after Weibo accepted the write. Never
          // silently retry a non-idempotent send or claim definite failure. A
          // rejected retry describes only that attempt, not the original send.
          message.delivery.state =
            priorState === 'sent' || priorState === 'unknown'
              ? priorState
              : error instanceof HttpError &&
                  ((error.status >= 400 && error.status < 500) ||
                    error.code === 'SEND_NOT_SENT' ||
                    error.code === 'LEGACY_KEYED_SEND_UNAVAILABLE')
                ? 'failed'
                : 'unknown';
          message.delivery.error = localizedError(error);
        }
        throw error;
      } finally {
        running = false;
      }
    }
    entries.push(message);
    await attempt();
  }
  function reconcile(messages: Message[]) {
    for (const entry of [...entries]) {
      if (
        entry.confirmedMessageId &&
        messages.some(
          (m) =>
            m.accountId === entry.accountId &&
            m.groupId === entry.groupId &&
            m.messageId === entry.confirmedMessageId,
        )
      )
        remove(entry);
    }
  }
  function hydrate(records: Message[]) {
    for (const entry of entries) {
      const record: Message | undefined = records.find(
        (m) =>
          m.accountId === entry.accountId &&
          m.groupId === entry.groupId &&
          m.messageId === entry.confirmedMessageId,
      );
      if (record) {
        Object.assign(entry, record, {
          messageId: entry.messageId,
          delivery: entry.delivery,
          localPreview: undefined,
        });
        const url: string | undefined = urls.get(entry.messageId);
        if (url) URL.revokeObjectURL(url);
        urls.delete(entry.messageId);
      }
    }
  }
  function dispose() {
    disposed = true;
    for (const entry of [...entries]) remove(entry);
  }
  return { entries, send, reconcile, hydrate, dispose };
}
export const outboxKey: InjectionKey<ReturnType<typeof createOutbox>> = Symbol('outbox');
