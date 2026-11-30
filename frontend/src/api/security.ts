import { fetchJson } from '../utils/api';

export interface SecurityAuditEvent {
  id: number;
  actorUsername: string | null;
  targetUsername: string | null;
  action: string;
  outcome: 'success' | 'failure';
  ipAddress: string | null;
  detailJson: Record<string, unknown>;
  createdAt: number;
}

export async function listSecurityAuditEvents(limit = 200): Promise<SecurityAuditEvent[]> {
  const params: URLSearchParams = new URLSearchParams({ limit: String(limit) });
  return (await fetchJson<{ events: SecurityAuditEvent[] }>(`/api/admin/security-audit?${params}`)).events;
}
