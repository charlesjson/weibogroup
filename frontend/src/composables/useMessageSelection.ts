import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';
import { fetchGroupMessagesLive } from '../api/messages';
import type { LiveGroupMessage, Message } from '../types';
import { localizedError } from '../utils/api';
import { downloadBlob } from '../utils/download';
import { formatTime } from '../utils/format';
import { buildSelectedMessageExport, type SelectedMessageExportFormat } from '../utils/message-export';

export interface UseMessageSelectionOptions {
  activeAccountId: Readonly<Ref<string | null>>;
  activeGroupId: Readonly<Ref<string | null>>;
  messages: Readonly<Ref<Message[]>>;
  setMessages: (incoming: Message[], mode: 'replace' | 'merge', preserveOrder?: boolean) => void;
  refreshQuotes: () => Promise<void>;
  showToast: (message: string, isError?: boolean) => void;
  t: (key: string, params?: Record<string, unknown>) => string;
}

export interface UseMessageSelectionResult {
  selectionMode: Ref<boolean>;
  selectedMessageIds: Ref<Set<string>>;
  exportFormat: Ref<SelectedMessageExportFormat>;
  selectedMessages: ComputedRef<Message[]>;
  refetchingSelectedLive: Ref<boolean>;
  cancelSelection: () => void;
  toggleMessageSelection: (message: Message) => void;
  selectLoadedMessages: () => void;
  exportSelectedMessages: (format?: SelectedMessageExportFormat) => void;
  mergeLiveGroupMessages: (accountId: string, groupId: string, liveMessages: LiveGroupMessage[]) => number;
  refetchGroupMessagesLiveAction: (
    accountId: string,
    groupId: string,
    messageIds: string[],
  ) => Promise<void>;
  onRefetchSelectedMessagesLive: () => Promise<void>;
}

export function useMessageSelection(options: UseMessageSelectionOptions): UseMessageSelectionResult {
  const selectionMode = ref<boolean>(false);
  const selectedMessageIds: Ref<Set<string>> = ref(new Set<string>());
  const exportFormat = ref<SelectedMessageExportFormat>('csv');
  const refetchingSelectedLive = ref<boolean>(false);

  const selectedMessages = computed<Message[]>(() =>
    options.messages.value.filter(
      (message) => !message.delivery && selectedMessageIds.value.has(String(message.messageId)),
    ),
  );

  function cancelSelection(): void {
    selectionMode.value = false;
    selectedMessageIds.value = new Set();
  }

  function toggleMessageSelection(message: Message): void {
    if (
      message.delivery ||
      message.accountId !== options.activeAccountId.value ||
      message.groupId !== options.activeGroupId.value
    ) {
      return;
    }
    selectionMode.value = true;
    const ids: Set<string> = new Set(selectedMessageIds.value);
    const id: string = String(message.messageId);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    selectedMessageIds.value = ids;
  }

  function selectLoadedMessages(): void {
    selectedMessageIds.value = new Set(
      options.messages.value
        .filter((message) => !message.delivery)
        .map((message) => String(message.messageId)),
    );
  }

  function exportSelectedMessages(format: SelectedMessageExportFormat = exportFormat.value): void {
    if (!selectedMessages.value.length) return;
    const artifact: ReturnType<typeof buildSelectedMessageExport> = buildSelectedMessageExport(
      selectedMessages.value,
      format,
      {
        messageId: options.t('viewer.exportColumns.messageId'),
        time: options.t('viewer.exportColumns.time'),
        senderUid: options.t('viewer.exportColumns.senderUid'),
        senderName: options.t('viewer.exportColumns.senderName'),
        messageKind: options.t('viewer.exportColumns.messageKind'),
        content: options.t('viewer.exportColumns.content'),
      },
      formatTime,
    );
    const filename: string =
      `messages_${options.activeGroupId.value}_selected_${selectedMessages.value.length}`.replace(
        /[^\w.-]/gu,
        '_',
      );
    downloadBlob(new Blob([artifact.body], { type: artifact.contentType }), `${filename}.${format}`);
    options.showToast(
      options.t('viewer.exportSelectedDone', {
        count: selectedMessages.value.length,
        format: format.toUpperCase(),
      }),
    );
  }

  function mergeLiveGroupMessages(
    _accountId: string,
    _groupId: string,
    liveMessages: LiveGroupMessage[],
  ): number {
    if (!liveMessages.length) return 0;
    const existingById = new Map(options.messages.value.map((m) => [String(m.messageId), m]));
    const toMerge: Message[] = [];
    for (const live of liveMessages) {
      const existing = existingById.get(String(live.messageId));
      if (!existing) continue;
      const liveWithAvatar = live as LiveGroupMessage & { senderAvatarUrl?: string };
      toMerge.push({
        ...existing,
        senderUid: live.senderUid || existing.senderUid,
        senderName: live.senderName || existing.senderName,
        senderAvatarUrl: liveWithAvatar.senderAvatarUrl || existing.senderAvatarUrl,
        content: live.content || existing.content,
        messageTime: live.messageTime || existing.messageTime,
        mediaType: live.mediaType ?? existing.mediaType,
        rawJson: live.raw ?? existing.rawJson,
      });
    }
    if (toMerge.length > 0) {
      options.setMessages(toMerge, 'merge');
    }
    return toMerge.length;
  }

  async function refetchGroupMessagesLiveAction(
    accountId: string,
    groupId: string,
    messageIds: string[],
  ): Promise<void> {
    const numericIds = [...new Set(messageIds.map(String).filter((id) => /^\d+$/u.test(id)))];
    if (!numericIds.length) return;
    try {
      const allFetched: LiveGroupMessage[] = [];
      for (let i = 0; i < numericIds.length; i += 50) {
        const chunk = numericIds.slice(i, i + 50);
        const fetched = await fetchGroupMessagesLive(accountId, groupId, chunk);
        allFetched.push(...fetched);
      }
      if (!allFetched.length) {
        options.showToast(options.t('viewer.refetchMessageNotFound'), true);
        return;
      }
      if (options.activeAccountId.value === accountId && options.activeGroupId.value === groupId) {
        mergeLiveGroupMessages(accountId, groupId, allFetched);
        void options.refreshQuotes();
      }
      options.showToast(options.t('viewer.refetchMessageSuccess', { count: allFetched.length }));
    } catch (error: unknown) {
      options.showToast(options.t('viewer.refetchMessageFailed', { error: localizedError(error) }), true);
    }
  }

  async function onRefetchSelectedMessagesLive(): Promise<void> {
    const accountId = options.activeAccountId.value;
    const groupId = options.activeGroupId.value;
    if (!accountId || !groupId || !selectedMessages.value.length || refetchingSelectedLive.value) return;
    refetchingSelectedLive.value = true;
    try {
      await refetchGroupMessagesLiveAction(
        accountId,
        groupId,
        selectedMessages.value.map((m) => String(m.messageId)),
      );
    } finally {
      refetchingSelectedLive.value = false;
    }
  }

  // Replaced search/context windows cannot leave invisible messages selected.
  watch(options.messages, (incoming) => {
    if (!selectedMessageIds.value.size) return;
    const available: Set<string> = new Set(incoming.map((message) => String(message.messageId)));
    const filtered: string[] = [...selectedMessageIds.value].filter((id) => available.has(id));
    if (filtered.length !== selectedMessageIds.value.size) {
      selectedMessageIds.value = new Set(filtered);
    }
  });

  return {
    selectionMode,
    selectedMessageIds,
    exportFormat,
    selectedMessages,
    refetchingSelectedLive,
    cancelSelection,
    toggleMessageSelection,
    selectLoadedMessages,
    exportSelectedMessages,
    mergeLiveGroupMessages,
    refetchGroupMessagesLiveAction,
    onRefetchSelectedMessagesLive,
  };
}
