import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue';

export const ACCOUNT_MIN_WIDTH = 180 satisfies number;
export const ACCOUNT_DEFAULT_WIDTH = 264 satisfies number;
export const ACCOUNT_MAX_WIDTH = 420 satisfies number;
export const ACCOUNT_COLLAPSED_WIDTH = 60 satisfies number;
const ACCOUNT_WIDTH_KEY = 'weibogroup:viewer-account-width' satisfies string;

export const GROUP_MIN_WIDTH = 190 satisfies number;
export const GROUP_DEFAULT_WIDTH = 248 satisfies number;
export const GROUP_MAX_WIDTH = 480 satisfies number;
const GROUP_WIDTH_KEY = 'weibogroup:viewer-group-width' satisfies string;

const MIN_MESSAGE_WIDTH = 320 satisfies number;

function readWidth(key: string, min: number, max: number, fallback: number): number {
  try {
    const parsed = Number(localStorage.getItem(key));
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) return Math.round(parsed);
  } catch {
    /* ignore storage failures */
  }
  return fallback;
}

function saveWidth(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(Math.round(value)));
  } catch {
    /* ignore storage failures */
  }
}

function clamp(val: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(max, val)));
}

export type ViewerResizableColumn = 'account' | 'group';

export function useViewerColumns(shellRef: Ref<HTMLElement | null>, accountCollapsed: Ref<boolean>) {
  const preferredAccountWidth = ref<number>(
    readWidth(ACCOUNT_WIDTH_KEY, ACCOUNT_MIN_WIDTH, ACCOUNT_MAX_WIDTH, ACCOUNT_DEFAULT_WIDTH),
  );
  const preferredGroupWidth = ref<number>(
    readWidth(GROUP_WIDTH_KEY, GROUP_MIN_WIDTH, GROUP_MAX_WIDTH, GROUP_DEFAULT_WIDTH),
  );
  const isNarrow = ref<boolean>(
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 960px)').matches : false,
  );
  const shellWidth = ref<number>(1440);
  const resizing = ref<ViewerResizableColumn | null>(null);

  let observer: ResizeObserver | undefined;
  let media: MediaQueryList | undefined;
  let drag:
    | {
        which: ViewerResizableColumn;
        pointerId: number;
        startX: number;
        startWidth: number;
        target: HTMLElement;
      }
    | undefined;

  const accountMax = computed<number>(() => {
    if (isNarrow.value) return ACCOUNT_MAX_WIDTH;
    return Math.max(
      ACCOUNT_MIN_WIDTH,
      Math.min(ACCOUNT_MAX_WIDTH, shellWidth.value - GROUP_MIN_WIDTH - MIN_MESSAGE_WIDTH),
    );
  });

  const accountWidth = computed<number>(() =>
    clamp(preferredAccountWidth.value, ACCOUNT_MIN_WIDTH, accountMax.value),
  );

  const effectiveAccountWidth = computed<number>(() =>
    accountCollapsed.value ? ACCOUNT_COLLAPSED_WIDTH : accountWidth.value,
  );

  const groupMax = computed<number>(() => {
    if (isNarrow.value) return GROUP_MAX_WIDTH;
    return Math.max(
      GROUP_MIN_WIDTH,
      Math.min(GROUP_MAX_WIDTH, shellWidth.value - effectiveAccountWidth.value - MIN_MESSAGE_WIDTH),
    );
  });

  const groupWidth = computed<number>(() =>
    clamp(preferredGroupWidth.value, GROUP_MIN_WIDTH, groupMax.value),
  );

  function updateBounds(): void {
    const el = shellRef.value;
    if (!el || isNarrow.value) return;
    if (el.clientWidth > 0) shellWidth.value = el.clientWidth;
  }

  function setColumnWidth(which: ViewerResizableColumn, value: number): void {
    if (which === 'account') {
      preferredAccountWidth.value = clamp(value, ACCOUNT_MIN_WIDTH, accountMax.value);
    } else {
      preferredGroupWidth.value = clamp(value, GROUP_MIN_WIDTH, groupMax.value);
    }
  }

  function startResize(which: ViewerResizableColumn, event: PointerEvent): void {
    if (isNarrow.value || event.button !== 0) return;
    if (which === 'account' && accountCollapsed.value) return;
    updateBounds();
    const target = event.currentTarget as HTMLElement;
    const startWidth = which === 'account' ? accountWidth.value : groupWidth.value;
    drag = { which, pointerId: event.pointerId, startX: event.clientX, startWidth, target };
    target.setPointerCapture(event.pointerId);
    target.focus();
    resizing.value = which;
    event.preventDefault();
  }

  function moveResize(event: PointerEvent): void {
    if (!drag || drag.pointerId !== event.pointerId) return;
    setColumnWidth(drag.which, drag.startWidth + event.clientX - drag.startX);
  }

  function finishResize(): void {
    const current = drag;
    drag = undefined;
    resizing.value = null;
    if (!current) return;
    if (current.which === 'account') {
      saveWidth(ACCOUNT_WIDTH_KEY, preferredAccountWidth.value);
    } else {
      saveWidth(GROUP_WIDTH_KEY, preferredGroupWidth.value);
    }
    if (current.target.hasPointerCapture(current.pointerId)) {
      current.target.releasePointerCapture(current.pointerId);
    }
  }

  function resetWidth(which: ViewerResizableColumn): void {
    finishResize();
    if (which === 'account') {
      preferredAccountWidth.value = ACCOUNT_DEFAULT_WIDTH;
      saveWidth(ACCOUNT_WIDTH_KEY, ACCOUNT_DEFAULT_WIDTH);
    } else {
      preferredGroupWidth.value = GROUP_DEFAULT_WIDTH;
      saveWidth(GROUP_WIDTH_KEY, GROUP_DEFAULT_WIDTH);
    }
  }

  function resizeWithKeyboard(which: ViewerResizableColumn, event: KeyboardEvent): void {
    const step = event.shiftKey ? 48 : 16;
    const current = which === 'account' ? accountWidth.value : groupWidth.value;
    const min = which === 'account' ? ACCOUNT_MIN_WIDTH : GROUP_MIN_WIDTH;
    const max = which === 'account' ? accountMax.value : groupMax.value;
    switch (event.key) {
      case 'ArrowLeft':
        setColumnWidth(which, current - step);
        break;
      case 'ArrowRight':
        setColumnWidth(which, current + step);
        break;
      case 'Home':
        setColumnWidth(which, min);
        break;
      case 'End':
        setColumnWidth(which, max);
        break;
      case 'Enter':
        resetWidth(which);
        return;
      default:
        return;
    }
    event.preventDefault();
    saveWidth(
      which === 'account' ? ACCOUNT_WIDTH_KEY : GROUP_WIDTH_KEY,
      which === 'account' ? preferredAccountWidth.value : preferredGroupWidth.value,
    );
  }

  function onMediaChange(event: MediaQueryListEvent): void {
    finishResize();
    isNarrow.value = event.matches;
    updateBounds();
  }

  function observeShell(): void {
    finishResize();
    observer?.disconnect();
    if (shellRef.value) observer?.observe(shellRef.value);
    updateBounds();
  }

  watch(shellRef, observeShell, { flush: 'post' });

  onMounted(() => {
    observer = new ResizeObserver(updateBounds);
    media = window.matchMedia('(max-width: 960px)');
    media.addEventListener('change', onMediaChange);
    observeShell();
  });

  onUnmounted(() => {
    finishResize();
    observer?.disconnect();
    media?.removeEventListener('change', onMediaChange);
  });

  return {
    accountWidth,
    groupWidth,
    accountMin: ACCOUNT_MIN_WIDTH,
    accountMax,
    groupMin: GROUP_MIN_WIDTH,
    groupMax,
    resizing,
    startResize,
    moveResize,
    finishResize,
    resetWidth,
    resizeWithKeyboard,
  };
}
