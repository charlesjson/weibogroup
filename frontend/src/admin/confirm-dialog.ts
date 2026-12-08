import { ref } from 'vue';

interface ConfirmDialogOptions {
  message: string;
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface AlertDialogOptions {
  message: string;
  title?: string;
  confirmLabel?: string;
  danger?: boolean;
}

interface PromptDialogOptions extends ConfirmDialogOptions {
  placeholder?: string;
  expectedValue?: string;
}

type ActiveConfirmDialog =
  | ({
      mode: 'alert';
      resolve: () => void;
    } & AlertDialogOptions)
  | ({
      mode: 'confirm';
      resolve: (confirmed: boolean) => void;
    } & ConfirmDialogOptions)
  | ({
      mode: 'prompt';
      resolve: (value: string | null) => void;
    } & PromptDialogOptions);

export const activeConfirmDialog = ref<ActiveConfirmDialog | null>(null);

function dismissPending(): void {
  const current: typeof activeConfirmDialog.value = activeConfirmDialog.value;
  if (!current) return;
  activeConfirmDialog.value = null;
  if (current.mode === 'alert') current.resolve();
  else if (current.mode === 'confirm') current.resolve(false);
  else current.resolve(null);
}

export function requestAlert(options: string | AlertDialogOptions): Promise<void> {
  dismissPending();
  const normalized: AlertDialogOptions = typeof options === 'string' ? { message: options } : options;
  return new Promise<void>((resolve) => {
    activeConfirmDialog.value = {
      mode: 'alert',
      danger: false,
      ...normalized,
      resolve,
    };
  });
}

export function requestConfirm(options: string | ConfirmDialogOptions): Promise<boolean> {
  dismissPending();
  const normalized: ConfirmDialogOptions = typeof options === 'string' ? { message: options } : options;
  return new Promise<boolean>((resolve) => {
    activeConfirmDialog.value = {
      mode: 'confirm',
      danger: true,
      ...normalized,
      resolve,
    };
  });
}

export function requestPrompt(options: PromptDialogOptions): Promise<string | null> {
  dismissPending();
  return new Promise<string | null>((resolve) => {
    activeConfirmDialog.value = {
      mode: 'prompt',
      danger: true,
      ...options,
      resolve,
    };
  });
}

export function cancelActiveConfirmDialog(): void {
  dismissPending();
}

export function submitActiveConfirmDialog(inputValue = ''): void {
  const current: typeof activeConfirmDialog.value = activeConfirmDialog.value;
  if (!current) return;
  if (current.mode === 'alert') {
    activeConfirmDialog.value = null;
    current.resolve();
    return;
  }
  if (current.mode === 'prompt') {
    if (current.expectedValue !== undefined && inputValue !== current.expectedValue) return;
    activeConfirmDialog.value = null;
    current.resolve(inputValue);
    return;
  }
  activeConfirmDialog.value = null;
  current.resolve(true);
}
