import { nextTick, onMounted, onBeforeUnmount, watch, type Ref } from 'vue';
import type { GroupReadState } from '../api/wire';
import { compareMessageId } from '../utils/message-id';
import { markGroupAllRead, markGroupRead } from '../api/accounts';
import type { Group, Message } from '../types';

type Position = Pick<Message, 'messageTime' | 'messageId'>;
function compare(a: Position, b: Position): number {
  return (a.messageTime ?? 0) - (b.messageTime ?? 0) || compareMessageId(a.messageId, b.messageId);
}
function aheadOfSaved(message: Position, group: Group): boolean {
  return (
    !group.readMessageId ||
    compare(message, { messageId: group.readMessageId, messageTime: group.readMessageTime ?? 0 }) > 0
  );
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
  const scope = (): string => {
    const g: Group | undefined = options.activeGroup.value;
    return g ? JSON.stringify([g.accountId, g.groupId]) : '';
  };
  let hold: boolean | undefined;
  let jumping: boolean = false;
  let readThrough: Message | undefined;
  let saving: { message: Message; done: Promise<void> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation: number = 0;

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
    const msg: Message | undefined = readThrough;
    if (!msg) return;
    if (saving?.message === msg) return saving.done;
    const findGroup = (): Group | undefined =>
      options.groups.value.find((g) => g.accountId === msg.accountId && g.groupId === msg.groupId);
    const group: Group | undefined = findGroup();
    if (group && !aheadOfSaved(msg, group)) return;
    const done: Promise<void> = markGroupRead(msg.accountId, msg.groupId, msg.messageId)
      .then((state) => {
        const group: Group | undefined = findGroup();
        if (group) apply(group, state, true);
      })
      .catch((error) => {
        if (
          options.activeGroup.value?.accountId === msg.accountId &&
          options.activeGroup.value.groupId === msg.groupId
        )
          options.report(error);
      })
      .finally(() => {
        if (saving?.done === done) saving = undefined;
      });
    saving = { message: msg, done };
    return done;
  }
  watch(
    scope,
    () => {
      flush();
      readThrough = undefined;
      saving = undefined;
      generation++;
      hold = undefined;
      jumping = false;
    },
    { flush: 'sync' },
  );
  function observe(msg: Message, includesUnread: boolean, interacted: boolean) {
    const group: Group | undefined = options.activeGroup.value;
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
    if (!aheadOfSaved(msg, group) || (readThrough && compare(msg, readThrough) < 0)) return;
    readThrough = msg;
    if (saving?.message === msg) return;
    if (!timer) timer = setTimeout(flush, 350);
  }
  async function jump() {
    const g: Group | undefined = options.activeGroup.value;
    if (!g || jumping) return;
    const gen: number = generation;
    jumping = true;
    try {
      let id: string | null | undefined = g.firstUnreadMessageId;
      const cursor: Message | undefined = readThrough;
      if (cursor && aheadOfSaved(cursor, g)) {
        // The receipt can still be queued or in flight when the reader clicks again.
        const rows: Message[] = options.messages.value;
        const index: number = rows.findIndex((m) => m.messageId === cursor.messageId);
        id = index >= 0 ? rows[index + 1]?.messageId : undefined;
        if (!id) {
          // At a window boundary only the server knows the actual successor.
          await flush();
          const current: Group | undefined = options.activeGroup.value;
          if (gen !== generation || !current || aheadOfSaved(cursor, current)) return;
          id = current.firstUnreadMessageId;
        }
      }
      if (!id) return;
      if (!options.messages.value.some((m) => m.messageId === id))
        await options.loadContext(g.accountId, g.groupId, id);
      await nextTick();
      if (gen === generation && options.reveal(id)) hold = false;
    } catch (error: unknown) {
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
  async function markAllRead(group: Group): Promise<boolean> {
    if (readThrough && readThrough.accountId === group.accountId && readThrough.groupId === group.groupId) {
      clearTimeout(timer);
      timer = undefined;
      readThrough = undefined;
    }
    if (
      options.activeGroup.value?.accountId === group.accountId &&
      options.activeGroup.value.groupId === group.groupId
    ) {
      hold = false;
    }
    try {
      const state: GroupReadState = await markGroupAllRead(group.accountId, group.groupId);
      const current: Group | undefined = options.groups.value.find(
        (g) => g.accountId === group.accountId && g.groupId === group.groupId,
      );
      if (current) apply(current, state);
      return true;
    } catch (error: unknown) {
      options.report(error);
      return false;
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
  return { apply, observe, jump, markAllRead };
}
