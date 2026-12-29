import { ref, onUnmounted, type Ref } from 'vue';
import {
  searchMessagesPage,
  type MessagePage,
  type SearchExecutionMetadata,
} from '../api/messages';
import type { SearchFilterOptions, SearchMode, SearchResult } from '../types';
import { createLatestTask } from '../utils/latest-task';
import { localizedError } from '../utils/api';
import { validateSearchQuery } from '../utils/search-syntax';

const PREVIEW_LIMIT = '25';
const LEXICAL_DEBOUNCE_MS = 250;
const SEMANTIC_DEBOUNCE_MS = 450;
const CACHE_MAX_ENTRIES = 20;
const CACHE_TTL_MS = 30_000;
const RECENT_STORAGE_PREFIX = 'weibogroup-recent-searches:';
const RECENT_MAX_ITEMS = 8;

export interface RecentSearchEntry {
  query: string;
  mode: SearchMode;
  at: number;
}

export function defaultSearchFilters(): SearchFilterOptions {
  return {
    mode: 'lexical',
    sort: 'newest',
    scope: 'group',
    from: '',
    to: '',
    mediaType: '',
    sender: '',
  };
}

function quoteFilterValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\s()&|!"]/u.test(trimmed)) {
    // Go search.go lex() only supports \" inside quoted phrases (\\ is rejected).
    const safe = trimmed.replaceAll('\\', '').replaceAll('"', '\\"');
    return `"${safe}"`;
  }
  return trimmed;
}

/** Combine free-text input with structured sender / media filter chips. */
export function buildEffectiveSearchQuery(
  rawQuery: string,
  filters?: Partial<Pick<SearchFilterOptions, 'sender' | 'mediaType'>>,
): string {
  const parts: string[] = [];
  const trimmed = rawQuery.trim();
  const low = trimmed.toLowerCase();
  const sender = filters?.sender?.trim() ?? '';
  const mediaType = filters?.mediaType?.trim() ?? '';
  if (sender && !/(?:^|\s)from:/iu.test(low)) {
    parts.push(`from:${quoteFilterValue(sender)}`);
  }
  if (mediaType && !/(?:^|\s)msgtype:/iu.test(low)) {
    parts.push(`msgtype:${mediaType}`);
  }
  if (trimmed) parts.push(trimmed);
  return parts.join(' ');
}

export function isRelevanceSearch(filters?: Partial<SearchFilterOptions> | null): boolean {
  if (!filters) return false;
  return filters.mode === 'semantic' || filters.mode === 'hybrid' || filters.sort === 'relevance';
}

export function buildSearchParams(opts: {
  accountId: string;
  groupId: string | null;
  query: string;
  limit: number | string;
  filters?: Partial<SearchFilterOptions> | null;
  preview?: boolean;
  cursor?: string | null;
}): URLSearchParams {
  const filters = opts.filters;
  const effectiveQ = buildEffectiveSearchQuery(opts.query, filters ?? undefined);
  const mode: SearchMode = filters?.mode ?? 'lexical';
  const relevance = isRelevanceSearch(filters);
  const params = new URLSearchParams({
    accountId: opts.accountId,
    q: effectiveQ,
    limit: String(opts.limit),
  });
  if (opts.groupId && filters?.scope !== 'account') {
    params.set('groupId', opts.groupId);
  }
  if (mode !== 'lexical') {
    params.set('searchMode', mode);
  }
  if (relevance) {
    params.set('sort', 'relevance');
  } else if (opts.preview) {
    params.set('order', 'desc');
  }
  if (filters?.from) params.set('from', filters.from);
  if (filters?.to) params.set('to', filters.to);
  if (opts.cursor) params.set('cursor', opts.cursor);
  return params;
}

export function readRecentSearches(accountId: string | null): RecentSearchEntry[] {
  if (!accountId || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(`${RECENT_STORAGE_PREFIX}${accountId}`);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is RecentSearchEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as RecentSearchEntry).query === 'string' &&
          (item as RecentSearchEntry).query.trim().length > 0 &&
          ((item as RecentSearchEntry).mode === 'lexical' ||
            (item as RecentSearchEntry).mode === 'semantic' ||
            (item as RecentSearchEntry).mode === 'hybrid'),
      )
      .slice(0, RECENT_MAX_ITEMS);
  } catch {
    return [];
  }
}

export function saveRecentSearch(
  accountId: string | null,
  query: string,
  mode: SearchMode,
): RecentSearchEntry[] {
  const trimmed = query.trim();
  if (!accountId || !trimmed || typeof localStorage === 'undefined') return [];
  const existing = readRecentSearches(accountId).filter(
    (entry) => !(entry.query === trimmed && entry.mode === mode),
  );
  const next: RecentSearchEntry[] = [{ query: trimmed, mode, at: Date.now() }, ...existing].slice(
    0,
    RECENT_MAX_ITEMS,
  );
  try {
    localStorage.setItem(`${RECENT_STORAGE_PREFIX}${accountId}`, JSON.stringify(next));
  } catch {
    /* ignore storage quota errors */
  }
  return next;
}

export function removeRecentSearch(
  accountId: string | null,
  query: string,
  mode: SearchMode,
): RecentSearchEntry[] {
  if (!accountId || typeof localStorage === 'undefined') return [];
  const next = readRecentSearches(accountId).filter(
    (entry) => !(entry.query === query && entry.mode === mode),
  );
  try {
    localStorage.setItem(`${RECENT_STORAGE_PREFIX}${accountId}`, JSON.stringify(next));
  } catch {
    /* ignore storage quota errors */
  }
  return next;
}

export function clearRecentSearches(accountId: string | null): void {
  if (!accountId || typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(`${RECENT_STORAGE_PREFIX}${accountId}`);
  } catch {
    /* ignore storage quota errors */
  }
}

interface CachedPreview {
  page: MessagePage<SearchResult>;
  expiresAt: number;
}

export interface SearchComposable {
  query: Ref<string>;
  results: Ref<SearchResult[]>;
  hasMore: Ref<boolean>;
  searchMeta: Ref<SearchExecutionMetadata | null>;
  dropdownVisible: Ref<boolean>;
  searching: Ref<boolean>;
  searchError: Ref<string>;
  hideDropdown: () => void;
  clearCache: () => void;
  scheduleSearch: (
    accountId: string,
    groupId: string | null,
    filters?: Partial<SearchFilterOptions>,
  ) => void;
  search: (
    accountId: string,
    groupId: string | null,
    filters?: Partial<SearchFilterOptions>,
    options?: { bypassCache?: boolean },
  ) => Promise<void>;
}

export function useSearch(): SearchComposable {
  const query: Ref<string> = ref('');
  const results = ref<SearchResult[]>([]);
  const hasMore: Ref<boolean> = ref(false);
  const searchMeta = ref<SearchExecutionMetadata | null>(null);
  const dropdownVisible: Ref<boolean> = ref(false);
  const searching: Ref<boolean> = ref(false);
  const searchError: Ref<string> = ref('');
  const cache = new Map<string, CachedPreview>();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSearchKey: string = '';
  let scope: {
    accountId: string;
    groupId: string | null;
    keyword: string;
    filters: SearchFilterOptions;
    key: string;
  } = {
    accountId: '',
    groupId: null,
    keyword: '',
    filters: defaultSearchFilters(),
    key: '',
  };
  let inFlightLexical: Promise<MessagePage<SearchResult>> | undefined;

  function readCache(key: string): MessagePage<SearchResult> | null {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      cache.delete(key);
      return null;
    }
    // Refresh LRU recency.
    cache.delete(key);
    cache.set(key, hit);
    return hit.page;
  }

  function writeCache(key: string, page: MessagePage<SearchResult>): void {
    // Never cache empty results so newly arriving messages or transient errors
    // are always re-checked on refocus/retry.
    if (!page.messages.length) return;
    cache.delete(key);
    cache.set(key, { page, expiresAt: Date.now() + CACHE_TTL_MS });
    while (cache.size > CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
      else break;
    }
  }

  function clearCache(): void {
    cache.clear();
  }

  const task: { run: () => Promise<void>; refresh: () => Promise<void>; cancel: () => void } =
    createLatestTask<MessagePage<SearchResult>>({
      load: async (signal) => {
        const isSemantic = scope.filters.mode !== 'lexical';
        if (!isSemantic && inFlightLexical) {
          await inFlightLexical.catch(() => undefined);
        }
        signal.throwIfAborted();
        searching.value = true;
        const params = buildSearchParams({
          accountId: scope.accountId,
          groupId: scope.groupId,
          query: scope.keyword,
          limit: PREVIEW_LIMIT,
          filters: scope.filters,
          preview: true,
        });
        const req = searchMessagesPage(params, signal, isSemantic);
        if (!isSemantic) inFlightLexical = req;
        try {
          const page = await req;
          if (!signal.aborted) writeCache(scope.key, page);
          return page;
        } finally {
          if (!isSemantic && inFlightLexical === req) inFlightLexical = undefined;
          if (!signal.aborted) searching.value = false;
        }
      },
      commit: (page) => {
        searching.value = false;
        results.value = page.messages;
        hasMore.value = Boolean(page.nextCursor);
        searchMeta.value = page.search;
        searchError.value = '';
        dropdownVisible.value = true;
      },
      error: (error) => {
        searching.value = false;
        results.value = [];
        hasMore.value = false;
        searchMeta.value = null;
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
    hasMore.value = false;
    searchMeta.value = null;
    lastSearchKey = '';
  }

  onUnmounted(hideDropdown);

  async function search(
    accountId: string,
    groupId: string | null,
    filters?: Partial<SearchFilterOptions>,
    options?: { bypassCache?: boolean },
  ): Promise<void> {
    cancelTimer();
    const resolvedFilters: SearchFilterOptions = { ...defaultSearchFilters(), ...filters };
    const effectiveQ = buildEffectiveSearchQuery(query.value, resolvedFilters);
    const invalidDateRange = Boolean(
      resolvedFilters.from && resolvedFilters.to && resolvedFilters.to < resolvedFilters.from,
    );
    if (!effectiveQ || !accountId || invalidDateRange || !validateSearchQuery(effectiveQ).valid) {
      hideDropdown();
      return;
    }
    const effectiveGroupId = resolvedFilters.scope === 'account' ? null : groupId;
    const key = JSON.stringify([
      accountId,
      effectiveGroupId,
      effectiveQ,
      resolvedFilters.mode,
      resolvedFilters.sort,
      resolvedFilters.from,
      resolvedFilters.to,
    ]);
    if (!options?.bypassCache && key === lastSearchKey && dropdownVisible.value) return;
    lastSearchKey = key;
    scope = {
      accountId,
      groupId,
      keyword: query.value.trim(),
      filters: resolvedFilters,
      key,
    };
    if (!options?.bypassCache) {
      const cached = readCache(key);
      if (cached) {
        task.cancel();
        searching.value = false;
        results.value = cached.messages;
        hasMore.value = Boolean(cached.nextCursor);
        searchMeta.value = cached.search;
        searchError.value = '';
        dropdownVisible.value = true;
        return;
      }
    }
    await task.run();
  }

  function scheduleSearch(
    accountId: string,
    groupId: string | null,
    filters?: Partial<SearchFilterOptions>,
  ): void {
    // Invalidate immediately, not after the debounce: an older response must
    // never repopulate suggestions under the newly typed query.
    hideDropdown();
    const resolvedFilters: SearchFilterOptions = { ...defaultSearchFilters(), ...filters };
    const effectiveQ = buildEffectiveSearchQuery(query.value, resolvedFilters);
    const invalidDateRange = Boolean(
      resolvedFilters.from && resolvedFilters.to && resolvedFilters.to < resolvedFilters.from,
    );
    if (!effectiveQ || !accountId || invalidDateRange || !validateSearchQuery(effectiveQ).valid) return;
    const delay = resolvedFilters.mode === 'lexical' ? LEXICAL_DEBOUNCE_MS : SEMANTIC_DEBOUNCE_MS;
    timer = setTimeout(() => {
      timer = null;
      void search(accountId, groupId, resolvedFilters);
    }, delay);
  }

  return {
    query,
    results,
    hasMore,
    searchMeta,
    dropdownVisible,
    searching,
    searchError,
    hideDropdown,
    clearCache,
    scheduleSearch,
    search,
  };
}
