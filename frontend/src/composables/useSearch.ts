import { ref, onUnmounted } from 'vue';
import { fetchJson } from '../utils/api';
import type { SearchResult } from '../types';

export function useSearch() {
  const query = ref('');
  const results = ref<SearchResult[]>([]);
  const dropdownVisible = ref(false);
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
    const keyword = query.value.trim();
    if (!keyword || !accountId) {
      hideDropdown();
      return;
    }
    const searchKey = `${accountId}|${groupId ?? ''}|${keyword}`;
    if (searchKey === lastSearchKey) return;
    lastSearchKey = searchKey;
    const token = ++requestToken;
    const params = new URLSearchParams({ accountId, q: keyword });
    if (groupId) params.set('groupId', groupId);
    try {
      const data = await fetchJson<{ messages: SearchResult[] }>(`/api/v1/messages/search?${params.toString()}`);
      if (token !== requestToken) return;
      results.value = data.messages ?? [];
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
