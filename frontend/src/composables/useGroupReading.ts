import { nextTick, onMounted, onBeforeUnmount, watch, type Ref } from 'vue';
import type { GroupReadState } from '@backend/types';
import { compareMessageId } from '@backend/utils/message-id';
import { markGroupRead } from '../api/accounts';
import type { Group, Message } from '../types';

type Position = { messageTime: number; messageId: string };
function compare(a: Position, b: Position): number {
  return a.messageTime - b.messageTime || compareMessageId(a.messageId, b.messageId);
}

export function useGroupReading(options: {
  activeGroup: Readonly<Ref<Group | undefined>>;
  groups: Ref<Group[]>;
  initialLoading: Ref<boolean>;
  messages: Ref<Message[]>;
  readingSearch: () => boolean;
  reveal: (id: string) => boolean;
  loadContext: (account: string, group: string, id: string) => Promise<void>;
  report: (error: unknown) => void;
}) {
  const scope = () => {
    const g = options.activeGroup.value;
    return g ? JSON.stringify([g.accountId, g.groupId]) : '';
  };
  let hold: boolean | undefined;
  let jumping = false;
  let pending: Message | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  function apply(group: Group, state: Partial<GroupReadState>, progressOnly = false) {
    if (progressOnly && group.readMessageId === state.readMessageId) return;
    if (state.unreadCount === undefined) return;
    if (
      group.readMessageId &&
      (!state.readMessageId ||
        compare(
          { messageTime: state.readMessageTime ?? 0, messageId: state.readMessageId },
          { messageTime: group.readMessageTime ?? 0, messageId: group.readMessageId },
        ) < 0)
    )
      return;
    group.readMessageId = state.readMessageId;
    group.readMessageTime = state.readMessageTime;
    group.firstUnreadMessageId = state.firstUnreadMessageId;
    group.unreadCount = state.unreadCount;
  }
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const msg = pending;
    pending = undefined;
    if (!msg) return;
    void markGroupRead(msg.accountId, msg.groupId, msg.messageId)
      .then((state) => {
        const group = options.groups.value.find(
          (g) => g.accountId === msg.accountId && g.groupId === msg.groupId,
        );
        if (group) apply(group, state, true);
      })
      .catch((error) => {
        if (
          options.activeGroup.value?.accountId === msg.accountId &&
          options.activeGroup.value.groupId === msg.groupId
        )
          options.report(error);
      });
  }
  watch(
    scope,
    () => {
      flush();
      generation++;
      hold = undefined;
      jumping = false;
    },
    { flush: 'sync' },
  );
  function observe(msg: Message, includesUnread: boolean, interacted: boolean) {
    const group = options.activeGroup.value;
    if (
      !group ||
      group.unreadCount === undefined ||
      msg.accountId !== group.accountId ||
      msg.groupId !== group.groupId ||
      document.hidden ||
      jumping ||
      options.initialLoading.value ||
      options.readingSearch()
    )
      return;
    // Opening a group at the latest window must also preserve an unseen backlog
    // on a first visit, when the user has no saved read cursor yet.
    if (hold === undefined) hold = Boolean(group.unreadCount && (group.readMessageId || !includesUnread));
    if (hold && group.unreadCount && !(includesUnread && interacted)) return;
    hold = false;
    const position = { messageId: msg.messageId, messageTime: msg.messageTime ?? 0 };
    if (
      group.readMessageId &&
      compare(position, { messageId: group.readMessageId, messageTime: group.readMessageTime ?? 0 }) <= 0
    )
      return;
    if (
      pending &&
      compare(position, { messageId: pending.messageId, messageTime: pending.messageTime ?? 0 }) <= 0
    )
      return;
    pending = msg;
    if (!timer) timer = setTimeout(flush, 350);
  }
  async function jump() {
    const g = options.activeGroup.value;
    const id = g?.firstUnreadMessageId;
    if (!g || !id || jumping) return;
    const gen = generation;
    jumping = true;
    try {
      if (!options.messages.value.some((m) => m.messageId === id))
        await options.loadContext(g.accountId, g.groupId, id);
      await nextTick();
      if (gen === generation && options.reveal(id)) hold = false;
    } catch (error) {
      if (gen === generation) options.report(error);
    } finally {
      if (gen === generation) jumping = false;
    }
  }
  function visibility() {
    if (document.hidden || !document.hasFocus()) {
      flush();
      hold = undefined;
    }
  }
  onMounted(() => {
    window.addEventListener('pagehide', flush);
    window.addEventListener('blur', visibility);
    document.addEventListener('visibilitychange', visibility);
  });
  onBeforeUnmount(() => {
    flush();
    generation++;
    window.removeEventListener('pagehide', flush);
    window.removeEventListener('blur', visibility);
    document.removeEventListener('visibilitychange', visibility);
  });
  return { apply, observe, jump };
}
