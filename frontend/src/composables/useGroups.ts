import { ref } from 'vue';
import { fetchJson } from '../utils/api';
import type { Group } from '../types';

export function useGroups() {
  const groups = ref<Group[]>([]);

  async function loadGroups(accountId: string): Promise<void> {
    const data = await fetchJson<{ groups: Group[] }>(`/api/accounts/${encodeURIComponent(accountId)}/groups`);
    groups.value = data.groups ?? [];
  }

  async function setTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
    await fetchJson(`/api/admin/accounts/${encodeURIComponent(accountId)}/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tracked }),
    });
  }

  return { groups, loadGroups, setTracked };
}
