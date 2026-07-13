export const HEARTBEAT_STALE_SECONDS = 90;

export function isWorkerHeartbeatOnline(lastBeatAt: number | null | undefined, now: number): boolean {
  return lastBeatAt != null && now - lastBeatAt <= HEARTBEAT_STALE_SECONDS;
}
