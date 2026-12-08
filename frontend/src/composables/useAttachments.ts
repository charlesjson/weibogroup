import { onUnmounted, ref } from 'vue';
import type { VideoMetadata } from '../api/messages';
import {
  classifyAttachmentFile,
  extractClipboardAttachment,
  isMp4VideoFile,
  normalizeMp4VideoFile,
  readVideoMetadata,
} from '../utils/clipboard';

const MAX_IMAGE_BYTES: number = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES: number = 100 * 1024 * 1024;
const MAX_FILE_BYTES: number = 100 * 1024 * 1024;

export interface PendingImageAttachment {
  blob: Blob;
  fileName: string;
  previewUrl: string;
}

export function useAttachments(options: {
  canAttach?: () => boolean;
  onError: (message: string) => void;
  onClearError?: () => void;
  onBeforeAttach?: () => void;
  t: (key: string, params?: Record<string, unknown>) => string;
}) {
  const pendingImage = ref<PendingImageAttachment | null>(null);
  const pendingVideo = ref<File | null>(null);
  const pendingVideoMetadata = ref<VideoMetadata | null>(null);
  const pendingFile = ref<File | null>(null);
  const isDraggingFile = ref<boolean>(false);
  let dragDepth: number = 0;
  let attachGeneration: number = 0;

  const canAttach = (): boolean => (options.canAttach ? options.canAttach() : true);

  function clearPendingImage(): void {
    attachGeneration++;
    if (pendingImage.value) {
      URL.revokeObjectURL(pendingImage.value.previewUrl);
      pendingImage.value = null;
    }
  }

  function clearPendingVideo(): void {
    attachGeneration++;
    pendingVideo.value = null;
    pendingVideoMetadata.value = null;
  }

  function clearPendingFile(): void {
    attachGeneration++;
    pendingFile.value = null;
  }

  function resetAttachments(): void {
    clearPendingImage();
    clearPendingVideo();
    clearPendingFile();
    dragDepth = 0;
    isDraggingFile.value = false;
  }

  function attachImage(file: Blob, fileName = file instanceof File ? file.name : ''): void {
    if (file.size > MAX_IMAGE_BYTES) {
      options.onError(options.t('viewer.imageTooLarge', { max: Math.floor(MAX_IMAGE_BYTES / 1024 / 1024) }));
      return;
    }
    if (!file.type.startsWith('image/')) {
      options.onError(options.t('viewer.imageTypeInvalid'));
      return;
    }
    clearPendingImage();
    clearPendingVideo();
    clearPendingFile();
    const ext: string = file.type.slice('image/'.length).split('+')[0] || 'png';
    pendingImage.value = {
      blob: file,
      fileName: fileName || `clipboard.${ext}`,
      previewUrl: URL.createObjectURL(file),
    };
    options.onClearError?.();
  }

  async function attachVideo(file: File): Promise<void> {
    if (!isMp4VideoFile(file)) {
      options.onError(options.t('viewer.invalidVideoFile'));
      return;
    }
    const normalized: File = normalizeMp4VideoFile(file);
    if (normalized.size >= MAX_VIDEO_BYTES) {
      options.onError(options.t('viewer.videoTooLarge'));
      return;
    }
    const gen: number = ++attachGeneration;
    try {
      const metadata: VideoMetadata = await readVideoMetadata(normalized);
      if (gen !== attachGeneration) return;
      if (!Number.isFinite(metadata.duration) || metadata.duration >= 300) {
        options.onError(options.t('viewer.videoTooLong'));
        return;
      }
      clearPendingImage();
      clearPendingFile();
      pendingVideo.value = normalized;
      pendingVideoMetadata.value = metadata;
      options.onClearError?.();
    } catch {
      if (gen === attachGeneration) {
        options.onError(options.t('viewer.invalidVideoFile'));
      }
    }
  }

  function attachFile(file: File): void {
    if (file.size === 0) {
      options.onError(options.t('viewer.fileEmpty'));
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      options.onError(options.t('viewer.fileTooLarge', { max: Math.floor(MAX_FILE_BYTES / 1024 / 1024) }));
      return;
    }
    clearPendingImage();
    clearPendingVideo();
    pendingFile.value = file;
    options.onClearError?.();
  }

  function readPickedFile(event: Event): File | undefined {
    const input = event.target as HTMLInputElement;
    const file: File | undefined = input.files?.[0];
    input.value = '';
    return file;
  }

  function onPickImage(event: Event): void {
    const file = readPickedFile(event);
    if (file) attachImage(file, file.name);
  }

  async function onPickVideo(event: Event): Promise<void> {
    const file = readPickedFile(event);
    if (file) await attachVideo(file);
  }

  function onPickFile(event: Event): void {
    const file = readPickedFile(event);
    if (file) attachFile(file);
  }

  function handleTransfer(data: DataTransfer | null): boolean {
    const extracted = extractClipboardAttachment(data);
    if (!extracted) return false;
    options.onBeforeAttach?.();
    if (extracted.isDirectory || extracted.file.size === 0) {
      options.onError(options.t('viewer.fileEmpty'));
      return true;
    }
    const file: File = extracted.file;
    const kind = classifyAttachmentFile(file);
    if (kind === 'image') attachImage(file, file.name);
    else if (kind === 'video') void attachVideo(file);
    else attachFile(file);
    return true;
  }

  function onPaste(event: ClipboardEvent): void {
    if (!canAttach()) return;
    if (handleTransfer(event.clipboardData)) event.preventDefault();
  }

  function hasFileTransfer(event: DragEvent): boolean {
    return Array.from(event.dataTransfer?.types ?? []).includes('Files');
  }

  function onDragEnter(event: DragEvent): void {
    if (!canAttach() || !hasFileTransfer(event)) return;
    dragDepth += 1;
    isDraggingFile.value = true;
  }

  function onDragOver(event: DragEvent): void {
    if (!canAttach() || !hasFileTransfer(event)) return;
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }

  function onDragLeave(event: DragEvent): void {
    if (!hasFileTransfer(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) isDraggingFile.value = false;
  }

  function onDrop(event: DragEvent): void {
    dragDepth = 0;
    isDraggingFile.value = false;
    if (!canAttach()) return;
    handleTransfer(event.dataTransfer);
  }

  onUnmounted(resetAttachments);

  return {
    pendingImage,
    pendingVideo,
    pendingVideoMetadata,
    pendingFile,
    isDraggingFile,
    clearPendingImage,
    clearPendingVideo,
    clearPendingFile,
    resetAttachments,
    onPickImage,
    onPickVideo,
    onPickFile,
    onPaste,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
  };
}
