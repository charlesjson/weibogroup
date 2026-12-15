import { nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue';
import {
  getGroupUnreadSpecialFollows,
  getSpecialFollowUnreadSummary,
  markSpecialFollowRead,
  type SpecialFollowUnreadMessage,
} from '../api/special-follows';
import type { Group, Message } from '../types';
import { localizedError } from '../utils/api';
import { compareMessageId } from '../utils/message-id';

export interface UseSpecialFollowsOptions {
  activeAccountId: Readonly<Ref<string | null>>;
  activeGroupId: Readonly<Ref<string | null>>;
  activeGroup: Readonly<Ref<Group | undefined>>;
  messages: Readonly<Ref<Message[]>>;
  browsingContext: Ref<boolean>;
  resetMessages: () => void;
  fetchFocusWindow: (accountId: string, groupId: string, focusMessageId: string) => Promise<void>;
  revealUnread: (messageId: string) => boolean;
  setHint: (message: string) => void;
  formatNotFound: (messageId: string) => string;
}

export interface UseSpecialFollowsResult {
  specialFollowUids: Ref<Set<string>>;
  specialFollowUnreadByGroup: Ref<Map<string, number>>;
  unreadSpecialFollows: Ref<SpecialFollowUnreadMessage[]>;
  unreadSpecialFollowTotal: Ref<number>;
  browsingSpecialFollows: Ref<boolean>;
  setGroupSpecialFollowCount: (groupId: string, count: number) => void;
  loadSpecialFollowSummary: (accountId: string) => Promise<void>;
  loadGroupSpecialFollowUnread: (accountId: string, groupId: string) => Promise<void>;
  onJumpSpecialFollow: (specificMessageId?: string) => Promise<void>;
  resetSpecialFollowJump: () => void;
  clearBrowsingSpecialFollows: () => void;
}

export function useSpecialFollows(options: UseSpecialFollowsOptions): UseSpecialFollowsResult {
  const specialFollowUids = ref<Set<string>>(new Set());
  const specialFollowUnreadByGroup = ref<Map<string, number>>(new Map());
  const unreadSpecialFollows = ref<SpecialFollowUnreadMessage[]>([]);
  const unreadSpecialFollowTotal = ref<number>(0);
  const browsingSpecialFollows = ref<boolean>(false);

  let specialFollowSummaryController: AbortController | null = null;
  let specialFollowGroupController: AbortController | null = null;
  let specialFollowJump: SpecialFollowUnreadMessage | null = null;

  function setGroupSpecialFollowCount(groupId: string, count: number): void {
    const nextMap = new Map(specialFollowUnreadByGroup.value);
    if (count > 0) nextMap.set(groupId, count);
    else nextMap.delete(groupId);
    specialFollowUnreadByGroup.value = nextMap;
  }

  async function loadSpecialFollowSummary(accountId: string): Promise<void> {
    specialFollowSummaryController?.abort();
    const ac = new AbortController();
    specialFollowSummaryController = ac;
    try {
      const res = await getSpecialFollowUnreadSummary(accountId, ac.signal);
      if (specialFollowSummaryController !== ac || options.activeAccountId.value !== accountId) return;
      specialFollowUids.value = new Set(res.followUids);
      const nextMap = new Map<string, number>();
      for (const [gid, entry] of Object.entries(res.byGroup)) {
        if (entry && entry.count > 0 && (!entry.accountId || entry.accountId === accountId)) {
          nextMap.set(gid, entry.count);
        }
      }
      specialFollowUnreadByGroup.value = nextMap;
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
    }
  }

  async function loadGroupSpecialFollowUnread(accountId: string, groupId: string): Promise<void> {
    specialFollowGroupController?.abort();
    const ac = new AbortController();
    specialFollowGroupController = ac;
    try {
      const res = await getGroupUnreadSpecialFollows(accountId, groupId, ac.signal);
      if (
        specialFollowGroupController !== ac ||
        options.activeAccountId.value !== accountId ||
        options.activeGroupId.value !== groupId
      ) {
        return;
      }
      specialFollowUids.value = new Set(res.followUids);
      unreadSpecialFollows.value = res.messages;
      unreadSpecialFollowTotal.value = res.count;
      setGroupSpecialFollowCount(groupId, res.count);
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
    }
  }

  async function onJumpSpecialFollow(specificMessageId?: string): Promise<void> {
    const accountId: string | null = options.activeAccountId.value;
    const groupId: string | null = options.activeGroupId.value;
    const target = specificMessageId
      ? unreadSpecialFollows.value.find((item) => item.messageId === specificMessageId)
      : unreadSpecialFollows.value[0];
    if (!accountId || !groupId || !target || specialFollowJump) return;
    const prevBrowsingContext = options.browsingContext.value;
    const prevBrowsingSpecial = browsingSpecialFollows.value;
    const neededFetch = !options.messages.value.some((message) => message.messageId === target.messageId);
    const current = () =>
      specialFollowJump === target &&
      options.activeAccountId.value === accountId &&
      options.activeGroupId.value === groupId;
    specialFollowJump = target;
    browsingSpecialFollows.value = true;
    options.browsingContext.value = true;
    try {
      if (neededFetch) {
        options.resetMessages();
        await options.fetchFocusWindow(accountId, groupId, target.messageId);
      }
      await nextTick();
      if (!current()) return;
      if (!options.revealUnread(target.messageId)) {
        if (!neededFetch) {
          options.browsingContext.value = prevBrowsingContext;
          browsingSpecialFollows.value = prevBrowsingSpecial;
        }
        options.setHint(options.formatNotFound(target.messageId));
        return;
      }
      await markSpecialFollowRead(accountId, groupId, target.messageId);
      if (options.activeAccountId.value !== accountId) return;
      specialFollowSummaryController?.abort();
      if (current()) {
        specialFollowGroupController?.abort();
        const remaining = unreadSpecialFollows.value.filter((item) => item.messageId !== target.messageId);
        if (remaining.length !== unreadSpecialFollows.value.length) {
          unreadSpecialFollows.value = remaining;
          unreadSpecialFollowTotal.value = Math.max(remaining.length, unreadSpecialFollowTotal.value - 1);
          setGroupSpecialFollowCount(groupId, unreadSpecialFollowTotal.value);
        }
      }
      if (options.activeGroupId.value === groupId) void loadGroupSpecialFollowUnread(accountId, groupId);
      void loadSpecialFollowSummary(accountId);
    } catch (error: unknown) {
      if (current()) options.setHint(localizedError(error));
    } finally {
      if (specialFollowJump === target) specialFollowJump = null;
    }
  }

  function resetSpecialFollowJump(): void {
    specialFollowJump = null;
    browsingSpecialFollows.value = false;
  }

  function clearBrowsingSpecialFollows(): void {
    browsingSpecialFollows.value = false;
  }

  watch(
    options.activeAccountId,
    (accountId) => {
      specialFollowUids.value = new Set();
      specialFollowUnreadByGroup.value = new Map();
      unreadSpecialFollows.value = [];
      unreadSpecialFollowTotal.value = 0;
      if (accountId) void loadSpecialFollowSummary(accountId);
    },
    { immediate: true },
  );

  watch(
    [options.activeAccountId, options.activeGroupId],
    ([accountId, groupId]) => {
      unreadSpecialFollows.value = [];
      unreadSpecialFollowTotal.value = 0;
      specialFollowJump = null;
      browsingSpecialFollows.value = false;
      if (accountId && groupId) void loadGroupSpecialFollowUnread(accountId, groupId);
    },
    { immediate: true },
  );

  watch(
    () => [
      options.activeGroup.value?.groupId ?? '',
      options.activeGroup.value?.readMessageId ?? '',
      options.activeGroup.value?.readMessageTime ?? 0,
      options.activeGroup.value?.unreadCount ?? -1,
    ],
    ([gid, readId, readTime, unreadCount]) => {
      const groupId = String(gid);
      if (!groupId || groupId !== options.activeGroupId.value || !unreadSpecialFollowTotal.value) return;
      if (Number(unreadCount) === 0) {
        unreadSpecialFollows.value = [];
        unreadSpecialFollowTotal.value = 0;
        specialFollowGroupController?.abort();
        setGroupSpecialFollowCount(groupId, 0);
        return;
      }
      const readIdStr = String(readId);
      if (!readIdStr) return;
      const readTs = Number(readTime) || 0;
      const prevLen = unreadSpecialFollows.value.length;
      const remaining = unreadSpecialFollows.value.filter(
        (item) => ((item.messageTime ?? 0) - readTs || compareMessageId(item.messageId, readIdStr)) > 0,
      );
      if (remaining.length === prevLen) return;
      const removed = prevLen - remaining.length;
      unreadSpecialFollows.value = remaining;
      unreadSpecialFollowTotal.value = Math.max(remaining.length, unreadSpecialFollowTotal.value - removed);
      specialFollowGroupController?.abort();
      setGroupSpecialFollowCount(groupId, unreadSpecialFollowTotal.value);
      if (options.activeAccountId.value && unreadSpecialFollowTotal.value > remaining.length) {
        void loadGroupSpecialFollowUnread(options.activeAccountId.value, groupId);
      }
    },
  );

  onBeforeUnmount(() => {
    specialFollowSummaryController?.abort();
    specialFollowGroupController?.abort();
  });

  return {
    specialFollowUids,
    specialFollowUnreadByGroup,
    unreadSpecialFollows,
    unreadSpecialFollowTotal,
    browsingSpecialFollows,
    setGroupSpecialFollowCount,
    loadSpecialFollowSummary,
    loadGroupSpecialFollowUnread,
    onJumpSpecialFollow,
    resetSpecialFollowJump,
    clearBrowsingSpecialFollows,
  };
}
