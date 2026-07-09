import { ref, onUnmounted } from 'vue';
import { fetchJson } from '../utils/api';
import type { HistoryJob, HistoryJobUpdateEvent, Message } from '../types';
import { translate } from '../i18n';

const INITIAL_LIMIT = 120;
const PAGE_SIZE = 80;

function compareMessages(a: Message, b: Message): number {
  const timeA = Number(a.messageTime ?? 0);
  const timeB = Number(b.messageTime ?? 0);
  if (timeA !== timeB) return timeA - timeB;
  const idA = BigInt(String(a.messageId));
  const idB = BigInt(String(b.messageId));
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

export function useMessages() {
  const messages = ref<Message[]>([]);
  const oldestId = ref<string | null>(null);
  const newestId = ref<string | null>(null);
  const loadingOlder = ref(false);
  const loadingNewer = ref(false);
  const initialLoading = ref(false);
  const hasMoreHistory = ref(true);
  const historyHint = ref('');
  const pendingHistoryJobId = ref<number | null>(null);

  // Bumped on every reset (i.e. account/group switch). Each async load captures
  // the generation at its start and discards its result if a switch happened
  // mid-flight — otherwise a slow loadOlder could merge a previous group's
  // messages into the newly-selected group's list.
  let generation = 0;

  function reset(): void {
    generation += 1;
    messages.value = [];
    oldestId.value = null;
    newestId.value = null;
    hasMoreHistory.value = true;
    historyHint.value = '';
    pendingHistoryJobId.value = null;
  }

  let hintTimer: ReturnType<typeof setTimeout> | null = null;
  function setHint(msg: string, ttlMs = 3000): void {
    if (hintTimer !== null) clearTimeout(hintTimer);
    historyHint.value = msg;
    if (ttlMs > 0) hintTimer = setTimeout(() => { historyHint.value = ''; hintTimer = null; }, ttlMs);
  }

  onUnmounted(() => {
    if (hintTimer !== null) clearTimeout(hintTimer);
  });

  function setMessages(incoming: Message[], mode: 'replace' | 'merge'): void {
    if (mode === 'replace') {
      messages.value = [...incoming].sort(compareMessages);
    } else {
      const merged = new Map(messages.value.map((m) => [String(m.messageId), m]));
      for (const m of incoming) merged.set(String(m.messageId), m);
      messages.value = [...merged.values()].sort(compareMessages);
    }
    oldestId.value = messages.value[0]?.messageId ?? null;
    newestId.value = messages.value.at(-1)?.messageId ?? null;
  }

  async function fetchWindow(
    accountId: string,
    groupId: string,
    opts: { focusMessageId?: string | null; searchQuery?: string } = {},
  ): Promise<void> {
    const gen = generation;
    initialLoading.value = true;
    try {
      if (opts.searchQuery) {
        const params = new URLSearchParams({ accountId, groupId, q: opts.searchQuery, limit: String(INITIAL_LIMIT) });
        const data = await fetchJson<{ messages: Message[] }>(`/api/v1/messages?${params.toString()}`);
        if (gen !== generation) return;
        setMessages(data.messages ?? [], 'replace');
        return;
      }
      if (opts.focusMessageId) {
        const params = new URLSearchParams({ accountId, groupId, messageId: opts.focusMessageId });
        const data = await fetchJson<{ messages: Message[] }>(`/api/v1/messages/context?${params.toString()}`);
        if (gen !== generation) return;
        setMessages(data.messages ?? [], 'replace');
        return;
      }
      const params = new URLSearchParams({ accountId, groupId, limit: String(INITIAL_LIMIT) });
      const data = await fetchJson<{ messages: Message[] }>(`/api/v1/messages/window?${params.toString()}`);
      if (gen !== generation) return;
      setMessages(data.messages ?? [], 'replace');
    } finally {
      // Only clear if no newer load superseded this one (which owns the flag).
      if (gen === generation) initialLoading.value = false;
    }
  }

  async function loadOlder(accountId: string, groupId: string): Promise<{ snapshot: { previousHeight: number; previousTop: number } | null }> {
    if (loadingOlder.value || !hasMoreHistory.value || !oldestId.value) return { snapshot: null };

    const gen = generation;
    loadingOlder.value = true;
    try {
      const params = new URLSearchParams({ accountId, groupId, beforeMessageId: oldestId.value, limit: String(PAGE_SIZE) });
      const data = await fetchJson<{ messages: Message[] }>(`/api/v1/messages/window?${params.toString()}`);
      if (gen !== generation) return { snapshot: null }; // group switched mid-fetch
      let older = data.messages ?? [];

      if (!older.length) {
        if (pendingHistoryJobId.value !== null) return { snapshot: null }; // already waiting
        const result = await fetchJson<{ ok?: boolean; job?: HistoryJob }>(
          '/api/history/jobs',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accountId, groupId, count: PAGE_SIZE, pages: 1 }),
          },
        );
        if (!result.ok || !result.job) {
          historyHint.value = translate('viewer.historySubmitFailed');
          return { snapshot: null };
        }
        pendingHistoryJobId.value = result.job.id;
        historyHint.value = result.job.status === 'running'
          ? translate('viewer.historyLoading')
          : translate('viewer.historySubmitted');
        return { snapshot: null };
      }

      if (older.length) {
        historyHint.value = '';
        setMessages(older, 'merge');
        return { snapshot: null }; // caller captures snapshot before calling loadOlder
      }
    } catch (error) {
      console.error('load older history failed', error);
    } finally {
      loadingOlder.value = false;
    }
    return { snapshot: null };
  }

  function handleHistoryJobUpdate(event: HistoryJobUpdateEvent, accountId: string, groupId: string): { shouldRefresh: boolean } {
    if (event.accountId !== accountId || event.groupId !== groupId) return { shouldRefresh: false };
    if (pendingHistoryJobId.value == null) return { shouldRefresh: false };
    if (event.id !== pendingHistoryJobId.value) return { shouldRefresh: false };

    if (event.status === 'queued' || event.status === 'running') {
      loadingOlder.value = true;
      pendingHistoryJobId.value = event.id;
      historyHint.value = event.status === 'running' ? translate('viewer.historyLoading') : translate('viewer.historyQueued');
      return { shouldRefresh: false };
    }

    loadingOlder.value = false;
    pendingHistoryJobId.value = null;

    if (event.status === 'failed') {
      historyHint.value = translate('viewer.historyFailed', { error: event.error ?? translate('viewer.unknownError') });
      return { shouldRefresh: false };
    }

    if (event.exhausted) {
      hasMoreHistory.value = false;
      historyHint.value = translate('viewer.noEarlierMessages');
      return { shouldRefresh: Boolean(event.fetchedCount) };
    }

    historyHint.value = '';
    return { shouldRefresh: Boolean(event.fetchedCount) };
  }

  async function loadNewer(accountId: string, groupId: string): Promise<boolean> {
    if (loadingNewer.value || !newestId.value) return false;
    const gen = generation;
    loadingNewer.value = true;
    try {
      const params = new URLSearchParams({ accountId, groupId, afterMessageId: newestId.value, limit: String(PAGE_SIZE) });
      const data = await fetchJson<{ messages: Message[] }>(`/api/v1/messages/window?${params.toString()}`);
      if (gen !== generation) return false; // group switched mid-fetch
      const newer = data.messages ?? [];
      if (newer.length) {
        setMessages(newer, 'merge');
        return true;
      }
    } catch (error) {
      console.error('load newer messages failed', error);
    } finally {
      loadingNewer.value = false;
    }
    return false;
  }

  return {
    messages,
    oldestId,
    newestId,
    loadingOlder,
    loadingNewer,
    initialLoading,
    hasMoreHistory,
    historyHint,
    pendingHistoryJobId,
    reset,
    setMessages,
    setHint,
    fetchWindow,
    loadOlder,
    handleHistoryJobUpdate,
    loadNewer,
  };
}
