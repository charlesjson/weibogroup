import { fetchJson } from '../utils/api';

export interface ResolvedVideo {
  videoUrl: string;
  thumbnailUrl?: string;
  title?: string;
  durationSeconds?: number;
}

export function resolveVideo(accountId: string, url: string): Promise<ResolvedVideo> {
  return fetchJson(`/api/ui/assets/video?${new URLSearchParams({ accountId, url })}`, { timeoutMs: 20_000 });
}
