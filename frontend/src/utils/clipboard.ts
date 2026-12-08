function fallbackCopyText(text: string): boolean {
  const textarea: HTMLTextAreaElement = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const copied: boolean = document.execCommand('copy');
  textarea.remove();
  return copied;
}

export async function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      if (fallbackCopyText(text)) return;
      throw new Error('Clipboard write failed');
    }
  }
  if (!fallbackCopyText(text)) throw new Error('Clipboard write failed');
}

export interface ExtractedAttachment {
  file: File;
  isDirectory: boolean;
}

/**
 * Extracts a pasted or dropped file from a DataTransfer payload.
 * Returns null when the clipboard only carries text/HTML without a file.
 */
export function extractClipboardAttachment(data: DataTransfer | null): ExtractedAttachment | null {
  if (!data) return null;
  const items: DataTransferItem[] = Array.from(data.items ?? []);
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      return { file: new File([], entry.name || 'folder'), isDirectory: true };
    }
    const file: File | null = item.getAsFile();
    if (file) {
      return { file, isDirectory: false };
    }
  }
  const fallbackFile: File | undefined = data.files?.[0];
  if (fallbackFile) {
    return { file: fallbackFile, isDirectory: false };
  }
  return null;
}

export function fileExtBadge(filename: string): string {
  const m: RegExpMatchArray | null = filename.match(/\.([a-zA-Z0-9]{1,6})$/);
  return m ? m[1].toUpperCase() : 'FILE';
}

export type AttachmentKind = 'image' | 'video' | 'file';

export function isMp4VideoFile(file: File): boolean {
  return file.type === 'video/mp4' || file.name.toLowerCase().endsWith('.mp4');
}

export function normalizeMp4VideoFile(file: File): File {
  const lowerName: string = file.name.toLowerCase();
  const fileName: string = lowerName.endsWith('.mp4') ? file.name : `${file.name || 'video'}.mp4`;
  if (file.type === 'video/mp4' && file.name === fileName) return file;
  return new File([file], fileName, { type: 'video/mp4', lastModified: file.lastModified });
}

export function classifyAttachmentFile(file: File): AttachmentKind {
  if (file.type.startsWith('image/')) return 'image';
  if (isMp4VideoFile(file)) return 'video';
  return 'file';
}

export function readVideoMetadata(file: File): Promise<{ width: number; height: number; duration: number }> {
  return new Promise((resolve, reject): void => {
    const video: HTMLVideoElement = document.createElement('video');
    const url: string = URL.createObjectURL(file);
    video.preload = 'metadata';
    video.onloadedmetadata = (): void => {
      const metadata = {
        width: video.videoWidth,
        height: video.videoHeight,
        duration: video.duration,
      };
      URL.revokeObjectURL(url);
      resolve(metadata);
    };
    video.onerror = (): void => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read MP4 metadata'));
    };
    video.src = url;
  });
}
