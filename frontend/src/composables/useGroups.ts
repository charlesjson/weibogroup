import { ref } from 'vue';
import { listAccountGroups, saveGroupOrder, setGroupTracked } from '../api/accounts';
import type { Group } from '../types';

export function useGroups() {
  const groups = ref<Group[]>([]);

  async function loadGroups(accountId: string): Promise<void> {
    groups.value = await listAccountGroups(accountId);
  }

  async function setTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
    await setGroupTracked(accountId, groupId, tracked);
  }

  async function reorderGroups(accountId: string, orderedGroupIds: string[]): Promise<void> {
    const previous = groups.value;
    const byId = new Map(previous.map((group) => [group.groupId, group]));
    const ordered = orderedGroupIds.map((groupId) => byId.get(groupId)).filter((group): group is Group => Boolean(group));
    const missing = previous.filter((group) => !orderedGroupIds.includes(group.groupId));
    groups.value = [...ordered, ...missing].map((group, index) => ({ ...group, displayOrder: index }));
    try {
      await saveGroupOrder(accountId, groups.value.map((group) => group.groupId));
    } catch (error) {
      groups.value = previous;
      throw error;
    }
  }

  return { groups, loadGroups, setTracked, reorderGroups };
}
