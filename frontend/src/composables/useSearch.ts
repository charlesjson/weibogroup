import { ref, onUnmounted, type Ref } from 'vue';
import { searchMessages } from '../api/messages';
import type { SearchResult } from '../types';

export interface SearchComposable {
  query: Ref<string>;
  results: Ref<SearchResult[]>;
  dropdownVisible: Ref<boolean>;
  hideDropdown: () => void;
  scheduleSearch: (accountId: string, groupId: string | null) => void;
  search: (accountId: string, groupId: string | null) => Promise<void>;
}

export function useSearch(): SearchComposable {
  const query: Ref<string> = ref<string>('');
  const results: Ref<SearchResult[]> = ref<SearchResult[]>([]);
  const dropdownVisible: Ref<boolean> = ref<boolean>(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let requestToken = 0;
  let lastSearchKey = '';
  let requestController: AbortController | null = null;

  onUnmounted(() => {
    cancelSearch();
  });

  function cancelSearch(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    requestToken += 1;
    requestController?.abort();
    requestController = null;
  }

  function hideDropdown(): void {
    cancelSearch();
    dropdownVisible.value = false;
    results.value = [];
    lastSearchKey = '';
  }

  async function search(accountId: string, groupId: string | null): Promise<void> {
    const keyword: string = query.value.trim();
    if (!keyword || !accountId) {
      hideDropdown();
      return;
    }
    const searchKey: string = `${accountId}|${groupId ?? ''}|${keyword}`;
    if (searchKey === lastSearchKey) return;
    lastSearchKey = searchKey;
    requestController?.abort();
    const token: number = ++requestToken;
    const controller = new AbortController();
    requestController = controller;
    const params: URLSearchParams = new URLSearchParams({ accountId, q: keyword, limit: '100', order: 'desc' });
    if (groupId) params.set('groupId', groupId);
    try {
      const messages: SearchResult[] = await searchMessages(params, { signal: controller.signal });
      if (token !== requestToken) return;
      results.value = messages;
      dropdownVisible.value = results.value.length > 0;
    } catch {
      if (token !== requestToken) return;
      hideDropdown();
    } finally {
      if (requestController === controller) requestController = null;
    }
  }

  function scheduleSearch(accountId: string, groupId: string | null): void {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void search(accountId, groupId);
    }, 250);
  }

  return { query, results, dropdownVisible, hideDropdown, scheduleSearch, search };
}
