// Typed client for the /api/admin/telegram-* endpoints. Components import
// these functions instead of building URLs inline, so the wire surface for
// Telegram administration lives in one reviewable place.
import { fetchJson } from '../utils/api';
import type { BotEntry, JobEntry, RouteEntry } from '../admin/telegram/model';

export interface BotPayload {
  label: string;
  chatId?: string;
  botToken?: string;
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: string;
  proxyUsername?: string;
  proxyPassword?: string;
  enabled?: boolean;
  adminChatIds?: string;
  apiRoot?: string;
  defaultTarget?: string;
  remarks?: string;
}

export interface RoutePayload {
  botId: number;
  label: string;
  targetChats: string;
  keywords: string;
  messageTemplate: string;
  enabled: boolean;
  filterAccounts: string;
  filterGroups: string;
  filterSenderUids: string;
  filterSenderNames: string;
}

export interface BotTestResult {
  ok: boolean;
  botUsername?: string;
  botName?: string;
  reason?: string;
  error?: string;
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

export async function listBots(): Promise<BotEntry[]> {
  return (await fetchJson<{ bots: BotEntry[] }>('/api/admin/telegram-bots')).bots ?? [];
}

export async function listRoutes(): Promise<RouteEntry[]> {
  return (await fetchJson<{ routes: RouteEntry[] }>('/api/admin/telegram-routes')).routes ?? [];
}

export async function listDeliveryJobs(limit = 30): Promise<JobEntry[]> {
  return (await fetchJson<{ jobs: JobEntry[] }>(`/api/admin/telegram-jobs?limit=${limit}`)).jobs ?? [];
}

export async function createBot(payload: BotPayload): Promise<void> {
  await fetchJson('/api/admin/telegram-bots', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload) });
}

export async function updateBot(id: number, payload: Partial<BotPayload>): Promise<void> {
  await fetchJson(`/api/admin/telegram-bots/${id}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(payload) });
}

export async function deleteBot(id: number): Promise<void> {
  await fetchJson(`/api/admin/telegram-bots/${id}`, { method: 'DELETE' });
}

export async function testBot(id: number): Promise<BotTestResult> {
  return fetchJson<BotTestResult>(`/api/admin/telegram-bots/${id}/test`, { method: 'POST' });
}

export async function createRoute(payload: RoutePayload): Promise<void> {
  await fetchJson('/api/admin/telegram-routes', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload) });
}

export async function updateRoute(id: number, payload: RoutePayload): Promise<void> {
  await fetchJson(`/api/admin/telegram-routes/${id}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(payload) });
}

export async function deleteRoute(id: number): Promise<void> {
  await fetchJson(`/api/admin/telegram-routes/${id}`, { method: 'DELETE' });
}
