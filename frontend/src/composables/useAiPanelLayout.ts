import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue';

const MIN_WIDTH = 260 satisfies number;
const DEFAULT_WIDTH = 360 satisfies number;
const MAX_WIDTH = 640 satisfies number;
const WIDTH_KEY = 'weibogroup:ai-panel-width' satisfies string;
const COLLAPSED_KEY = 'weibogroup:ai-panel-collapsed' satisfies string;

function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function savePreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Layout still works without browser storage. */
  }
}

export function useAiPanelLayout(container: Ref<HTMLElement | null>) {
  const savedWidth: number = Number(readPreference(WIDTH_KEY));
  const preferredWidth: Ref<number> = ref(
    Number.isFinite(savedWidth) && savedWidth >= MIN_WIDTH && savedWidth <= MAX_WIDTH
      ? savedWidth
      : DEFAULT_WIDTH,
  );
  const desktopCollapsed: Ref<boolean> = ref(readPreference(COLLAPSED_KEY) === 'true');
  const isNarrow: Ref<boolean> = ref(window.matchMedia('(max-width: 960px)').matches);
  const maxWidth: Ref<number> = ref(MAX_WIDTH);
  const width = computed<number>(() => Math.min(preferredWidth.value, maxWidth.value));
  const resizing: Ref<boolean> = ref(false);
  let observer: ResizeObserver | undefined;
  let media: MediaQueryList | undefined;
  let drag: { pointerId: number; startX: number; startWidth: number; target: HTMLElement } | undefined;

  function updateBounds(): void {
    const element: HTMLElement | null = container.value;
    if (!element || isNarrow.value) return;
    const groups: Element | null = element.querySelector('.group-column');
    // Reserve space for the conversation, including while the account rail animates.
    maxWidth.value = Math.max(
      MIN_WIDTH,
      Math.min(MAX_WIDTH, element.clientWidth - (groups?.getBoundingClientRect().width ?? 248) - 280),
    );
  }

  function setWidth(value: number): void {
    preferredWidth.value = Math.round(Math.max(MIN_WIDTH, Math.min(maxWidth.value, value)));
  }

  function finishResize(): void {
    const current: typeof drag = drag;
    drag = undefined;
    resizing.value = false;
    if (!current) return;
    savePreference(WIDTH_KEY, String(preferredWidth.value));
    if (current.target.hasPointerCapture(current.pointerId))
      current.target.releasePointerCapture(current.pointerId);
  }

  function startResize(event: PointerEvent): void {
    if (isNarrow.value || desktopCollapsed.value || event.button !== 0) return;
    updateBounds();
    const target = event.currentTarget as HTMLElement;
    drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: width.value, target };
    target.setPointerCapture(event.pointerId);
    target.focus();
    resizing.value = true;
    event.preventDefault();
  }

  function moveResize(event: PointerEvent): void {
    if (!drag || drag.pointerId !== event.pointerId) return;
    setWidth(drag.startWidth + drag.startX - event.clientX);
  }

  function resetWidth(): void {
    finishResize();
    preferredWidth.value = DEFAULT_WIDTH;
    savePreference(WIDTH_KEY, String(DEFAULT_WIDTH));
  }

  function resizeWithKeyboard(event: KeyboardEvent): void {
    const step: 16 | 48 = event.shiftKey ? 48 : 16;
    switch (event.key) {
      case 'ArrowLeft':
        setWidth(width.value + step);
        break;
      case 'ArrowRight':
        setWidth(width.value - step);
        break;
      case 'Home':
        setWidth(MIN_WIDTH);
        break;
      case 'End':
        setWidth(maxWidth.value);
        break;
      case 'Enter':
        resetWidth();
        break;
      default:
        return;
    }
    event.preventDefault();
    savePreference(WIDTH_KEY, String(preferredWidth.value));
  }

  function toggleDesktop(): void {
    finishResize();
    desktopCollapsed.value = !desktopCollapsed.value;
    savePreference(COLLAPSED_KEY, String(desktopCollapsed.value));
  }

  function onMediaChange(event: MediaQueryListEvent): void {
    finishResize();
    isNarrow.value = event.matches;
    updateBounds();
  }

  function observeContainer(): void {
    finishResize();
    observer?.disconnect();
    if (container.value) observer?.observe(container.value);
    updateBounds();
  }

  watch(container, observeContainer, { flush: 'post' });
  onMounted(() => {
    observer = new ResizeObserver(updateBounds);
    media = window.matchMedia('(max-width: 960px)');
    media.addEventListener('change', onMediaChange);
    observeContainer();
  });
  onUnmounted(() => {
    finishResize();
    observer?.disconnect();
    media?.removeEventListener('change', onMediaChange);
  });

  return {
    desktopCollapsed,
    isNarrow,
    minWidth: MIN_WIDTH,
    maxWidth,
    width,
    resizing,
    startResize,
    moveResize,
    finishResize,
    resetWidth,
    resizeWithKeyboard,
    toggleDesktop,
  };
}
