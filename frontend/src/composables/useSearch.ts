import { ref, onUnmounted, type Ref } from 'vue';
import { searchMessages } from '../api/messages';
import type { SearchResult } from '../types';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';

export interface SearchComposable {
  query: Ref<string>;
  results: Ref<SearchResult[]>;
  dropdownVisible: Ref<boolean>;
  searching: Ref<boolean>;
  searchError: Ref<string>;
  hideDropdown: () => void;
  scheduleSearch: (accountId: string, groupId: string | null) => void;
  search: (accountId: string, groupId: string | null) => Promise<void>;
}

export function useSearch(): SearchComposable {
  const query: Ref<string> = ref('');
  const results = ref<SearchResult[]>([]);
  const dropdownVisible: Ref<boolean> = ref(false);
  const searching: Ref<boolean> = ref(false);
  const searchError: Ref<string> = ref('');
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSearchKey: string = '';
  let scope: { accountId: string; groupId: string | null; keyword: string } = {
    accountId: '',
    groupId: null as string | null,
    keyword: '',
  };
  let inFlight: Promise<SearchResult[]> | undefined;
  const task: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
    createLatestTask({
      load: async (signal) => {
        if (inFlight) await inFlight.catch(() => undefined);
        signal.throwIfAborted();
        searching.value = true;
        const params: URLSearchParams = new URLSearchParams({
          accountId: scope.accountId,
          q: scope.keyword,
          limit: '100',
          order: 'desc',
        });
        if (scope.groupId) params.set('groupId', scope.groupId);
        inFlight = searchMessages(params, signal);
        try {
          return await inFlight;
        } finally {
          inFlight = undefined;
          if (!signal.aborted) searching.value = false;
        }
      },
      commit: (messages) => {
        searching.value = false;
        results.value = messages;
        searchError.value = '';
        dropdownVisible.value = true;
      },
      error: (error) => {
        searching.value = false;
        results.value = [];
        searchError.value = localizedError(error);
        dropdownVisible.value = true;
        lastSearchKey = '';
      },
    });

  function cancelTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }
  function hideDropdown(): void {
    cancelTimer();
    task.cancel();
    searching.value = false;
    dropdownVisible.value = false;
    searchError.value = '';
    results.value = [];
    lastSearchKey = '';
  }
  onUnmounted(hideDropdown);

  async function search(accountId: string, groupId: string | null): Promise<void> {
    cancelTimer();
    const keyword: string = query.value.trim();
    if (!keyword || !accountId) {
      hideDropdown();
      return;
    }
    const key: string = JSON.stringify([accountId, groupId, keyword]);
    if (key === lastSearchKey) return;
    lastSearchKey = key;
    scope = { accountId, groupId, keyword };
    await task.run();
  }

  function scheduleSearch(accountId: string, groupId: string | null): void {
    // Invalidate immediately, not after the debounce: an older response must
    // never repopulate suggestions under the newly typed query.
    hideDropdown();
    if (!query.value.trim() || !accountId) return;
    timer = setTimeout(() => {
      timer = null;
      void search(accountId, groupId);
    }, 250);
  }
  return { query, results, dropdownVisible, searching, searchError, hideDropdown, scheduleSearch, search };
}
