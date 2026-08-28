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

  onUnmounted(() => {
    if (timer !== null) clearTimeout(timer);
  });

  function hideDropdown(): void {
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
    const token: number = ++requestToken;
    const params: URLSearchParams = new URLSearchParams({ accountId, q: keyword, limit: '100', order: 'desc' });
    if (groupId) params.set('groupId', groupId);
    try {
      const messages: SearchResult[] = await searchMessages(params);
      if (token !== requestToken) return;
      results.value = messages;
      dropdownVisible.value = results.value.length > 0;
    } catch {
      if (token !== requestToken) return;
      hideDropdown();
    }
  }

  function scheduleSearch(accountId: string, groupId: string | null): void {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => search(accountId, groupId), 250);
  }

  return { query, results, dropdownVisible, hideDropdown, scheduleSearch, search };
}
