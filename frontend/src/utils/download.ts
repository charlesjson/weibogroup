import { AUTHENTICATION_REQUIRED_EVENT, HttpError } from './api';

export interface DownloadProgress {
  loaded: number;
  total: number | null;
  percent: number | null;
}

export interface DownloadWithProgressOptions {
  fallbackFilename: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface DownloadWithProgressResult {
  filename: string;
  size: number;
  contentDisposition: string | null;
}

/** Downloads a browser-generated Blob and releases its object URL after the
 * browser has had a chance to start the download. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url: string = URL.createObjectURL(blob);
  const anchor: HTMLAnchorElement = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** Extracts a download filename from a Content-Disposition header (RFC 5987 + ASCII fallback). */
export function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const starMatch: RegExpExecArray | null = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded: string = decodeURIComponent(starMatch[1].trim().replace(/^"(.*)"$/, '$1'));
      if (decoded) return decoded;
    } catch {
      // Fall through to plain filename parsing.
    }
  }
  const plainMatch: RegExpExecArray | null = /filename\s*=\s*"([^"\r\n]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(
    header,
  );
  const candidate: string | undefined = (plainMatch?.[1] ?? plainMatch?.[2])?.trim();
  return candidate || null;
}

/**
 * Fetches a same-origin authenticated download URL, reporting streaming byte
 * progress via ReadableStream when available, then triggers browser download.
 */
export async function downloadUrlWithProgress(
  url: string,
  options: DownloadWithProgressOptions,
): Promise<DownloadWithProgressResult> {
  const { fallbackFilename, timeoutMs = 10 * 60 * 1000, signal: externalSignal, onProgress } = options;

  const controller = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromCaller = (): void => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', abortFromCaller, { once: true });

  try {
    const response: Response = await fetch(url, {
      credentials: 'include',
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const detail: string = String(body.error || response.statusText);
      const code: string | undefined = typeof body.code === 'string' ? body.code : undefined;
      if (response.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new Event(AUTHENTICATION_REQUIRED_EVENT));
      }
      throw new HttpError(response.status, code, detail);
    }

    const contentDisposition: string | null = response.headers.get('content-disposition');
    const filename: string = parseContentDispositionFilename(contentDisposition) ?? fallbackFilename;
    const rawLength: string | null = response.headers.get('content-length');
    const parsedLength: number = rawLength ? Number.parseInt(rawLength, 10) : Number.NaN;
    const total: number | null = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : null;
    const contentType: string = response.headers.get('content-type') || 'application/octet-stream';

    let blob: Blob;
    if (onProgress && response.body && typeof response.body.getReader === 'function') {
      const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
      const chunks: BlobPart[] = [];
      let loaded: number = 0;
      let lastReportAt: number = 0;
      const report = (force: boolean): void => {
        const now: number = Date.now();
        if (!force && now - lastReportAt < 80) return;
        lastReportAt = now;
        const percent: number | null =
          total && total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
        onProgress({ loaded, total, percent });
      };

      report(true);
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value.slice());
            loaded += value.byteLength;
            report(false);
          }
        }
      } finally {
        reader.releaseLock();
      }
      report(true);
      blob = new Blob(chunks, { type: contentType });
    } else {
      blob = await response.blob();
      onProgress?.({ loaded: blob.size, total: total ?? blob.size, percent: 100 });
    }

    downloadBlob(blob, filename);
    return { filename, size: blob.size, contentDisposition };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abortFromCaller);
  }
}
