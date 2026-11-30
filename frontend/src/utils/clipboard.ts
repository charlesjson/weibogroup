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
