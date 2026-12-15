import { onBeforeUnmount, ref, type Ref } from 'vue';
import {
  checkDirectMessageBlock,
  deleteDirectMessage,
  destroyAllPublicDirectMessages,
  fetchDirectMessagesLive,
  listDirectMessageContacts,
  listDirectMessages,
  markDirectMessageRead,
  recallDirectMessage,
  sendDirectMessage,
  setDirectMessageBlock,
  setPublicDirectMessageBlock,
} from '../api/messages';
import type { DirectMessageContact, DirectMessageItem, Message } from '../types';
import { localizedError } from '../utils/api';
import type { OpenConfirmDialogOptions } from './useConfirmDialog';

export interface DmDialogTarget {
  accountId: string;
  uid: string;
  name: string;
}

export interface UseDirectMessagesOptions {
  activeAccountId: Readonly<Ref<string | null>>;
  activeMode: Ref<'group' | 'dm'>;
  pinnedDmUids: Ref<Set<string>>;
  closeMobileNav: () => void;
  showToast: (message: string, isError?: boolean) => void;
  openConfirmDialog: (options: OpenConfirmDialogOptions) => void;
  t: (key: string, params?: Record<string, unknown>) => string;
}

export interface UseDirectMessagesResult {
  dmContacts: Ref<DirectMessageContact[]>;
  dmContactsLoading: Ref<boolean>;
  dmContactsError: Ref<string>;
  activeDmContact: Ref<DirectMessageContact | null>;
  dmMessages: Ref<DirectMessageItem[]>;
  dmMessagesLoading: Ref<boolean>;
  dmMessagesError: Ref<string>;
  dmNextMaxId: Ref<string | null>;
  dmCanBackfill: Ref<boolean>;
  dmSelfUid: Ref<string | null>;
  dmSearchQuery: Ref<string>;
  newDmModalOpen: Ref<boolean>;
  blockedDmUids: Ref<Set<string>>;
  publicDmBlocked: Ref<boolean | null>;
  blockBusy: Ref<boolean>;
  publicDmBusy: Ref<boolean>;
  dmTarget: Ref<DmDialogTarget | null>;
  dmText: Ref<string>;
  dmSending: Ref<boolean>;
  dmError: Ref<string>;
  loadDmContacts: (accountId: string, refresh?: boolean) => Promise<void>;
  loadDmThread: (
    accountId: string,
    uid: string,
    options?: { refresh?: boolean; backfill?: boolean; appendOlder?: boolean; q?: string },
  ) => Promise<void>;
  selectDmContact: (contact: DirectMessageContact) => Promise<void>;
  openDmForUser: (uid: string, name?: string, avatarUrl?: string) => void;
  openDmForMessageSender: (message: Message) => void;
  openNewDmModal: (presetUid?: string) => void;
  closeNewDmModal: () => void;
  refreshDmBlockStatus: (accountId: string, uids: string[]) => Promise<void>;
  toggleDmBlock: (contact: DirectMessageContact) => Promise<void>;
  onTogglePublicDmBlock: () => void;
  onDestroyAllPublicDms: () => void;
  openDmDialog: (message: Message) => void;
  closeDmDialog: () => void;
  submitDmDialog: () => Promise<void>;
  syncPinnedDmContact: (uid: string, pinned: boolean) => void;
  resetDmAccountState: () => void;
  refreshActiveDmThread: () => void;
  loadMoreActiveDmThread: (backfill: boolean) => void;
  searchActiveDmThread: (q: string) => void;
  onActiveDmSent: () => void;
  refetchDmMessageLive: (accountId: string, messageId: string) => Promise<void>;
  recallDmMessage: (accountId: string, messageId: string) => Promise<void>;
  deleteDmMessage: (accountId: string, messageId: string) => void;
}

export function useDirectMessages(options: UseDirectMessagesOptions): UseDirectMessagesResult {
  const dmContacts = ref<DirectMessageContact[]>([]);
  const dmContactsLoading = ref<boolean>(false);
  const dmContactsError = ref<string>('');
  const activeDmContact = ref<DirectMessageContact | null>(null);
  const dmMessages = ref<DirectMessageItem[]>([]);
  const dmMessagesLoading = ref<boolean>(false);
  const dmMessagesError = ref<string>('');
  const dmNextMaxId = ref<string | null>(null);
  const dmCanBackfill = ref<boolean>(false);
  const dmSelfUid = ref<string | null>(null);
  const dmSearchQuery = ref<string>('');
  const newDmModalOpen = ref<boolean>(false);
  const blockedDmUids = ref<Set<string>>(new Set());
  const publicDmBlocked = ref<boolean | null>(null);
  const blockBusy = ref<boolean>(false);
  const publicDmBusy = ref<boolean>(false);
  const dmTarget = ref<DmDialogTarget | null>(null);
  const dmText = ref<string>('');
  const dmSending = ref<boolean>(false);
  const dmError = ref<string>('');

  let dmThreadController: AbortController | null = null;
  let dmThreadRequestId: number = 0;

  async function refreshDmBlockStatus(accountId: string, uids: string[]): Promise<void> {
    try {
      const res = await checkDirectMessageBlock(accountId, {
        uids: uids.filter((u) => /^\d+$/u.test(u)).slice(0, 50),
        includePublic: true,
      });
      if (options.activeAccountId.value !== accountId) return;
      const nextBlocked = new Set(blockedDmUids.value);
      for (const [uid, status] of Object.entries(res.users)) {
        if (status.blocked) nextBlocked.add(uid);
        else nextBlocked.delete(uid);
      }
      blockedDmUids.value = nextBlocked;
      if (res.publicBlocked !== null) {
        publicDmBlocked.value = res.publicBlocked;
      }
      dmContacts.value = dmContacts.value.map((c) =>
        res.users[c.uid] !== undefined ? { ...c, blocked: res.users[c.uid].blocked } : c,
      );
    } catch {
      /* non-blocking background status check */
    }
  }

  async function toggleDmBlock(contact: DirectMessageContact): Promise<void> {
    const accountId = options.activeAccountId.value;
    if (!accountId || blockBusy.value) return;
    const currentlyBlocked = Boolean(contact.blocked || blockedDmUids.value.has(contact.uid));
    const nextBlocked = !currentlyBlocked;
    blockBusy.value = true;
    try {
      const res = await setDirectMessageBlock(accountId, [contact.uid], nextBlocked);
      if (options.activeAccountId.value !== accountId) return;
      const next = new Set(blockedDmUids.value);
      if (res.blocked) next.add(contact.uid);
      else next.delete(contact.uid);
      blockedDmUids.value = next;
      dmContacts.value = dmContacts.value.map((c) =>
        c.uid === contact.uid ? { ...c, blocked: res.blocked } : c,
      );
      if (activeDmContact.value?.uid === contact.uid) {
        activeDmContact.value = { ...activeDmContact.value, blocked: res.blocked };
      }
      options.showToast(
        options.t(res.blocked ? 'viewer.dmUserBlocked' : 'viewer.dmUserUnblocked', {
          name: contact.screenName || contact.uid,
        }),
      );
    } catch (error: unknown) {
      options.showToast(options.t('viewer.dmBlockFailed', { error: localizedError(error) }), true);
    } finally {
      blockBusy.value = false;
    }
  }

  function onTogglePublicDmBlock(): void {
    const accountId = options.activeAccountId.value;
    if (!accountId || publicDmBusy.value) return;
    const nextBlocked = !Boolean(publicDmBlocked.value);
    const execute = async (): Promise<void> => {
      publicDmBusy.value = true;
      try {
        const res = await setPublicDirectMessageBlock(accountId, nextBlocked);
        if (options.activeAccountId.value !== accountId) return;
        publicDmBlocked.value = res.blocked;
        options.showToast(options.t(res.blocked ? 'viewer.dmPublicBlocked' : 'viewer.dmPublicUnblocked'));
      } catch (error: unknown) {
        options.showToast(options.t('viewer.dmBlockFailed', { error: localizedError(error) }), true);
      } finally {
        publicDmBusy.value = false;
      }
    };
    if (nextBlocked) {
      options.openConfirmDialog({
        title: options.t('viewer.dmPublicBlockAll'),
        message: options.t('viewer.dmPublicBlockConfirm'),
        confirmLabel: options.t('common.confirm'),
        danger: true,
        onConfirm: execute,
      });
    } else {
      void execute();
    }
  }

  function onDestroyAllPublicDms(): void {
    const accountId = options.activeAccountId.value;
    if (!accountId || publicDmBusy.value) return;
    options.openConfirmDialog({
      title: options.t('viewer.dmPublicDestroyAll'),
      message: options.t('viewer.dmPublicDestroyAllConfirm'),
      confirmLabel: options.t('common.delete'),
      danger: true,
      onConfirm: async () => {
        publicDmBusy.value = true;
        try {
          await destroyAllPublicDirectMessages(accountId);
          if (options.activeAccountId.value !== accountId) return;
          dmContacts.value = dmContacts.value.filter((c) => !c.isUnfollowed);
          if (activeDmContact.value?.isUnfollowed) {
            activeDmContact.value = null;
            dmMessages.value = [];
            options.activeMode.value = 'group';
          }
          options.showToast(options.t('viewer.dmPublicDestroyedAll'));
        } catch (error: unknown) {
          options.showToast(
            options.t('viewer.dmPublicDestroyAllFailed', { error: localizedError(error) }),
            true,
          );
        } finally {
          publicDmBusy.value = false;
        }
      },
    });
  }

  async function loadDmContacts(accountId: string, refresh = false): Promise<void> {
    dmContactsLoading.value = true;
    dmContactsError.value = '';
    try {
      const rows = await listDirectMessageContacts(accountId, { count: 100, refresh });
      if (options.activeAccountId.value === accountId) {
        const nextPinned = new Set(options.pinnedDmUids.value);
        for (const row of rows) {
          if (row.pinned) nextPinned.add(row.uid);
        }
        options.pinnedDmUids.value = nextPinned;
        dmContacts.value = rows.map((row) => ({
          ...row,
          pinned: Boolean(row.pinned || nextPinned.has(row.uid)),
          blocked: Boolean(row.blocked || blockedDmUids.value.has(row.uid)),
        }));
        void refreshDmBlockStatus(
          accountId,
          rows.map((r) => r.uid),
        );
      }
    } catch (error: unknown) {
      if (options.activeAccountId.value === accountId) {
        dmContactsError.value = localizedError(error);
      }
    } finally {
      if (options.activeAccountId.value === accountId) {
        dmContactsLoading.value = false;
      }
    }
  }

  async function loadDmThread(
    accountId: string,
    uid: string,
    loadOptions: { refresh?: boolean; backfill?: boolean; appendOlder?: boolean; q?: string } = {},
  ): Promise<void> {
    dmThreadController?.abort();
    const controller: AbortController = new AbortController();
    dmThreadController = controller;
    const requestId: number = ++dmThreadRequestId;
    dmMessagesLoading.value = true;
    dmMessagesError.value = '';
    try {
      const rawMaxId = loadOptions.appendOlder
        ? (dmNextMaxId.value ?? (loadOptions.backfill ? dmMessages.value[0]?.messageId : undefined) ?? undefined)
        : undefined;
      const maxId = rawMaxId && /^\d+$/u.test(rawMaxId) ? rawMaxId : undefined;
      const res = await listDirectMessages(accountId, uid, {
        count: 30,
        maxId,
        refresh: loadOptions.refresh,
        backfill: loadOptions.backfill,
        q: loadOptions.q,
        signal: controller.signal,
      });
      if (
        requestId !== dmThreadRequestId ||
        options.activeAccountId.value !== accountId ||
        activeDmContact.value?.uid !== uid
      ) {
        return;
      }
      if (loadOptions.appendOlder) {
        const seen = new Set(dmMessages.value.map((m) => m.messageId));
        const older = res.messages.filter((m) => !seen.has(m.messageId));
        dmMessages.value = [...older, ...dmMessages.value];
      } else {
        dmMessages.value = res.messages;
      }
      dmNextMaxId.value = res.nextMaxId;
      dmCanBackfill.value = res.canBackfill;
      dmSelfUid.value = res.selfUid;
    } catch (error: unknown) {
      if (controller.signal.aborted || requestId !== dmThreadRequestId) return;
      if (options.activeAccountId.value === accountId && activeDmContact.value?.uid === uid) {
        dmMessagesError.value = localizedError(error);
      }
    } finally {
      if (
        requestId === dmThreadRequestId &&
        options.activeAccountId.value === accountId &&
        activeDmContact.value?.uid === uid
      ) {
        dmMessagesLoading.value = false;
      }
    }
  }

  async function selectDmContact(contact: DirectMessageContact): Promise<void> {
    const accountId = options.activeAccountId.value;
    if (!accountId) return;
    options.activeMode.value = 'dm';
    activeDmContact.value = contact;
    dmMessages.value = [];
    dmNextMaxId.value = null;
    dmSearchQuery.value = '';
    options.closeMobileNav();
    if (!dmContacts.value.some((c) => c.uid === contact.uid)) {
      dmContacts.value = [contact, ...dmContacts.value];
    }
    await loadDmThread(accountId, contact.uid);
    if (contact.unreadCount > 0) {
      void markDirectMessageRead(accountId, contact.uid)
        .then(() => {
          dmContacts.value = dmContacts.value.map((c) =>
            c.uid === contact.uid ? { ...c, unreadCount: 0 } : c,
          );
        })
        .catch(() => undefined);
    }
  }

  function openDmForUser(uid: string, name?: string, avatarUrl?: string): void {
    const trimmed = uid.trim();
    if (!trimmed || !options.activeAccountId.value) return;
    const existing = dmContacts.value.find((c) => c.uid === trimmed);
    const target: DirectMessageContact = existing ?? {
      uid: trimmed,
      screenName: name?.trim() || trimmed,
      avatarUrl: avatarUrl || '',
      lastMessage: '',
      lastMessageTime: Math.floor(Date.now() / 1000),
      unreadCount: 0,
    };
    void selectDmContact(target);
  }

  function openDmForMessageSender(message: Message): void {
    if (!message.senderUid) return;
    openDmForUser(message.senderUid, message.senderName ?? undefined, message.senderAvatarUrl ?? undefined);
  }

  function closeNewDmModal(): void {
    newDmModalOpen.value = false;
  }

  function openNewDmModal(presetUid = ''): void {
    if (presetUid && /^\d+$/u.test(presetUid)) {
      openDmForUser(presetUid);
      return;
    }
    newDmModalOpen.value = true;
  }

  function openDmDialog(message: Message): void {
    const uid: string = message.senderUid?.trim() ?? '';
    if (!uid || !message.accountId) return;
    dmTarget.value = {
      accountId: message.accountId,
      uid,
      name: message.senderName?.trim() || uid,
    };
    dmText.value = '';
    dmError.value = '';
  }

  function closeDmDialog(): void {
    if (dmSending.value) return;
    dmTarget.value = null;
    dmText.value = '';
    dmError.value = '';
  }

  async function submitDmDialog(): Promise<void> {
    const target = dmTarget.value;
    const content: string = dmText.value.trim();
    if (!target || !content || dmSending.value) return;
    dmSending.value = true;
    dmError.value = '';
    try {
      await sendDirectMessage(target.accountId, target.uid, content);
      dmTarget.value = null;
      dmText.value = '';
      void loadDmContacts(target.accountId);
      options.showToast(options.t('viewer.dmSent', { recipient: target.name }));
    } catch (error: unknown) {
      dmError.value = options.t('viewer.dmFailed', { error: localizedError(error) });
    } finally {
      dmSending.value = false;
    }
  }

  function syncPinnedDmContact(uid: string, pinned: boolean): void {
    dmContacts.value = dmContacts.value.map((c) => (c.uid === uid ? { ...c, pinned } : c));
    if (activeDmContact.value?.uid === uid) {
      activeDmContact.value = { ...activeDmContact.value, pinned };
    }
  }

  function resetDmAccountState(): void {
    dmThreadController?.abort();
    activeDmContact.value = null;
    dmContacts.value = [];
    dmMessages.value = [];
    blockedDmUids.value = new Set();
    publicDmBlocked.value = null;
  }

  function refreshActiveDmThread(): void {
    const accountId = options.activeAccountId.value;
    const contact = activeDmContact.value;
    if (!accountId || !contact) return;
    void loadDmThread(accountId, contact.uid, { refresh: true, q: dmSearchQuery.value || undefined });
  }

  function loadMoreActiveDmThread(backfill: boolean): void {
    const accountId = options.activeAccountId.value;
    const contact = activeDmContact.value;
    if (!accountId || !contact) return;
    void loadDmThread(accountId, contact.uid, {
      appendOlder: true,
      backfill,
      q: dmSearchQuery.value || undefined,
    });
  }

  function searchActiveDmThread(q: string): void {
    dmSearchQuery.value = q;
    const accountId = options.activeAccountId.value;
    const contact = activeDmContact.value;
    if (accountId && contact) {
      void loadDmThread(accountId, contact.uid, { q });
    }
  }

  function onActiveDmSent(): void {
    dmSearchQuery.value = '';
    const accountId = options.activeAccountId.value;
    const contact = activeDmContact.value;
    if (accountId && contact) {
      void loadDmThread(accountId, contact.uid);
      void loadDmContacts(accountId);
    }
  }

  async function refetchDmMessageLive(accountId: string, messageId: string): Promise<void> {
    try {
      const fetched = await fetchDirectMessagesLive(accountId, [messageId]);
      if (!fetched.length) {
        options.showToast(options.t('viewer.refetchMessageNotFound'), true);
        return;
      }
      const byId = new Map(fetched.map((m) => [String(m.messageId), m]));
      dmMessages.value = dmMessages.value.map((existing) => {
        const fresh = byId.get(String(existing.messageId));
        return fresh ? { ...existing, ...fresh } : existing;
      });
      options.showToast(options.t('viewer.refetchMessageSuccess', { count: fetched.length }));
    } catch (error: unknown) {
      options.showToast(options.t('viewer.refetchMessageFailed', { error: localizedError(error) }), true);
    }
  }

  async function recallDmMessage(accountId: string, messageId: string): Promise<void> {
    try {
      await recallDirectMessage(accountId, messageId);
      dmMessages.value = dmMessages.value.map((m) =>
        String(m.messageId) === messageId ? { ...m, isRecalled: true } : m,
      );
      options.showToast(options.t('viewer.dmRecallSuccess'));
    } catch (error: unknown) {
      options.showToast(options.t('viewer.dmRecallFailed', { error: localizedError(error) }), true);
    }
  }

  function deleteDmMessage(accountId: string, messageId: string): void {
    options.openConfirmDialog({
      title: options.t('viewer.dmDeleteMessage'),
      message: options.t('viewer.dmDeleteConfirm'),
      confirmLabel: options.t('common.delete'),
      danger: true,
      onConfirm: async () => {
        try {
          await deleteDirectMessage(accountId, messageId);
          dmMessages.value = dmMessages.value.filter((m) => String(m.messageId) !== messageId);
          options.showToast(options.t('viewer.dmDeleteSuccess'));
        } catch (error: unknown) {
          options.showToast(options.t('viewer.dmDeleteFailed', { error: localizedError(error) }), true);
        }
      },
    });
  }

  onBeforeUnmount(() => {
    dmThreadController?.abort();
  });

  return {
    dmContacts,
    dmContactsLoading,
    dmContactsError,
    activeDmContact,
    dmMessages,
    dmMessagesLoading,
    dmMessagesError,
    dmNextMaxId,
    dmCanBackfill,
    dmSelfUid,
    dmSearchQuery,
    newDmModalOpen,
    blockedDmUids,
    publicDmBlocked,
    blockBusy,
    publicDmBusy,
    dmTarget,
    dmText,
    dmSending,
    dmError,
    loadDmContacts,
    loadDmThread,
    selectDmContact,
    openDmForUser,
    openDmForMessageSender,
    openNewDmModal,
    closeNewDmModal,
    refreshDmBlockStatus,
    toggleDmBlock,
    onTogglePublicDmBlock,
    onDestroyAllPublicDms,
    openDmDialog,
    closeDmDialog,
    submitDmDialog,
    syncPinnedDmContact,
    resetDmAccountState,
    refreshActiveDmThread,
    loadMoreActiveDmThread,
    searchActiveDmThread,
    onActiveDmSent,
    refetchDmMessageLive,
    recallDmMessage,
    deleteDmMessage,
  };
}
