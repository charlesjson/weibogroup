import { ref } from 'vue';
import { fetchJson } from '../utils/api';
import type { Message } from '../types';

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
  const hasMoreHistory = ref(true);
  const historyHint = ref('');

  function reset(): void {
    messages.value = [];
    oldestId.value = null;
    newestId.value = null;
    hasMoreHistory.value = true;
    historyHint.value = '';
  }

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
    if (opts.focusMessageId) {
      const params = new URLSearchParams({ accountId, groupId, messageId: opts.focusMessageId });
      const data = await fetchJson<{ messages: Message[] }>(`/api/message-context?${params.toString()}`);
      setMessages(data.messages ?? [], 'replace');
      return;
    }
    if (opts.searchQuery) {
      const params = new URLSearchParams({ accountId, groupId, q: opts.searchQuery, limit: String(INITIAL_LIMIT) });
      const data = await fetchJson<{ messages: Message[] }>(`/api/messages?${params.toString()}`);
      setMessages(data.messages ?? [], 'replace');
      return;
    }
    const params = new URLSearchParams({ accountId, groupId, limit: String(INITIAL_LIMIT) });
    const data = await fetchJson<{ messages: Message[] }>(`/api/messages/window?${params.toString()}`);
    setMessages(data.messages ?? [], 'replace');
  }

  async function loadOlder(accountId: string, groupId: string): Promise<{ snapshot: { previousHeight: number; previousTop: number } | null }> {
    if (loadingOlder.value || !hasMoreHistory.value || !oldestId.value) return { snapshot: null };

    loadingOlder.value = true;
    try {
      const params = new URLSearchParams({ accountId, groupId, beforeMessageId: oldestId.value, limit: String(PAGE_SIZE) });
      let data = await fetchJson<{ messages: Message[] }>(`/api/messages/window?${params.toString()}`);
      let older = data.messages ?? [];

      if (!older.length) {
        const result = await fetchJson<{ ok?: boolean; fetched?: number; exhausted?: boolean; error?: string }>(
          '/api/messages/history-more',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accountId, groupId, count: PAGE_SIZE }),
          },
        );
        if (result.ok === false) {
          historyHint.value = `历史抓取失败：${result.error ?? '未知错误'}，可稍后再试`;
          return { snapshot: null };
        }
        if (!result.fetched || result.exhausted) {
          hasMoreHistory.value = false;
          historyHint.value = '已经没有更早的消息了';
        } else {
          historyHint.value = '';
        }
        data = await fetchJson<{ messages: Message[] }>(`/api/messages/window?${params.toString()}`);
        older = data.messages ?? [];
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

  async function loadNewer(accountId: string, groupId: string): Promise<boolean> {
    if (loadingNewer.value || !newestId.value) return false;
    loadingNewer.value = true;
    try {
      const params = new URLSearchParams({ accountId, groupId, afterMessageId: newestId.value, limit: String(PAGE_SIZE) });
      const data = await fetchJson<{ messages: Message[] }>(`/api/messages/window?${params.toString()}`);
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
    hasMoreHistory,
    historyHint,
    reset,
    setMessages,
    fetchWindow,
    loadOlder,
    loadNewer,
  };
}
