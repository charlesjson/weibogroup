import { computed, ref } from 'vue';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'wg-theme' satisfies string;
const preference = ref<ThemePreference>(readStoredTheme());
const systemDark = ref<boolean>(readSystemDark());

let mediaQueryListenerBound = false;

function readStoredTheme(): ThemePreference {
  if (typeof window === 'undefined') return 'system';
  try {
    const raw: string | null = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    /* localStorage disabled */
  }
  return 'system';
}

function readSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

const resolvedTheme = computed<ResolvedTheme>(() => {
  if (preference.value === 'system') return systemDark.value ? 'dark' : 'light';
  return preference.value;
});

function applyDocumentTheme(): void {
  if (typeof document === 'undefined') return;
  const root: HTMLElement = document.documentElement;
  if (preference.value === 'system') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = preference.value;
  }
  root.style.colorScheme = resolvedTheme.value;
}

export function initTheme(): void {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !mediaQueryListenerBound) {
    mediaQueryListenerBound = true;
    const mq: MediaQueryList = window.matchMedia('(prefers-color-scheme: dark)');
    systemDark.value = mq.matches;
    mq.addEventListener?.('change', (event) => {
      systemDark.value = event.matches;
      applyDocumentTheme();
    });
  }
  applyDocumentTheme();
}

export function useTheme() {
  initTheme();

  function setTheme(next: ThemePreference): void {
    preference.value = next;
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(STORAGE_KEY, next);
      } catch {
        /* localStorage disabled */
      }
    }
    applyDocumentTheme();
  }

  function cycleTheme(): void {
    const order: ThemePreference[] = ['light', 'dark', 'system'];
    const idx: number = order.indexOf(preference.value);
    setTheme(order[(idx + 1) % order.length]);
  }

  return {
    theme: preference,
    resolvedTheme,
    setTheme,
    cycleTheme,
  };
}
