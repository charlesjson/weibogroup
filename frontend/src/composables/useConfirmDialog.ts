import { ref, type Ref } from 'vue';

export interface ConfirmDialogState {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  busy: boolean;
  onConfirm: () => Promise<void>;
}

export interface OpenConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}

export interface UseConfirmDialogOptions {
  defaultConfirmLabel: () => string;
  onError?: (error: unknown) => void;
}

export interface UseConfirmDialogResult {
  confirmDialog: Ref<ConfirmDialogState | null>;
  openConfirmDialog: (options: OpenConfirmDialogOptions) => void;
  closeConfirmDialog: () => void;
  submitConfirmDialog: () => Promise<void>;
}

export function useConfirmDialog(options: UseConfirmDialogOptions): UseConfirmDialogResult {
  const confirmDialog = ref<ConfirmDialogState | null>(null);

  function openConfirmDialog(dialogOptions: OpenConfirmDialogOptions): void {
    confirmDialog.value = {
      title: dialogOptions.title,
      message: dialogOptions.message,
      confirmLabel: dialogOptions.confirmLabel ?? options.defaultConfirmLabel(),
      danger: dialogOptions.danger,
      busy: false,
      onConfirm: dialogOptions.onConfirm,
    };
  }

  function closeConfirmDialog(): void {
    if (confirmDialog.value?.busy) return;
    confirmDialog.value = null;
  }

  async function submitConfirmDialog(): Promise<void> {
    const dlg = confirmDialog.value;
    if (!dlg || dlg.busy) return;
    dlg.busy = true;
    try {
      await dlg.onConfirm();
      confirmDialog.value = null;
    } catch (error: unknown) {
      if (options.onError) {
        options.onError(error);
      } else {
        throw error;
      }
    } finally {
      if (confirmDialog.value === dlg) {
        dlg.busy = false;
      }
    }
  }

  return {
    confirmDialog,
    openConfirmDialog,
    closeConfirmDialog,
    submitConfirmDialog,
  };
}
