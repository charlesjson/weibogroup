import { ref } from 'vue';
import { listAccountGroups, setGroupTracked } from '../api/accounts';
import type { Group } from '../types';

export function useGroups() {
  const groups = ref<Group[]>([]);

  async function loadGroups(accountId: string): Promise<void> {
    groups.value = await listAccountGroups(accountId);
  }

  async function setTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
    await setGroupTracked(accountId, groupId, tracked);
  }

  return { groups, loadGroups, setTracked };
}
