<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import MsgTypeSuggestPopover from '../components/MsgTypeSuggestPopover.vue';
import {
  MSG_TYPE_CATALOG,
  applyFromCompletion,
  applyMsgTypeCompletion,
  detectFromToken,
  detectMsgTypeToken,
  filterMsgTypeOptions,
  formatSearchSyntaxError,
  getQueryBuilderState,
  insertSearchBuilderToken,
  isValidBackendMsgType,
  validateSearchQuery,
  type FromToken,
  type MsgTypeOption,
  type MsgTypeToken,
  type QueryBuilderState,
  type SearchBuilderToken,
  type SearchSyntaxError,
} from '../utils/search-syntax';
import { listGroupMembers, listUserProfiles } from '../api/accounts';
import {
  buildEffectiveSearchQuery,
  clearRecentSearches,
  defaultSearchFilters,
  readRecentSearches,
  removeRecentSearch,
  saveRecentSearch,
  useSearch,
  type RecentSearchEntry,
} from '../composables/useSearch';
import { getSemanticSearchStatus, type SemanticSearchStatus } from '../api/semanticSearch';
import type { SearchExecutionMetadata } from '../api/messages';
import { formatTime } from '../utils/format';
import type { SearchFilterOptions, SearchMode, SearchResult, SearchSortOrder, UserProfile } from '../types';
import { messageCategoryLabelKey } from '../utils/message-types';
import {
  highlightSenderParts,
  highlightSnippetParts,
  highlightTextParts,
  type HighlightTextPart,
} from '../utils/search-highlights';

const props = defineProps<{
  accountId: string | null;
  groupId: string | null;
  filters?: SearchFilterOptions;
}>();

const emit = defineEmits<{
  (e: 'navigate', result: SearchResult, snapshot: { query: string; filters: SearchFilterOptions }): void;
  (e: 'query-change', query: string): void;
  (e: 'query-clear'): void;
  (e: 'query-submit', query: string, filters: SearchFilterOptions): void;
  (e: 'update:filters', filters: SearchFilterOptions): void;
}>();

const { t } = useI18n({ useScope: 'global' });

const {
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
}: ReturnType<typeof useSearch> = useSearch();

const localFilters = ref<SearchFilterOptions>(
  props.filters ? { ...props.filters } : defaultSearchFilters(),
);

watch(
  () => props.filters,
  (incoming) => {
    if (incoming) localFilters.value = { ...incoming };
  },
  { deep: true },
);

function updateFilters(patch: Partial<SearchFilterOptions>, triggerSearch = false): void {
  const next: SearchFilterOptions = { ...localFilters.value, ...patch };
  localFilters.value = next;
  emit('update:filters', next);
  if (triggerSearch && props.accountId) {
    const eff = buildEffectiveSearchQuery(query.value, next);
    if (eff) {
      void search(props.accountId, props.groupId, next);
    }
  }
}

const inputRef = ref<HTMLInputElement | null>(null);
const rootRef = ref<HTMLElement | null>(null);
const dropdownRef = ref<HTMLElement | null>(null);
const activeIndex = ref<number>(-1);
const inputFocused = ref<boolean>(false);
const builderOpen = ref<boolean>(false);
const filterOpen = ref<boolean>(false);
const submitBlockedShake = ref<boolean>(false);
const submitAttempted = ref<boolean>(false);
let shakeTimer: ReturnType<typeof setTimeout> | null = null;
const caretPos = ref<number>(0);
const syntaxActiveIndex = ref<number>(0);
const syntaxDismissed = ref<boolean>(false);
const fromSuggestions = ref<UserProfile[]>([]);
const fromLoading = ref<boolean>(false);
const fromActiveIndex = ref<number>(0);
const fromDismissed = ref<boolean>(false);
let fromController: AbortController | null = null;
let fromTimer: ReturnType<typeof setTimeout> | null = null;
const recentSearches = ref<RecentSearchEntry[]>([]);
const semanticStatus = ref<SemanticSearchStatus | null>(null);
const semanticStatusLoaded = ref<boolean>(false);
let semanticStatusController: AbortController | null = null;

const dropdownId = 'viewer-search-listbox';
const syntaxErrorId = 'viewer-search-syntax-error';

function optionId(index: number): string {
  return `viewer-search-option-${index}`;
}

const activeMsgTypeToken = computed<MsgTypeToken | null>(() => {
  if ((!inputFocused.value && !builderOpen.value) || filterOpen.value) return null;
  return detectMsgTypeToken(query.value, caretPos.value);
});

const msgTypeSuggestions = computed<MsgTypeOption[]>(() => {
  const token = activeMsgTypeToken.value;
  if (!token) return [];
  return filterMsgTypeOptions(token.fragment, (opt) => t(opt.labelKey));
});

const showMsgTypePopover = computed<boolean>(
  () => Boolean(activeMsgTypeToken.value && !syntaxDismissed.value),
);

watch(
  () => activeMsgTypeToken.value?.fragment ?? null,
  () => {
    syntaxDismissed.value = false;
    syntaxActiveIndex.value = 0;
  },
);

watch(msgTypeSuggestions, (list) => {
  if (syntaxActiveIndex.value >= list.length) {
    syntaxActiveIndex.value = list.length ? 0 : -1;
  }
});

function syncCaret(): void {
  const el = inputRef.value;
  caretPos.value = el?.selectionStart ?? query.value.length;
}

function selectMsgTypeSuggestion(opt: MsgTypeOption): void {
  const token = activeMsgTypeToken.value ?? detectMsgTypeToken(query.value, caretPos.value);
  if (!token) return;
  const { nextText, nextCaret } = applyMsgTypeCompletion(query.value, token, opt.value, true);
  query.value = nextText;
  caretPos.value = nextCaret;
  submitAttempted.value = false;
  syntaxDismissed.value = true;
  emit('query-change', nextText);
  void nextTick(() => {
    inputRef.value?.focus();
    inputRef.value?.setSelectionRange(nextCaret, nextCaret);
  });
  if (props.accountId) {
    scheduleSearch(props.accountId, props.groupId, localFilters.value);
  }
}

function onBuilderInsert(token: SearchBuilderToken): void {
  const wasFilterOpen = filterOpen.value;
  filterOpen.value = false;
  const el = inputRef.value;
  const selStart = el?.selectionStart ?? (wasFilterOpen ? query.value.length : caretPos.value);
  const selEnd = el?.selectionEnd ?? selStart;
  const { nextText, nextCaret } = insertSearchBuilderToken(query.value, selStart, selEnd, token);
  query.value = nextText;
  caretPos.value = nextCaret;
  submitAttempted.value = false;
  activeIndex.value = -1;
  if (token === 'msgtype:') {
    syntaxDismissed.value = false;
    syntaxActiveIndex.value = 0;
  } else if (token === 'from:') {
    fromDismissed.value = false;
    fromActiveIndex.value = 0;
  } else {
    syntaxDismissed.value = false;
    fromDismissed.value = false;
  }
  emit('query-change', nextText);
  const nextEff = buildEffectiveSearchQuery(nextText, localFilters.value);
  const nextValid = Boolean(nextEff && validateSearchQuery(nextEff).valid);
  if (!nextValid) {
    hideDropdown();
  }
  void nextTick(() => {
    inputFocused.value = true;
    inputRef.value?.focus();
    inputRef.value?.setSelectionRange(nextCaret, nextCaret);
    if (nextValid && props.accountId) {
      scheduleSearch(props.accountId, props.groupId, localFilters.value);
    }
  });
}

function toggleBuilder(): void {
  if (showAssistantPanel.value) {
    builderOpen.value = false;
    inputFocused.value = false;
    hideDropdown();
    inputRef.value?.blur();
    return;
  }
  filterOpen.value = false;
  builderOpen.value = true;
  void nextTick(() => {
    inputFocused.value = true;
    inputRef.value?.focus();
    const pos = inputRef.value?.selectionStart ?? query.value.length;
    caretPos.value = pos;
  });
}

function triggerBlockedFeedback(): void {
  submitAttempted.value = true;
  submitBlockedShake.value = false;
  void nextTick(() => {
    submitBlockedShake.value = true;
    if (shakeTimer) clearTimeout(shakeTimer);
    shakeTimer = setTimeout(() => {
      submitBlockedShake.value = false;
      shakeTimer = null;
    }, 380);
  });
}

const activeFromToken = computed<FromToken | null>(() => {
  if ((!inputFocused.value && !builderOpen.value) || filterOpen.value || activeMsgTypeToken.value) return null;
  return detectFromToken(query.value, caretPos.value);
});

const showFromPopover = computed<boolean>(() => Boolean(activeFromToken.value && !fromDismissed.value));

watch(
  () => [
    activeFromToken.value?.fragment ?? null,
    activeFromToken.value ? (props.accountId ?? '') : '',
    activeFromToken.value ? (localFilters.value.scope === 'account' ? '' : (props.groupId ?? '')) : '',
  ] as const,
  ([fragment, accId, grpId]) => {
    if (fromTimer) {
      clearTimeout(fromTimer);
      fromTimer = null;
    }
    fromController?.abort();
    fromController = null;
    if (fragment === null) {
      fromLoading.value = false;
      fromSuggestions.value = [];
      return;
    }
    fromDismissed.value = false;
    fromActiveIndex.value = 0;
    if (!accId) {
      fromLoading.value = false;
      fromSuggestions.value = [];
      return;
    }
    fromLoading.value = true;
    const ac = new AbortController();
    fromController = ac;
    fromTimer = setTimeout(
      async () => {
        const params = new URLSearchParams({ limit: '15' });
        const trimmed = fragment.trim();
        if (trimmed) params.set('q', trimmed);
        try {
          let list: UserProfile[];
          if (grpId) {
            const res = await listGroupMembers(accId, grpId, params, ac.signal);
            list = res.members;
          } else {
            params.set('accountId', accId);
            const res = await listUserProfiles(params, ac.signal);
            list = res.users;
          }
          if (fromController !== ac || ac.signal.aborted) return;
          fromSuggestions.value = list;
          fromLoading.value = false;
          if (fromActiveIndex.value >= list.length) {
            fromActiveIndex.value = list.length ? 0 : -1;
          }
        } catch {
          if (fromController === ac && !ac.signal.aborted) {
            fromLoading.value = false;
          }
        }
      },
      fragment.trim() ? 120 : 0,
    );
  },
);

function selectFromSuggestion(user: UserProfile): void {
  const token = activeFromToken.value ?? detectFromToken(query.value, caretPos.value);
  if (!token) return;
  const val = (user.screenName || '').trim() || user.uid;
  const { nextText, nextCaret } = applyFromCompletion(query.value, token, val, true, user.uid);
  query.value = nextText;
  caretPos.value = nextCaret;
  submitAttempted.value = false;
  fromDismissed.value = true;
  emit('query-change', nextText);
  void nextTick(() => {
    inputRef.value?.focus();
    inputRef.value?.setSelectionRange(nextCaret, nextCaret);
  });
  if (props.accountId) {
    scheduleSearch(props.accountId, props.groupId, localFilters.value);
  }
}

const activeOptionId = computed<string | undefined>(() =>
  dropdownVisible.value && activeIndex.value >= 0 && activeIndex.value < results.value.length
    ? optionId(activeIndex.value)
    : undefined,
);

const activeFilterCount = computed<number>(() => {
  const f = localFilters.value;
  let count = 0;
  if (f.mode !== 'lexical') count++;
  if (f.mode === 'lexical' && f.sort !== 'newest') count++;
  if (f.scope === 'account') count++;
  if (f.from || f.to) count++;
  if (f.mediaType) count++;
  if (f.sender.trim()) count++;
  return count;
});

const effectiveScopeGroupId = computed<string | null>(() =>
  localFilters.value.scope === 'account' ? null : props.groupId,
);

const effectiveQuery = computed<string>(() =>
  buildEffectiveSearchQuery(query.value, localFilters.value),
);

const hasEffectiveQuery = computed<boolean>(() => Boolean(effectiveQuery.value));

const querySyntaxError = computed<SearchSyntaxError | null>(() => {
  if (!effectiveQuery.value) return null;
  const res = validateSearchQuery(effectiveQuery.value);
  return res.valid ? null : res.error;
});

const querySyntaxErrorText = computed<string>(() =>
  querySyntaxError.value ? formatSearchSyntaxError(querySyntaxError.value, t) : '',
);

const builderState = computed<QueryBuilderState>(() =>
  getQueryBuilderState(query.value, caretPos.value),
);

const isPickingMsgType = computed<boolean>(
  () => showMsgTypePopover.value && msgTypeSuggestions.value.length > 0,
);

const isPickingFrom = computed<boolean>(
  () => showFromPopover.value && (fromLoading.value || fromSuggestions.value.length > 0),
);

const showSyntaxErrorBanner = computed<boolean>(
  () => Boolean(querySyntaxError.value && (submitAttempted.value || (!isPickingMsgType.value && !isPickingFrom.value))),
);

const showRecentPopover = computed<boolean>(
  () =>
    (inputFocused.value || builderOpen.value) &&
    !filterOpen.value &&
    !dropdownVisible.value &&
    !searching.value &&
    !showMsgTypePopover.value &&
    !showFromPopover.value &&
    !query.value.trim() &&
    recentSearches.value.length > 0,
);

const showBuilderEmptyHint = computed<boolean>(
  () =>
    (inputFocused.value || builderOpen.value) &&
    !filterOpen.value &&
    !dropdownVisible.value &&
    !searching.value &&
    !showMsgTypePopover.value &&
    !showFromPopover.value &&
    !showSyntaxErrorBanner.value &&
    !query.value.trim() &&
    recentSearches.value.length === 0,
);

const showSearchLoading = computed<boolean>(
  () =>
    searching.value &&
    !dropdownVisible.value &&
    !showMsgTypePopover.value &&
    !showFromPopover.value,
);

const showAssistantPanel = computed<boolean>(
  () => !filterOpen.value && (inputFocused.value || builderOpen.value),
);

const dateRangeInvalid = computed<boolean>(() =>
  Boolean(localFilters.value.from && localFilters.value.to && localFilters.value.to < localFilters.value.from),
);

function refreshRecent(): void {
  recentSearches.value = readRecentSearches(props.accountId);
}

watch(
  () => props.accountId,
  () => {
    refreshRecent();
    clearCache();
    semanticStatusLoaded.value = false;
    semanticStatus.value = null;
  },
  { immediate: true },
);

watch(
  () => [props.accountId, props.groupId],
  () => {
    activeIndex.value = -1;
    filterOpen.value = false;
    hideDropdown();
  },
);

watch(results, () => {
  activeIndex.value = -1;
});

async function ensureSemanticStatus(): Promise<void> {
  if (semanticStatusLoaded.value) return;
  semanticStatusController?.abort();
  const ac = new AbortController();
  semanticStatusController = ac;
  try {
    const status = await getSemanticSearchStatus(ac.signal);
    if (semanticStatusController !== ac) return;
    semanticStatus.value = status;
    semanticStatusLoaded.value = true;
  } catch {
    /* semantic status is optional enhancement */
  }
}

function toggleFilterPopover(): void {
  const next = !filterOpen.value;
  filterOpen.value = next;
  if (next) {
    hideDropdown();
    void ensureSemanticStatus();
  }
}

function formatLocalIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function offsetIsoDate(offsetDays: number): string {
  const now = new Date();
  return formatLocalIsoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays));
}

function detectDatePreset(): 'all' | 'today' | '7d' | '30d' | null {
  const { from, to } = localFilters.value;
  if (!from && !to) return 'all';
  const today = offsetIsoDate(0);
  if (to !== today) return null;
  if (from === today) return 'today';
  if (from === offsetIsoDate(-6)) return '7d';
  if (from === offsetIsoDate(-29)) return '30d';
  return null;
}

const activeDatePreset = computed(() => detectDatePreset());

function applyDatePreset(preset: 'all' | 'today' | '7d' | '30d'): void {
  if (preset === 'all') {
    updateFilters({ from: '', to: '' });
    return;
  }
  const today = offsetIsoDate(0);
  if (preset === 'today') updateFilters({ from: today, to: today });
  else if (preset === '7d') updateFilters({ from: offsetIsoDate(-6), to: today });
  else updateFilters({ from: offsetIsoDate(-29), to: today });
}

function setMode(mode: SearchMode, triggerSearch = false): void {
  const patch: Partial<SearchFilterOptions> = { mode };
  updateFilters(patch, triggerSearch);
  if (mode !== 'lexical') void ensureSemanticStatus();
}

function setSort(sort: SearchSortOrder): void {
  updateFilters({ sort });
}

function resetFilters(): void {
  updateFilters(defaultSearchFilters());
}

function applyFiltersAndSearch(): void {
  if (dateRangeInvalid.value) return;
  if (querySyntaxError.value) {
    filterOpen.value = false;
    triggerBlockedFeedback();
    return;
  }
  filterOpen.value = false;
  if (!hasEffectiveQuery.value || !props.accountId) return;
  const eff = effectiveQuery.value;
  recentSearches.value = saveRecentSearch(props.accountId, eff, localFilters.value.mode);
  hideDropdown();
  emit('query-submit', query.value, { ...localFilters.value });
}

function onInput(): void {
  syncCaret();
  submitAttempted.value = false;
  syntaxDismissed.value = false;
  fromDismissed.value = false;
  activeIndex.value = -1;
  filterOpen.value = false;
  emit('query-change', query.value);
  if (!hasEffectiveQuery.value || querySyntaxError.value || dateRangeInvalid.value) {
    hideDropdown();
    return;
  }
  const fromToken = detectFromToken(query.value, caretPos.value);
  if (fromToken && !fromToken.fragment.trim()) {
    hideDropdown();
    return;
  }
  scheduleSearch(props.accountId ?? '', props.groupId, localFilters.value);
}

function onFocus(): void {
  inputFocused.value = true;
  syncCaret();
  refreshRecent();
  if (querySyntaxError.value || dateRangeInvalid.value) {
    hideDropdown();
    return;
  }
  const fromToken = detectFromToken(query.value, caretPos.value);
  if (fromToken && !fromToken.fragment.trim()) {
    hideDropdown();
    return;
  }
  if (hasEffectiveQuery.value && props.accountId && !filterOpen.value) {
    scheduleSearch(props.accountId, props.groupId, localFilters.value);
  }
}

function onClearClick(): void {
  query.value = '';
  caretPos.value = 0;
  submitAttempted.value = false;
  syntaxDismissed.value = false;
  fromDismissed.value = false;
  activeIndex.value = -1;
  hideDropdown();
  emit('query-clear');
  inputRef.value?.focus();
}

function onRetryClick(): void {
  if (!props.accountId || !hasEffectiveQuery.value || querySyntaxError.value) return;
  void search(props.accountId, props.groupId, localFilters.value, { bypassCache: true });
}

function onRecentSelect(entry: RecentSearchEntry): void {
  query.value = entry.query;
  caretPos.value = entry.query.length;
  emit('query-change', entry.query);
  if (entry.mode !== localFilters.value.mode) {
    setMode(entry.mode, false);
  }
  const nextFilters = { ...localFilters.value, mode: entry.mode };
  const nextEff = buildEffectiveSearchQuery(entry.query, nextFilters);
  if (!validateSearchQuery(nextEff).valid) {
    hideDropdown();
    triggerBlockedFeedback();
    inputRef.value?.focus();
    return;
  }
  if (props.accountId) {
    void search(props.accountId, props.groupId, nextFilters);
  }
  inputRef.value?.focus();
}

function onRecentRemove(entry: RecentSearchEntry): void {
  recentSearches.value = removeRecentSearch(props.accountId, entry.query, entry.mode);
}

function onRecentClearAll(): void {
  clearRecentSearches(props.accountId);
  recentSearches.value = [];
}

function moveActive(delta: number): void {
  const count: number = results.value.length;
  if (!dropdownVisible.value || !count) return;
  if (activeIndex.value < 0) {
    activeIndex.value = delta > 0 ? 0 : count - 1;
  } else {
    activeIndex.value = (activeIndex.value + delta + count) % count;
  }
  const el: HTMLElement | undefined =
    dropdownRef.value?.querySelectorAll<HTMLElement>('.search-result')[activeIndex.value];
  el?.scrollIntoView({ block: 'nearest' });
}

function submitFullSearch(): void {
  if (!hasEffectiveQuery.value || dateRangeInvalid.value) return;
  if (querySyntaxError.value) {
    triggerBlockedFeedback();
    return;
  }
  const eff = effectiveQuery.value;
  recentSearches.value = saveRecentSearch(props.accountId, eff, localFilters.value.mode);
  activeIndex.value = -1;
  filterOpen.value = false;
  builderOpen.value = false;
  hideDropdown();
  emit('query-submit', query.value, { ...localFilters.value });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (showMsgTypePopover.value) {
    if (event.key === 'Escape') {
      event.preventDefault();
      syntaxDismissed.value = true;
      return;
    }
    const token = activeMsgTypeToken.value;
    if (event.key === 'Enter' && token && isValidBackendMsgType(token.fragment)) {
      event.preventDefault();
      syntaxDismissed.value = true;
      if (querySyntaxError.value) {
        triggerBlockedFeedback();
        return;
      }
      submitFullSearch();
      return;
    }
    const list = msgTypeSuggestions.value;
    if (list.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        syntaxActiveIndex.value = (syntaxActiveIndex.value + 1) % list.length;
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        syntaxActiveIndex.value = (syntaxActiveIndex.value - 1 + list.length) % list.length;
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = list[Math.max(0, syntaxActiveIndex.value)] ?? list[0];
        if (chosen) selectMsgTypeSuggestion(chosen);
        return;
      }
    }
  }
  if (showFromPopover.value) {
    if (event.key === 'Escape') {
      event.preventDefault();
      fromDismissed.value = true;
      return;
    }
    const list = fromSuggestions.value;
    if (list.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        fromActiveIndex.value = (fromActiveIndex.value + 1) % list.length;
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        fromActiveIndex.value = (fromActiveIndex.value - 1 + list.length) % list.length;
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = list[Math.max(0, fromActiveIndex.value)] ?? list[0];
        if (chosen) selectFromSuggestion(chosen);
        return;
      }
    }
  }
  if (event.key === 'Escape') {
    activeIndex.value = -1;
    filterOpen.value = false;
    builderOpen.value = false;
    inputFocused.value = false;
    hideDropdown();
    inputRef.value?.blur();
    return;
  }
  if (dropdownVisible.value && results.value.length) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
      return;
    }
  }
  if (event.key === 'Enter' && hasEffectiveQuery.value) {
    event.preventDefault();
    if (querySyntaxError.value) {
      triggerBlockedFeedback();
      return;
    }
    if (dropdownVisible.value && activeIndex.value >= 0 && results.value[activeIndex.value]) {
      onResultClick(results.value[activeIndex.value]);
      return;
    }
    submitFullSearch();
  }
}

function onResultClick(result: SearchResult): void {
  const snapshot = { query: query.value, filters: { ...localFilters.value } };
  const eff = buildEffectiveSearchQuery(query.value, localFilters.value);
  if (eff) {
    recentSearches.value = saveRecentSearch(props.accountId, eff, localFilters.value.mode);
  }
  hideDropdown();
  filterOpen.value = false;
  // Switch back to the context-window view for the selected result. Keeping
  // a `from:` query active would request the first search page again and could
  // leave an older result outside the loaded window, so it would never focus.
  query.value = '';
  emit('query-change', '');
  emit('navigate', result, snapshot);
}

interface RenderedSearchResult {
  result: SearchResult;
  senderParts: HighlightTextPart[];
  contentParts: HighlightTextPart[];
  matchKind: 'lexical' | 'semantic' | 'hybrid';
  similarityPercent: number | null;
  categoryKey: string | null;
}

const renderedResults = computed<RenderedSearchResult[]>(() =>
  results.value.map((result) => {
    const match = result.search;
    const matchKind = match?.matchSource ?? match?.mode ?? 'lexical';
    const sim =
      typeof match?.semanticScore === 'number' && Number.isFinite(match.semanticScore)
        ? Math.max(0, Math.min(100, Math.round(match.semanticScore * 100)))
        : null;
    let contentParts: HighlightTextPart[] = [];
    if (match?.snippet) {
      contentParts = highlightSnippetParts(match.snippet, match.snippetHighlights);
    } else if (result.content) {
      contentParts = highlightTextParts(result.content, match?.highlights, 'content');
    }
    const category =
      result.messageKind && result.messageKind !== 'text' ? messageCategoryLabelKey(result) : null;
    return {
      result,
      senderParts:
        result.senderName || result.senderUid
          ? highlightSenderParts(result.senderName, result.senderUid, match?.highlights)
          : [],
      contentParts,
      matchKind,
      similarityPercent: sim,
      categoryKey: category,
    };
  }),
);

function fallbackBannerText(meta: SearchExecutionMetadata | null): string {
  if (!meta?.fallbackReason) return '';
  if (meta.fallbackReason === 'provider_error' && meta.fallbackDetail) {
    return t(`viewer.searchFallbackDetail.${meta.fallbackDetail}`);
  }
  return t(`viewer.searchFallback.${meta.fallbackReason}`);
}

const dropdownFallbackNotice = computed<string>(() => fallbackBannerText(searchMeta.value));

function focus(select = true): void {
  inputRef.value?.focus();
  if (select) inputRef.value?.select();
}

function setQuery(nextQuery: string, submit = false, filters?: Partial<SearchFilterOptions>): void {
  if (filters) updateFilters(filters, false);
  query.value = nextQuery;
  caretPos.value = nextQuery.length;
  submitAttempted.value = false;
  emit('query-change', nextQuery);
  if (submit) {
    if (querySyntaxError.value) {
      filterOpen.value = false;
      builderOpen.value = true;
      triggerBlockedFeedback();
      return;
    }
    submitFullSearch();
  } else if (nextQuery.trim() && props.accountId) {
    void search(props.accountId, props.groupId, localFilters.value);
  }
}

defineExpose({
  clear: () => {
    query.value = '';
    caretPos.value = 0;
    submitAttempted.value = false;
    filterOpen.value = false;
    hideDropdown();
  },
  focus,
  setQuery,
});

function onDocClick(event: MouseEvent): void {
  const root = rootRef.value;
  if (!root) return;
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (!path.includes(root) && !root.contains(event.target as Node)) {
    inputFocused.value = false;
    builderOpen.value = false;
    filterOpen.value = false;
    syntaxDismissed.value = false;
    fromDismissed.value = false;
    hideDropdown();
  }
}

const anyPopoverOpen = computed<boolean>(
  () =>
    showAssistantPanel.value ||
    dropdownVisible.value ||
    filterOpen.value ||
    showRecentPopover.value ||
    showSearchLoading.value ||
    showMsgTypePopover.value ||
    showFromPopover.value,
);

watch(anyPopoverOpen, (visible) => {
  if (visible) document.addEventListener('click', onDocClick);
  else document.removeEventListener('click', onDocClick);
});

onUnmounted(() => {
  document.removeEventListener('click', onDocClick);
  semanticStatusController?.abort();
  if (fromTimer) clearTimeout(fromTimer);
  if (shakeTimer) clearTimeout(shakeTimer);
  fromController?.abort();
});

const QUOTE_TOKEN: SearchBuilderToken = '""';

const MEDIA_OPTIONS: ReadonlyArray<{ value: string; labelKey: string }> = [
  { value: '', labelKey: 'viewer.searchMediaAll' },
  ...MSG_TYPE_CATALOG.map(({ value, labelKey }) => ({ value, labelKey })),
];
</script>

<template>
  <div ref="rootRef" class="search-box">
    <div
      class="search-input-shell"
      :class="{
        focused: inputFocused,
        'has-filters': activeFilterCount > 0,
        'has-syntax-error': Boolean(querySyntaxError),
        shake: submitBlockedShake,
      }"
    >
      <svg
        class="search-leading-icon"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="8" />
        <path d="m21 21-4.3-4.3" />
      </svg>
      <input
        ref="inputRef"
        v-model="query"
        type="search"
        role="combobox"
        aria-autocomplete="list"
        :aria-expanded="dropdownVisible"
        :aria-controls="dropdownId"
        :aria-activedescendant="activeOptionId"
        :aria-invalid="Boolean(querySyntaxError) || undefined"
        :aria-describedby="showSyntaxErrorBanner ? syntaxErrorId : undefined"
        :class="{ 'is-searching': searching }"
        :aria-busy="searching || undefined"
        :placeholder="$t('viewer.searchPlaceholder')"
        @input="onInput"
        @focus="onFocus"
        @click="syncCaret"
        @keyup="syncCaret"
        @keydown="onKeydown"
      />
      <span v-if="searching" class="search-spinner" :title="$t('viewer.searching')" aria-hidden="true" />
      <button
        v-else-if="query"
        type="button"
        class="search-inline-btn clear-btn"
        :title="$t('viewer.searchClear')"
        :aria-label="$t('viewer.searchClear')"
        @click="onClearClick"
      >
        ×
      </button>
      <kbd v-else-if="!inputFocused" class="search-shortcut-kbd" aria-hidden="true">/</kbd>
      <button
        type="button"
        class="search-inline-btn syntax-toggle-btn"
        :class="{ active: showAssistantPanel }"
        :aria-expanded="showAssistantPanel"
        :title="$t('viewer.searchSyntaxBuilderTitle')"
        :aria-label="$t('viewer.searchSyntaxBuilderTitle')"
        @mousedown.prevent
        @click="toggleBuilder"
      >
        {{ $t('viewer.searchSyntaxBuilderToggle') }}
      </button>
      <button
        type="button"
        class="search-inline-btn filter-btn"
        :class="{ active: filterOpen || activeFilterCount > 0 }"
        :aria-expanded="filterOpen"
        :title="$t('viewer.searchFiltersTitle')"
        :aria-label="$t('viewer.searchFiltersTitle')"
        @click="toggleFilterPopover"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M3 6h18M6 12h12M10 18h4" />
        </svg>
        <span v-if="activeFilterCount > 0" class="filter-count-dot">{{ activeFilterCount }}</span>
      </button>
    </div>

    <!-- Filter & Search Mode Popover -->
    <div v-if="filterOpen" class="search-popover search-filter-popover" @keydown.esc="filterOpen = false">
      <div class="filter-section">
        <div class="filter-section-head">
          <span class="filter-label">{{ $t('viewer.searchModeLabel') }}</span>
          <span
            v-if="semanticStatus"
            class="semantic-coverage-pill"
            :class="{ enabled: semanticStatus.enabled }"
          >
            {{
              semanticStatus.enabled
                ? $t('viewer.searchSemanticCoverage', {
                    percent: Math.round(semanticStatus.coverage * 100),
                  })
                : $t('viewer.searchSemanticDisabledShort')
            }}
          </span>
        </div>
        <div class="filter-segmented" role="group" :aria-label="$t('viewer.searchModeLabel')">
          <button
            v-for="m in (['lexical', 'hybrid', 'semantic'] as const)"
            :key="m"
            type="button"
            :class="{ active: localFilters.mode === m }"
            :aria-pressed="localFilters.mode === m"
            @click="setMode(m)"
          >
            {{
              $t(
                m === 'lexical'
                  ? 'viewer.searchModeLexical'
                  : m === 'hybrid'
                    ? 'viewer.searchModeHybrid'
                    : 'viewer.searchModeSemantic',
              )
            }}
          </button>
        </div>
      </div>

      <div class="filter-two-col">
        <div class="filter-section">
          <span class="filter-label">{{ $t('viewer.searchScopeLabel') }}</span>
          <div class="filter-segmented" role="group">
            <button
              type="button"
              :class="{ active: localFilters.scope === 'group' }"
              :disabled="!groupId"
              @click="updateFilters({ scope: 'group' })"
            >
              {{ $t('viewer.searchScopeGroup') }}
            </button>
            <button
              type="button"
              :class="{ active: localFilters.scope === 'account' }"
              @click="updateFilters({ scope: 'account' })"
            >
              {{ $t('viewer.searchScopeAccount') }}
            </button>
          </div>
        </div>
        <div class="filter-section">
          <span class="filter-label">{{ $t('viewer.searchSortLabel') }}</span>
          <div class="filter-segmented" role="group">
            <button
              type="button"
              :class="{ active: localFilters.mode === 'lexical' && localFilters.sort === 'newest' }"
              :disabled="localFilters.mode !== 'lexical'"
              @click="setSort('newest')"
            >
              {{ $t('viewer.searchSortNewest') }}
            </button>
            <button
              type="button"
              :class="{ active: localFilters.mode !== 'lexical' || localFilters.sort === 'relevance' }"
              @click="setSort('relevance')"
            >
              {{ $t('viewer.searchSortRelevance') }}
            </button>
          </div>
        </div>
      </div>

      <div class="filter-section">
        <div class="filter-section-head">
          <span class="filter-label">{{ $t('viewer.searchDateLabel') }}</span>
          <div class="filter-pills compact">
            <button
              v-for="[preset, key] in ([
                ['all', 'viewer.searchDateAll'],
                ['today', 'viewer.searchDateToday'],
                ['7d', 'viewer.searchDate7d'],
                ['30d', 'viewer.searchDate30d'],
              ] as const)"
              :key="preset"
              type="button"
              class="filter-pill"
              :class="{ active: activeDatePreset === preset }"
              @click="applyDatePreset(preset)"
            >
              {{ $t(key) }}
            </button>
          </div>
        </div>
        <div class="filter-date-inputs">
          <input
            type="date"
            :value="localFilters.from"
            :max="localFilters.to || undefined"
            :aria-label="$t('admin.ui.fromDate')"
            @input="updateFilters({ from: ($event.target as HTMLInputElement).value })"
          />
          <span class="date-sep">~</span>
          <input
            type="date"
            :value="localFilters.to"
            :min="localFilters.from || undefined"
            :aria-label="$t('admin.ui.toDate')"
            @input="updateFilters({ to: ($event.target as HTMLInputElement).value })"
          />
        </div>
        <span v-if="dateRangeInvalid" class="filter-error">{{ $t('admin.ui.dateRangeInvalid') }}</span>
      </div>

      <div class="filter-section">
        <span class="filter-label">{{ $t('viewer.searchMediaLabel') }}</span>
        <div class="filter-pills">
          <button
            v-for="opt in MEDIA_OPTIONS"
            :key="opt.value"
            type="button"
            class="filter-pill"
            :class="{ active: localFilters.mediaType === opt.value }"
            @click="updateFilters({ mediaType: opt.value })"
          >
            {{ $t(opt.labelKey) }}
          </button>
        </div>
      </div>

      <div class="filter-section">
        <label class="filter-label" for="viewer-search-sender-input">{{ $t('viewer.searchSenderLabel') }}</label>
        <input
          id="viewer-search-sender-input"
          type="text"
          class="filter-text-input"
          :value="localFilters.sender"
          :placeholder="$t('viewer.searchSenderPlaceholder')"
          @input="updateFilters({ sender: ($event.target as HTMLInputElement).value })"
          @keydown.enter.prevent="applyFiltersAndSearch"
        />
      </div>

      <div class="filter-syntax-tip">
        <button
          type="button"
          class="syntax-tip-btn"
          :title="$t('viewer.searchSyntaxHintClickFrom')"
          @mousedown.prevent
          @click="onBuilderInsert('from:')"
        >
          <code>from:</code>
        </button>
        <button
          type="button"
          class="syntax-tip-btn"
          :title="$t('viewer.searchSyntaxHintClickMsgType')"
          @mousedown.prevent
          @click="onBuilderInsert('msgtype:')"
        >
          <code>msgtype:</code>
        </button>
        <button
          type="button"
          class="syntax-tip-btn"
          :disabled="!builderState.canInsertBinaryOp"
          :title="
            builderState.canInsertBinaryOp
              ? $t('viewer.searchSyntaxBuilderAndTitle')
              : $t('viewer.searchSyntaxBuilderBinaryDisabled')
          "
          @mousedown.prevent
          @click="onBuilderInsert('AND')"
        >
          <code>AND</code>
        </button>
        <button
          type="button"
          class="syntax-tip-btn"
          :disabled="!builderState.canInsertBinaryOp"
          :title="
            builderState.canInsertBinaryOp
              ? $t('viewer.searchSyntaxBuilderOrTitle')
              : $t('viewer.searchSyntaxBuilderBinaryDisabled')
          "
          @mousedown.prevent
          @click="onBuilderInsert('OR')"
        >
          <code>OR</code>
        </button>
        <button
          type="button"
          class="syntax-tip-btn"
          :title="$t('viewer.searchSyntaxBuilderNotTitle')"
          @mousedown.prevent
          @click="onBuilderInsert('NOT')"
        >
          <code>NOT</code>
        </button>
        <button
          type="button"
          class="syntax-tip-btn"
          :title="$t('viewer.searchSyntaxBuilderGroupTitle')"
          @mousedown.prevent
          @click="onBuilderInsert('()')"
        >
          <code>()</code>
        </button>
        <button
          type="button"
          class="syntax-tip-btn"
          :title="$t('viewer.searchSyntaxBuilderQuoteTitle')"
          @mousedown.prevent
          @click="onBuilderInsert(QUOTE_TOKEN)"
        >
          <code>""</code>
        </button>
      </div>

      <span v-if="querySyntaxError" class="filter-error" role="alert">
        {{ $t('viewer.searchSyntaxErrorPrefix') }}{{ querySyntaxErrorText }}
      </span>

      <div class="filter-footer">
        <button type="button" class="filter-btn-secondary" :disabled="activeFilterCount === 0" @click="resetFilters">
          {{ $t('viewer.searchResetFilters') }}
        </button>
        <button
          type="button"
          class="filter-btn-primary"
          :disabled="!hasEffectiveQuery || dateRangeInvalid || Boolean(querySyntaxError)"
          @click="applyFiltersAndSearch"
        >
          {{ $t('viewer.searchApply') }}
        </button>
      </div>
    </div>

    <!-- Unified Assistant Panel: Query Builder + Validation + Suggestions + Results -->
    <div v-if="showAssistantPanel" class="search-popover search-assistant-panel">
      <div
        class="query-builder-bar"
        role="toolbar"
        :aria-label="$t('viewer.searchSyntaxBuilderLabel')"
      >
        <div class="qb-chips">
          <button
            type="button"
            class="qb-chip qb-field"
            :class="{ active: showFromPopover }"
            :title="$t('viewer.searchSyntaxHintClickFrom')"
            @mousedown.prevent
            @click="onBuilderInsert('from:')"
          >
            from:
          </button>
          <button
            type="button"
            class="qb-chip qb-field"
            :class="{ active: showMsgTypePopover }"
            :title="$t('viewer.searchSyntaxHintClickMsgType')"
            @mousedown.prevent
            @click="onBuilderInsert('msgtype:')"
          >
            msgtype:
          </button>
          <span class="qb-sep" aria-hidden="true"></span>
          <button
            type="button"
            class="qb-chip qb-op"
            :class="{ active: builderState.trailingBinaryOp === 'AND' }"
            :disabled="!builderState.canInsertBinaryOp"
            :title="
              builderState.canInsertBinaryOp
                ? $t('viewer.searchSyntaxBuilderAndTitle')
                : $t('viewer.searchSyntaxBuilderBinaryDisabled')
            "
            @mousedown.prevent
            @click="onBuilderInsert('AND')"
          >
            AND
          </button>
          <button
            type="button"
            class="qb-chip qb-op"
            :class="{ active: builderState.trailingBinaryOp === 'OR' }"
            :disabled="!builderState.canInsertBinaryOp"
            :title="
              builderState.canInsertBinaryOp
                ? $t('viewer.searchSyntaxBuilderOrTitle')
                : $t('viewer.searchSyntaxBuilderBinaryDisabled')
            "
            @mousedown.prevent
            @click="onBuilderInsert('OR')"
          >
            OR
          </button>
          <button
            type="button"
            class="qb-chip qb-op"
            :title="$t('viewer.searchSyntaxBuilderNotTitle')"
            @mousedown.prevent
            @click="onBuilderInsert('NOT')"
          >
            NOT
          </button>
          <button
            type="button"
            class="qb-chip qb-punct"
            :title="$t('viewer.searchSyntaxBuilderGroupTitle')"
            @mousedown.prevent
            @click="onBuilderInsert('()')"
          >
            ( )
          </button>
          <button
            v-if="builderState.unclosedParens > 0"
            type="button"
            class="qb-chip qb-close-paren"
            :title="$t('viewer.searchSyntaxBuilderCloseParenTitle')"
            @mousedown.prevent
            @click="onBuilderInsert(')')"
          >
            )
          </button>
          <button
            type="button"
            class="qb-chip qb-punct"
            :title="$t('viewer.searchSyntaxBuilderQuoteTitle')"
            @mousedown.prevent
            @click="onBuilderInsert(QUOTE_TOKEN)"
          >
            ""
          </button>
        </div>
        <button
          type="button"
          class="qb-run-btn"
          :disabled="!hasEffectiveQuery || dateRangeInvalid || Boolean(querySyntaxError)"
          :title="querySyntaxError ? querySyntaxErrorText : $t('viewer.searchSyntaxBuilderRunTitle')"
          @mousedown.prevent
          @click="submitFullSearch"
        >
          {{ $t('viewer.searchSyntaxBuilderRun') }}
        </button>
      </div>

      <div
        v-if="showSyntaxErrorBanner"
        :id="syntaxErrorId"
        class="qb-syntax-error"
        :class="{ shake: submitBlockedShake }"
        role="alert"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
        <span>{{ $t('viewer.searchSyntaxErrorPrefix') }}{{ querySyntaxErrorText }}</span>
      </div>

      <MsgTypeSuggestPopover
        v-if="showMsgTypePopover"
        inline
        :options="msgTypeSuggestions"
        :active-index="syntaxActiveIndex"
        @hover="syntaxActiveIndex = $event"
        @select="selectMsgTypeSuggestion"
      />

      <div
        v-if="showFromPopover"
        class="panel-section from-suggest-popover"
        role="listbox"
        :aria-label="$t('viewer.searchSyntaxFromTitle')"
      >
        <div class="from-suggest-head">
          <span class="from-suggest-title">{{ $t('viewer.searchSyntaxFromTitle') }}</span>
          <span class="from-kbd-hints" aria-hidden="true"> <kbd>↑↓</kbd> <kbd>Enter</kbd> <kbd>Esc</kbd> </span>
        </div>
        <div v-if="fromLoading && !fromSuggestions.length" class="from-suggest-status">
          {{ $t('viewer.searchSyntaxFromLoading') }}
        </div>
        <div v-else-if="!fromSuggestions.length" class="from-suggest-status">
          {{ $t('viewer.searchSyntaxFromEmpty') }}
        </div>
        <div v-else class="from-suggest-list">
          <button
            v-for="(member, idx) in fromSuggestions"
            :key="member.uid"
            type="button"
            role="option"
            :aria-selected="idx === fromActiveIndex"
            class="from-suggest-item"
            :class="{ active: idx === fromActiveIndex }"
            @mouseenter="fromActiveIndex = idx"
            @mousedown.prevent
            @click="selectFromSuggestion(member)"
          >
            <span class="from-suggest-name">{{ member.screenName || member.uid }}</span>
            <code class="from-suggest-uid">{{ member.uid }}</code>
          </button>
        </div>
      </div>

      <!-- Recent Search History (only when empty & focused) -->
      <div v-if="showRecentPopover" class="panel-section search-recent-popover">
        <div class="recent-head">
          <span>{{ $t('viewer.searchRecentTitle') }}</span>
          <button type="button" class="recent-clear-btn" @click="onRecentClearAll">
            {{ $t('viewer.searchClearHistory') }}
          </button>
        </div>
        <div class="recent-list">
          <div v-for="entry in recentSearches" :key="`${entry.mode}:${entry.query}`" class="recent-item">
            <button type="button" class="recent-select-btn" @click="onRecentSelect(entry)">
              <span class="recent-query">{{ entry.query }}</span>
              <span v-if="entry.mode !== 'lexical'" class="recent-mode-tag" :class="`mode-${entry.mode}`">
                {{ $t(entry.mode === 'hybrid' ? 'viewer.searchMatchHybrid' : 'viewer.searchMatchSemantic') }}
              </span>
            </button>
            <button
              type="button"
              class="recent-remove-btn"
              :aria-label="$t('common.delete')"
              @click.stop="onRecentRemove(entry)"
            >
              ×
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="showBuilderEmptyHint" class="builder-empty-hint">
        {{ $t('viewer.searchSyntaxBuilderHint') }}
      </div>

      <!-- Search Loading Skeleton -->
      <div v-if="showSearchLoading" class="panel-section search-loading-popover" aria-live="polite">
        <div class="loading-stage-head">
          <span class="stage-dot" aria-hidden="true"></span>
          <span>{{
            $t(
              localFilters.mode === 'hybrid'
                ? 'viewer.searchLoadingHybrid'
                : localFilters.mode === 'semantic'
                  ? 'viewer.searchLoadingSemantic'
                  : 'viewer.searchLoadingLexical',
            )
          }}</span>
        </div>
        <div v-for="n in 3" :key="n" class="search-skeleton-item">
          <div class="wg-skeleton sk-meta" :style="{ width: `${38 + n * 10}%` }"></div>
          <div class="wg-skeleton sk-text" :style="{ width: `${92 - n * 8}%` }"></div>
        </div>
      </div>

      <!-- Search Results Dropdown -->
      <div
        v-if="dropdownVisible"
        :id="dropdownId"
        ref="dropdownRef"
        class="panel-section search-dropdown"
        role="listbox"
      >
        <div class="dropdown-header">
          <div class="dropdown-modes" role="group" :aria-label="$t('viewer.searchModeLabel')">
            <button
              v-for="m in (['lexical', 'hybrid', 'semantic'] as const)"
              :key="m"
              type="button"
              class="dropdown-mode-pill"
              :class="{ active: localFilters.mode === m }"
              @click="setMode(m, true)"
            >
              {{
                $t(
                  m === 'lexical'
                    ? 'viewer.searchModeLexical'
                    : m === 'hybrid'
                      ? 'viewer.searchModeHybrid'
                      : 'viewer.searchModeSemantic',
                )
              }}
            </button>
          </div>
          <div class="dropdown-stats">
            <span v-if="results.length" class="stat-pill">
              {{ hasMore ? `${results.length}+` : results.length }}
            </span>
            <span v-if="searchMeta?.tookMs != null" class="stat-pill mono">
              {{ Math.round(searchMeta.tookMs) }}ms
            </span>
          </div>
        </div>

        <div v-if="dropdownFallbackNotice" class="dropdown-fallback-banner" role="note">
          {{ dropdownFallbackNotice }}
        </div>

        <div v-if="!results.length" class="search-empty-wrap">
          <div role="status" class="search-status">
            {{ searchError || $t(effectiveScopeGroupId ? 'viewer.noGroupSearchResults' : 'viewer.noMatchingMessages') }}
          </div>
          <button v-if="searchError" type="button" class="search-retry-btn" @click="onRetryClick">
            {{ $t('viewer.searchRetry') }}
          </button>
        </div>

        <button
          v-for="(item, index) in renderedResults"
          :id="optionId(index)"
          :key="`${item.result.accountId}:${item.result.groupId}:${item.result.messageId}`"
          type="button"
          role="option"
          :aria-selected="index === activeIndex"
          class="search-result"
          :class="{ active: index === activeIndex }"
          @mouseenter="activeIndex = index"
          @click="onResultClick(item.result)"
        >
          <div class="search-result-meta">
            <span class="meta-sender">
              <template v-if="item.senderParts.length">
                <template v-for="(part, i) in item.senderParts" :key="i">
                  <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
                  <template v-else>{{ part.text }}</template>
                </template>
              </template>
              <template v-else>{{ $t('common.unknownSender') }}</template>
            </span>
            <span v-if="item.result.groupName" class="meta-group-tag">{{ item.result.groupName }}</span>
            <span class="meta-time">{{ formatTime(item.result.messageTime) }}</span>
            <span
              v-if="item.matchKind !== 'lexical'"
              class="meta-match-tag"
              :class="`match-${item.matchKind}`"
            >
              {{
                $t(
                  item.matchKind === 'hybrid'
                    ? 'viewer.searchMatchHybrid'
                    : 'viewer.searchMatchSemantic',
                )
              }}<template v-if="item.similarityPercent !== null"> {{ item.similarityPercent }}%</template>
            </span>
          </div>
          <div class="search-result-content">
            <span v-if="item.categoryKey" class="meta-kind-tag">{{ $t(item.categoryKey) }}</span>
            <template v-if="item.contentParts.length">
              <template v-for="(part, i) in item.contentParts" :key="i">
                <mark v-if="part.highlighted" class="search-term-highlight">{{ part.text }}</mark>
                <template v-else>{{ part.text }}</template>
              </template>
            </template>
            <template v-else>{{ item.result.content || $t(messageCategoryLabelKey(item.result)) }}</template>
          </div>
        </button>

        <div v-if="results.length" class="dropdown-footer">
          <button type="button" class="view-all-btn" @click="submitFullSearch">
            {{ $t('viewer.searchViewAllInChat') }}
          </button>
          <span class="kbd-hints" aria-hidden="true">
            <kbd>↑↓</kbd> <kbd>↵</kbd> <kbd>Esc</kbd>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.search-box {
  position: relative;
  flex: 1 1 220px;
  min-width: 180px;
}

.search-input-shell {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-surface);
  padding: 0 5px 0 9px;
  transition:
    border-color 140ms ease,
    box-shadow 140ms ease;
}

.search-input-shell.focused {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

.search-input-shell.has-filters {
  border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-line));
}

.search-input-shell.has-syntax-error,
.search-input-shell.has-syntax-error.focused {
  border-color: var(--color-danger);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-danger) 14%, transparent);
}

.search-input-shell.shake,
.qb-syntax-error.shake {
  animation: search-shake 0.34s ease;
}

@keyframes search-shake {
  0%,
  100% {
    transform: translateX(0);
  }
  20%,
  60% {
    transform: translateX(-4px);
  }
  40%,
  80% {
    transform: translateX(4px);
  }
}

.search-leading-icon {
  color: var(--color-muted);
  flex-shrink: 0;
  pointer-events: none;
}

input[type='search'] {
  width: 100%;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  padding: 6px 4px;
  font-size: 13px;
  outline: none;
}

input[type='search']::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}

.search-shortcut-kbd {
  flex-shrink: 0;
  padding: 1px 5px;
  border: 1px solid var(--color-line);
  border-radius: 4px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10px;
  line-height: 1.4;
  pointer-events: none;
}

.search-inline-btn {
  position: relative;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
  cursor: pointer;
  transition:
    background 120ms ease,
    color 120ms ease;
}

.search-inline-btn:hover {
  background: var(--color-wash);
  color: var(--color-ink);
}

.search-inline-btn.clear-btn {
  font-size: 16px;
  line-height: 1;
}

.search-inline-btn.filter-btn.active {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.search-inline-btn.syntax-toggle-btn {
  width: auto;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--color-line);
  border-radius: 5px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

.search-inline-btn.syntax-toggle-btn:hover {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  color: var(--color-ink);
}

.search-inline-btn.syntax-toggle-btn.active {
  border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-line));
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.filter-count-dot {
  position: absolute;
  top: -2px;
  right: -2px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-family: var(--font-family-mono);
  font-size: 9px;
  font-weight: 700;
  line-height: 14px;
  text-align: center;
}

.search-spinner {
  flex-shrink: 0;
  width: 13px;
  height: 13px;
  margin: 0 5px;
  border: 2px solid color-mix(in srgb, var(--color-line) 85%, transparent);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  pointer-events: none;
  animation: search-spin 0.7s linear infinite;
}

@keyframes search-spin {
  to {
    transform: rotate(360deg);
  }
}

.search-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 40;
  width: max(100%, min(500px, calc(100vw - 24px)));
  max-width: calc(100vw - 24px);
  border: 1px solid var(--color-line);
  border-radius: 11px;
  background: var(--color-panel);
  box-shadow: var(--shadow-float);
}

.search-assistant-panel {
  display: grid;
  overflow: hidden;
}

.panel-section {
  border-top: 1px solid var(--color-line);
}

.query-builder-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px;
  background: var(--color-surface);
  flex-wrap: wrap;
}

.qb-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}

.qb-sep {
  width: 1px;
  height: 15px;
  background: var(--color-line);
  margin: 0 2px;
}

.qb-chip {
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-panel);
  color: var(--color-ink);
  font-family: var(--font-family-mono);
  font-size: 11px;
  font-weight: 600;
  line-height: 20px;
  cursor: pointer;
  transition:
    border-color 120ms ease,
    background 120ms ease,
    color 120ms ease;
}

.qb-chip.qb-field {
  color: var(--color-accent);
  border-color: color-mix(in srgb, var(--color-accent) 32%, var(--color-line));
  background: color-mix(in srgb, var(--color-accent-soft) 55%, var(--color-panel));
}

.qb-chip.qb-close-paren {
  border-color: color-mix(in srgb, var(--color-warn) 55%, var(--color-line));
  background: var(--color-warn-soft);
  color: var(--color-warn);
}

.qb-chip:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.qb-chip.active {
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.qb-chip:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.qb-run-btn {
  flex-shrink: 0;
  height: 22px;
  padding: 0 10px;
  border: 1px solid var(--color-accent);
  border-radius: 6px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 120ms ease;
}

.qb-run-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.qb-syntax-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-top: 1px solid color-mix(in srgb, var(--color-danger) 28%, var(--color-line));
  background: color-mix(in srgb, var(--color-danger) 10%, var(--color-panel));
  color: var(--color-danger);
  font-size: 11.5px;
  line-height: 1.4;
}

.qb-syntax-error svg {
  flex-shrink: 0;
}

.builder-empty-hint {
  padding: 7px 10px;
  border-top: 1px solid var(--color-line);
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.45;
}

.search-dropdown {
  display: grid;
  gap: 2px;
  padding: 5px;
  max-height: min(56vh, 420px);
  overflow-y: auto;
}

.dropdown-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px 6px;
  border-bottom: 1px solid var(--color-line);
  margin-bottom: 2px;
}

.dropdown-modes {
  display: inline-flex;
  gap: 3px;
  padding: 2px;
  border-radius: 7px;
  background: var(--color-wash);
}

.dropdown-mode-pill {
  border: 0;
  border-radius: 5px;
  padding: 3px 8px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition:
    background 120ms ease,
    color 120ms ease;
}

.dropdown-mode-pill:hover {
  color: var(--color-ink);
}

.dropdown-mode-pill.active {
  background: var(--color-panel);
  color: var(--color-accent);
  box-shadow: var(--shadow-card);
}

.dropdown-stats {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.stat-pill {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
}

.stat-pill.mono {
  font-family: var(--font-family-mono);
}

.dropdown-fallback-banner {
  padding: 6px 9px;
  margin: 2px 2px 4px;
  border-radius: 7px;
  background: var(--color-warn-soft);
  color: var(--color-warn);
  font-size: 11.5px;
  line-height: 1.45;
}

.search-empty-wrap {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 4px 2px;
}

.search-status {
  padding: 8px 10px;
  color: var(--color-muted);
  font-size: 12.5px;
}

.search-retry-btn {
  flex-shrink: 0;
  margin-right: 8px;
  padding: 4px 10px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.search-retry-btn:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.search-result {
  display: grid;
  gap: 4px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease;
}

.search-result:hover,
.search-result.active {
  background: var(--color-accent-soft);
}

.search-result-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  color: var(--color-muted);
  font-size: 11px;
}

.meta-sender {
  font-weight: 600;
  color: var(--color-ink);
}

.meta-group-tag {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--color-wash);
  font-size: 10.5px;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.meta-time {
  font-family: var(--font-family-mono);
  font-size: 10.5px;
}

.meta-match-tag {
  margin-left: auto;
  padding: 0 6px;
  border-radius: 999px;
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 600;
}

.meta-match-tag.match-semantic {
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
}

.meta-match-tag.match-hybrid {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.meta-kind-tag {
  display: inline-block;
  margin-right: 5px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--color-surface-subtle);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
  vertical-align: 1px;
}

.search-result-content {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 12.5px;
  line-height: 1.48;
  overflow-wrap: anywhere;
}

.search-term-highlight {
  border-radius: 3px;
  background: var(--color-highlight-bg);
  color: inherit;
  padding: 0 2px;
}

.dropdown-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 6px 2px;
  margin-top: 2px;
  border-top: 1px solid var(--color-line);
}

.view-all-btn {
  border: 0;
  border-radius: 6px;
  padding: 4px 8px;
  background: transparent;
  color: var(--color-accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.view-all-btn:hover {
  background: var(--color-accent-soft);
}

.kbd-hints {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--color-muted);
  font-size: 10px;
}

.kbd-hints kbd {
  padding: 1px 4px;
  border: 1px solid var(--color-line);
  border-radius: 4px;
  background: var(--color-wash);
  font-family: var(--font-family-mono);
  font-size: 9.5px;
}

/* Filter Popover */
.search-filter-popover {
  padding: 12px;
  display: grid;
  gap: 11px;
}

.filter-section {
  display: grid;
  gap: 6px;
}

.filter-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.filter-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.filter-label {
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
}

.semantic-coverage-pill {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  font-weight: 600;
}

.semantic-coverage-pill.enabled {
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
}

.filter-segmented {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  overflow: hidden;
  background: var(--color-wash);
}

.filter-segmented > button {
  border: 0;
  border-right: 1px solid var(--color-line);
  padding: 5px 8px;
  background: transparent;
  color: var(--color-muted);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.filter-segmented > button:last-child {
  border-right: 0;
}

.filter-segmented > button.active {
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.filter-segmented > button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.filter-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.filter-pill {
  border: 1px solid var(--color-line);
  border-radius: 999px;
  padding: 3px 9px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.filter-pill:hover {
  border-color: var(--color-muted);
  color: var(--color-ink);
}

.filter-pill.active {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.filter-date-inputs {
  display: flex;
  align-items: center;
  gap: 6px;
}

.filter-date-inputs input {
  flex: 1;
  min-width: 0;
  padding: 5px 7px;
  border: 1px solid var(--color-line);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
}

.date-sep {
  color: var(--color-muted);
  font-size: 12px;
}

.filter-text-input {
  width: 100%;
  padding: 6px 9px;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-surface);
  color: var(--color-ink);
  font-size: 12px;
}

.filter-error {
  color: var(--color-danger);
  font-size: 11px;
}

.filter-syntax-tip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--color-wash);
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.5;
}

.filter-syntax-tip code {
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  color: var(--color-ink);
}

.syntax-tip-btn {
  border: 1px solid var(--color-line);
  border-radius: 5px;
  padding: 0 5px;
  background: var(--color-panel);
  cursor: pointer;
  line-height: 1.45;
}

.syntax-tip-btn:hover:not(:disabled) {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.syntax-tip-btn:hover:not(:disabled) code {
  color: var(--color-accent);
}

.syntax-tip-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.filter-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--color-line);
}

.filter-btn-secondary,
.filter-btn-primary {
  padding: 5px 12px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.filter-btn-secondary {
  border: 1px solid var(--color-line);
  background: var(--color-surface);
  color: var(--color-ink);
}

.filter-btn-primary {
  border: 1px solid var(--color-accent);
  background: var(--color-accent);
  color: var(--color-accent-ink);
}

.filter-btn-secondary:disabled,
.filter-btn-primary:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

/* Recent History Popover */
.search-recent-popover {
  padding: 8px;
  display: grid;
  gap: 6px;
}

.recent-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px;
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 700;
}

.recent-clear-btn {
  border: 0;
  background: transparent;
  color: var(--color-muted);
  font-size: 11px;
  cursor: pointer;
}

.recent-clear-btn:hover {
  color: var(--color-danger);
}

.recent-list {
  display: grid;
  gap: 2px;
}

.recent-item {
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: 7px;
}

.recent-item:hover {
  background: var(--color-wash);
}

.recent-select-btn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}

.recent-query {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent-mode-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
}

.recent-mode-tag.mode-semantic {
  background: var(--color-semantic-soft);
  color: var(--color-semantic);
}

.recent-mode-tag.mode-hybrid {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.recent-remove-btn {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
  font-size: 14px;
  cursor: pointer;
}

.recent-remove-btn:hover {
  color: var(--color-danger);
}

/* Semantic Loading Skeleton Popover */
.search-loading-popover {
  padding: 10px;
  display: grid;
  gap: 10px;
}

.loading-stage-head {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--color-semantic);
  font-size: 12px;
  font-weight: 600;
}

.stage-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  animation: stage-pulse 1s ease-in-out infinite;
}

@keyframes stage-pulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}

.search-skeleton-item {
  display: grid;
  gap: 6px;
  padding: 4px 2px;
}

.sk-meta {
  height: 10px;
}

.sk-text {
  height: 13px;
}

.from-suggest-popover {
  padding: 6px;
  display: grid;
  gap: 4px;
}

.from-suggest-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px 5px;
  border-bottom: 1px solid var(--color-line);
}

.from-suggest-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--color-muted);
}

.from-kbd-hints {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  color: var(--color-muted);
}

.from-kbd-hints kbd {
  padding: 1px 4px;
  border: 1px solid var(--color-line);
  border-radius: 4px;
  font-family: var(--font-family-mono);
  font-size: 9.5px;
  background: var(--color-wash);
}

.from-suggest-list {
  display: grid;
  gap: 2px;
  max-height: 240px;
  overflow-y: auto;
}

.from-suggest-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--color-ink);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.from-suggest-item:hover,
.from-suggest-item.active {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.from-suggest-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.from-suggest-uid {
  flex-shrink: 0;
  font-family: var(--font-family-mono);
  font-size: 11px;
  color: var(--color-muted);
}

.from-suggest-status {
  padding: 10px 8px;
  font-size: 12px;
  color: var(--color-muted);
  text-align: center;
}

@media (max-width: 640px) {
  .search-dropdown,
  .search-popover {
    left: 0;
    right: 0;
    width: auto;
  }

  .filter-two-col {
    grid-template-columns: 1fr;
  }
}
</style>
