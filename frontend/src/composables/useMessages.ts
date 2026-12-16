import { compareMessageId } from '../utils/message-id';
import { ref, shallowRef, onUnmounted, type Ref } from 'vue';
import {
  listMessages,
  messageContext,
  messageWindow,
  messagesByKeys,
  type MessagePage,
  type SearchExecutionMetadata,
} from '../api/messages';
import { createLatestTask } from '../utils/latest-task';
import { requestHistoryPage } from '../api/jobs';
import {
  buildSearchParams,
  defaultSearchFilters,
  isRelevanceSearch,
} from './useSearch';
import type {
  HistoryJobUpdateEvent,
  Message,
  SearchFilterOptions,
  SearchMatch,
  ScrollSnapshot,
} from '../types';
import { translate } from '../i18n';

const INITIAL_LIMIT = 120 satisfies number;
const PAGE_SIZE = 80 satisfies number;

export interface LoadOlderResult {
  snapshot: ScrollSnapshot | null;
}

export interface MessagesComposable {
  messages: Ref<Message[]>;
  oldestId: Ref<string | null>;
  newestId: Ref<string | null>;
  loadingOlder: Ref<boolean>;
  loadingNewer: Ref<boolean>;
  initialLoading: Ref<boolean>;
  hasMoreHistory: Ref<boolean>;
  historyHint: Ref<string>;
  pendingHistoryJobId: Ref<number | null>;
  activeSearchQuery: Ref<string>;
  activeSearchOptions: Ref<SearchFilterOptions | null>;
  searchMetadata: Ref<SearchExecutionMetadata | null>;
  hasMoreSearchResults: Ref<boolean>;
  loadingMoreSearch: Ref<boolean>;
  reset: () => void;
  setMessages: (incoming: Message[], mode: 'replace' | 'merge', preserveOrder?: boolean) => void;
  setHint: (msg: string, ttlMs?: number) => void;
  fetchWindow: (
    accountId: string,
    groupId: string,
    opts?: {
      focusMessageId?: string | null;
      searchQuery?: string;
      searchOptions?: Partial<SearchFilterOptions> | null;
      focusSearch?: SearchMatch;
    },
  ) => Promise<void>;
  loadOlder: (accountId: string, groupId: string) => Promise<LoadOlderResult>;
  loadMoreSearch: (accountId: string, groupId: string | null) => Promise<void>;
  handleHistoryJobUpdate: (
    event: HistoryJobUpdateEvent,
    accountId: string,
    groupId: string,
  ) => { shouldRefresh: boolean };
  loadNewer: (accountId: string, groupId: string, catchUp?: boolean) => Promise<boolean>;
  refreshQuotes: () => Promise<void>;
}

function msgCompositeKey(m: Message): string {
  return `${m.accountId}\0${m.groupId}\0${m.messageId}`;
}

function compareMessages(a: Message, b: Message): number {
  const timeA: number = Number(a.messageTime ?? 0);
  const timeB: number = Number(b.messageTime ?? 0);
  if (timeA !== timeB) return timeA - timeB;
  return (
    compareMessageId(a.messageId, b.messageId) ||
    (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0) ||
    (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0) ||
    (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0)
  );
}

export function useMessages(): MessagesComposable {
  const messages: Ref<Message[]> = shallowRef<Message[]>([]);
  const oldestId: Ref<string | null> = ref<string | null>(null);
  const newestId: Ref<string | null> = ref<string | null>(null);
  const loadingOlder: Ref<boolean> = ref<boolean>(false);
  const loadingNewer: Ref<boolean> = ref<boolean>(false);
  const initialLoading: Ref<boolean> = ref<boolean>(false);
  const hasMoreHistory: Ref<boolean> = ref<boolean>(true);
  const historyHint: Ref<string> = ref<string>('');
  const pendingHistoryJobId: Ref<number | null> = ref<number | null>(null);
  const activeSearchQuery: Ref<string> = ref<string>('');
  const activeSearchOptions: Ref<SearchFilterOptions | null> = ref<SearchFilterOptions | null>(null);
  const searchMetadata: Ref<SearchExecutionMetadata | null> = ref<SearchExecutionMetadata | null>(null);
  const searchNextCursor: Ref<string | null> = ref<string | null>(null);
  const hasMoreSearchResults: Ref<boolean> = ref<boolean>(false);
  const loadingMoreSearch: Ref<boolean> = ref<boolean>(false);

  // Bumped on every reset (i.e. account/group switch). Each async load captures
  // the generation at its start and discards its result if a switch happened
  // mid-flight — otherwise a slow loadOlder could merge a previous group's
  // messages into the newly-selected group's list.
  let generation: number = 0;
  let newerRequest: Promise<boolean> | null = null;
  let searchController: AbortController = new AbortController();
  let windowController: AbortController = new AbortController();
  let hintTimer: ReturnType<typeof setTimeout> | null = null;
  const quoteKey = (message: Message): string =>
    JSON.stringify([message.accountId, message.groupId, message.messageId]);
  const quoteRefresh: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
    createLatestTask({
      load: async (signal) => {
        const keys: { accountId: string; groupId: string; messageId: string }[] = messages.value
          .filter((m) => m.quote)
          .map(({ accountId, groupId, messageId }) => ({ accountId, groupId, messageId }));
        const refreshed: Message[] = [];
        for (let offset: number = 0; offset < keys.length; offset += 200) {
          if (signal.aborted) break;
          refreshed.push(...(await messagesByKeys(keys.slice(offset, offset + 200), signal)));
        }
        return refreshed;
      },
      commit: (rows) => {
        const byKey: Map<string, Message> = new Map(rows.map((row) => [quoteKey(row), row]));
        // Update only derived quotes: preserve loaded history, search highlights,
        // order and the current scroll position.
        messages.value = messages.value.map((message) => {
          const row: Message | undefined = byKey.get(quoteKey(message));
          return row ? { ...message, quote: row.quote } : message;
        });
      },
      error: (error) => {
        console.error('refresh quotes failed', error);
      },
    });

  function reset(): void {
    searchController.abort();
    searchController = new AbortController();
    windowController.abort();
    windowController = new AbortController();
    quoteRefresh.cancel();
    generation += 1;
    newerRequest = null;
    // A reset can happen while an older request is still in flight (for
    // example when switching groups quickly). Clear the visible busy state
    // immediately; the generation checks below keep the old request from
    // changing flags owned by a newer selection when it eventually settles.
    loadingOlder.value = false;
    loadingNewer.value = false;
    loadingMoreSearch.value = false;
    initialLoading.value = false;
    if (hintTimer !== null) {
      clearTimeout(hintTimer);
      hintTimer = null;
    }
    messages.value = [];
    oldestId.value = null;
    newestId.value = null;
    hasMoreHistory.value = true;
    historyHint.value = '';
    pendingHistoryJobId.value = null;
    activeSearchQuery.value = '';
    activeSearchOptions.value = null;
    searchMetadata.value = null;
    searchNextCursor.value = null;
    hasMoreSearchResults.value = false;
  }

  function setHint(msg: string, ttlMs = 3000): void {
    if (hintTimer !== null) clearTimeout(hintTimer);
    historyHint.value = msg;
    if (ttlMs > 0)
      hintTimer = setTimeout(() => {
        historyHint.value = '';
        hintTimer = null;
      }, ttlMs);
  }

  onUnmounted(() => {
    generation++;
    searchController.abort();
    windowController.abort();
    quoteRefresh.cancel();
    if (hintTimer !== null) clearTimeout(hintTimer);
  });

  function setMessages(incoming: Message[], mode: 'replace' | 'merge', preserveOrder = false): void {
    if (preserveOrder) {
      if (mode === 'replace') {
        messages.value = [...incoming];
      } else if (incoming.length) {
        const seen = new Set(messages.value.map((m) => `${m.accountId}\0${m.groupId}\0${m.messageId}`));
        const appended = incoming.filter((m) => !seen.has(`${m.accountId}\0${m.groupId}\0${m.messageId}`));
        if (appended.length) messages.value = [...messages.value, ...appended];
      }
      oldestId.value = messages.value[0]?.messageId ?? null;
      newestId.value = messages.value.at(-1)?.messageId ?? null;
      return;
    }
    if (mode === 'replace') {
      messages.value = [...incoming].sort(compareMessages);
    } else if (!incoming.length) {
      return;
    } else {
      const existing: Message[] = messages.value;
      if (!existing.length) {
        messages.value = [...incoming].sort(compareMessages);
      } else {
        const sortedIncoming: Message[] =
          incoming.length > 1 ? [...incoming].sort(compareMessages) : incoming;
        let hasIncomingDupes: boolean = false;
        for (let i: number = 1; i < sortedIncoming.length; i++) {
          if (msgCompositeKey(sortedIncoming[i]) === msgCompositeKey(sortedIncoming[i - 1])) {
            hasIncomingDupes = true;
            break;
          }
        }
        if (!hasIncomingDupes && compareMessages(existing[existing.length - 1], sortedIncoming[0]) < 0) {
          messages.value = [...existing, ...sortedIncoming];
        } else if (
          !hasIncomingDupes &&
          compareMessages(sortedIncoming[sortedIncoming.length - 1], existing[0]) < 0
        ) {
          messages.value = [...sortedIncoming, ...existing];
        } else {
          const merged: Map<string, Message> = new Map<string, Message>(
            existing.map((message) => [msgCompositeKey(message), message]),
          );
          for (const m of incoming) merged.set(msgCompositeKey(m), m);
          messages.value = [...merged.values()].sort(compareMessages);
        }
      }
    }
    oldestId.value = messages.value[0]?.messageId ?? null;
    newestId.value = messages.value.at(-1)?.messageId ?? null;
  }

  async function fetchWindow(
    accountId: string,
    groupId: string,
    opts: {
      focusMessageId?: string | null;
      searchQuery?: string;
      searchOptions?: Partial<SearchFilterOptions> | null;
      focusSearch?: SearchMatch;
    } = {},
  ): Promise<void> {
    const gen: number = generation;
    initialLoading.value = true;
    try {
      if (opts.searchQuery) {
        const resolvedOpts: SearchFilterOptions = { ...defaultSearchFilters(), ...opts.searchOptions };
        activeSearchQuery.value = opts.searchQuery;
        activeSearchOptions.value = resolvedOpts;
        const params = buildSearchParams({
          accountId,
          groupId,
          query: opts.searchQuery,
          limit: INITIAL_LIMIT,
          filters: resolvedOpts,
          preview: false,
        });
        const data: MessagePage<Message> = await listMessages(params, { signal: searchController.signal });
        if (gen !== generation) return;
        searchNextCursor.value = data.nextCursor;
        hasMoreSearchResults.value = Boolean(data.nextCursor);
        searchMetadata.value = data.search;
        // Relevance searches keep best-first order; chronological searches display oldest-to-newest with latest at bottom.
        const relevance = isRelevanceSearch(resolvedOpts);
        setMessages(data.messages, 'replace', relevance);
        return;
      }
      activeSearchQuery.value = '';
      activeSearchOptions.value = null;
      searchMetadata.value = null;
      searchNextCursor.value = null;
      hasMoreSearchResults.value = false;
      if (opts.focusMessageId) {
        const params: URLSearchParams = new URLSearchParams({
          accountId,
          groupId,
          messageId: opts.focusMessageId,
        });
        const data: Message[] = await messageContext(params, { signal: windowController.signal });
        if (gen !== generation) return;
        const contextMessages: Message[] = data.map(
          (message: Message): Message =>
            String(message.messageId) === opts.focusMessageId && opts.focusSearch
              ? { ...message, search: opts.focusSearch }
              : message,
        );
        setMessages(contextMessages, 'replace');
        return;
      }
      const params: URLSearchParams = new URLSearchParams({
        accountId,
        groupId,
        limit: String(INITIAL_LIMIT),
      });
      const data: Message[] = await messageWindow(params, { signal: windowController.signal });
      if (gen !== generation) return;
      setMessages(data, 'replace');
    } catch (error: unknown) {
      if (gen === generation) throw error;
    } finally {
      // Only clear if no newer load superseded this one (which owns the flag).
      if (gen === generation) initialLoading.value = false;
    }
  }

  async function loadOlder(accountId: string, groupId: string): Promise<LoadOlderResult> {
    if (loadingOlder.value || !hasMoreHistory.value || !oldestId.value) return { snapshot: null };

    const gen: number = generation;
    loadingOlder.value = true;
    try {
      if (activeSearchQuery.value) {
        if (isRelevanceSearch(activeSearchOptions.value)) {
          return { snapshot: null };
        }
        if (!searchNextCursor.value) {
          hasMoreHistory.value = false;
          hasMoreSearchResults.value = false;
          return { snapshot: null };
        }
        const scopeGroupId =
          activeSearchOptions.value?.scope === 'account' ? null : groupId || null;
        const params = buildSearchParams({
          accountId,
          groupId: scopeGroupId,
          query: activeSearchQuery.value,
          limit: PAGE_SIZE,
          filters: activeSearchOptions.value,
          preview: false,
          cursor: searchNextCursor.value,
        });
        const data: MessagePage<Message> = await listMessages(params, { signal: searchController.signal });
        if (gen !== generation) return { snapshot: null };
        searchNextCursor.value = data.nextCursor;
        hasMoreSearchResults.value = Boolean(data.nextCursor);
        if (data.search) searchMetadata.value = data.search;
        if (data.messages.length) {
          setMessages(data.messages, 'merge', false);
        } else {
          hasMoreHistory.value = false;
          hasMoreSearchResults.value = false;
        }
        return { snapshot: null };
      }

      const params: URLSearchParams = new URLSearchParams({
        accountId,
        groupId,
        beforeMessageId: oldestId.value,
        limit: String(PAGE_SIZE),
      });
      const data: Message[] = await messageWindow(params, { signal: windowController.signal });
      if (gen !== generation) return { snapshot: null }; // group switched mid-fetch
      let older: Message[] = data;

      if (!older.length) {
        if (pendingHistoryJobId.value !== null) return { snapshot: null }; // already waiting
        const result: Awaited<ReturnType<typeof requestHistoryPage>> = await requestHistoryPage(
          accountId,
          groupId,
          PAGE_SIZE,
          1,
        );
        if (gen !== generation) return { snapshot: null };
        if (!result.ok || !result.job) {
          historyHint.value = translate('viewer.historySubmitFailed');
          return { snapshot: null };
        }
        pendingHistoryJobId.value = result.job.id;
        historyHint.value =
          result.job.status === 'running'
            ? translate('viewer.historyLoading')
            : translate('viewer.historySubmitted');
        return { snapshot: null };
      }

      if (older.length) {
        historyHint.value = '';
        setMessages(older, 'merge');
        return { snapshot: null };
      }
    } catch (error: unknown) {
      if (gen === generation) console.error('load older history failed', error);
    } finally {
      if (gen === generation) loadingOlder.value = false;
    }
    return { snapshot: null };
  }

  async function loadMoreSearch(accountId: string, groupId: string | null): Promise<void> {
    if (
      loadingMoreSearch.value ||
      !activeSearchQuery.value ||
      !searchNextCursor.value
    ) {
      return;
    }
    const gen: number = generation;
    loadingMoreSearch.value = true;
    try {
      const params = buildSearchParams({
        accountId,
        groupId,
        query: activeSearchQuery.value,
        limit: PAGE_SIZE,
        filters: activeSearchOptions.value,
        preview: false,
        cursor: searchNextCursor.value,
      });
      const data: MessagePage<Message> = await listMessages(params, { signal: searchController.signal });
      if (gen !== generation) return;
      searchNextCursor.value = data.nextCursor;
      hasMoreSearchResults.value = Boolean(data.nextCursor);
      if (data.search) searchMetadata.value = data.search;
      if (data.messages.length) {
        setMessages(data.messages, 'merge', isRelevanceSearch(activeSearchOptions.value));
      } else {
        hasMoreSearchResults.value = false;
      }
    } catch (error: unknown) {
      if (gen === generation) console.error('load more search results failed', error);
    } finally {
      if (gen === generation) loadingMoreSearch.value = false;
    }
  }

  function handleHistoryJobUpdate(
    event: HistoryJobUpdateEvent,
    accountId: string,
    groupId: string,
  ): { shouldRefresh: boolean } {
    if (event.accountId !== accountId || event.groupId !== groupId) return { shouldRefresh: false };
    if (pendingHistoryJobId.value == null) return { shouldRefresh: false };
    if (event.id !== pendingHistoryJobId.value) return { shouldRefresh: false };

    if (event.status === 'queued' || event.status === 'running') {
      loadingOlder.value = true;
      pendingHistoryJobId.value = event.id;
      historyHint.value =
        event.status === 'running' ? translate('viewer.historyLoading') : translate('viewer.historyQueued');
      return { shouldRefresh: false };
    }

    loadingOlder.value = false;
    pendingHistoryJobId.value = null;

    if (event.status === 'failed') {
      historyHint.value = translate('viewer.historyFailed', {
        error: event.error ?? translate('viewer.unknownError'),
      });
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

  async function loadNewer(accountId: string, groupId: string, catchUp = false): Promise<boolean> {
    const gen: number = generation;
    if (newerRequest) {
      const changed: boolean = await newerRequest;
      if (!catchUp || gen !== generation) return changed;
    }
    if (initialLoading.value || gen !== generation) return false;
    const request: Promise<boolean> = readNewer(accountId, groupId, catchUp);
    newerRequest = request;
    try {
      return await request;
    } finally {
      if (newerRequest === request) newerRequest = null;
    }
  }

  async function readNewer(accountId: string, groupId: string, catchUp: boolean): Promise<boolean> {
    if (!newestId.value) {
      await fetchWindow(accountId, groupId);
      return messages.value.length > 0;
    }
    const gen: number = generation;
    loadingNewer.value = true;
    try {
      let changed: boolean = false;
      do {
        const anchor: string = newestId.value!;
        const params: URLSearchParams = new URLSearchParams({
          accountId,
          groupId,
          afterMessageId: anchor,
          limit: String(PAGE_SIZE),
        });
        const lastTime: number | null | undefined = messages.value.at(-1)?.messageTime;
        if (lastTime != null) params.set('afterMessageTime', String(lastTime));
        const newer: Message[] = await messageWindow(params, { signal: windowController.signal });
        if (gen !== generation || !newer.length) return changed;
        setMessages(newer, 'merge');
        changed = true;
        if (newer.length < PAGE_SIZE || newestId.value === anchor) break;
      } while (catchUp);
      return changed;
    } catch (error: unknown) {
      if (gen === generation) console.error('load newer messages failed', error);
    } finally {
      if (gen === generation) loadingNewer.value = false;
    }
    return false;
  }

  return {
    refreshQuotes: quoteRefresh.refresh,
    messages,
    oldestId,
    newestId,
    loadingOlder,
    loadingNewer,
    initialLoading,
    hasMoreHistory,
    historyHint,
    pendingHistoryJobId,
    activeSearchQuery,
    activeSearchOptions,
    searchMetadata,
    hasMoreSearchResults,
    loadingMoreSearch,
    reset,
    setMessages,
    setHint,
    fetchWindow,
    loadOlder,
    loadMoreSearch,
    handleHistoryJobUpdate,
    loadNewer,
  };
}
