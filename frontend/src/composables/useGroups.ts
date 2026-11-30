import { ref, type Ref } from 'vue';
import { listAccountGroups, saveGroupOrder, setGroupTracked } from '../api/accounts';
import type { Group } from '../types';

export interface GroupsComposable {
  groups: Ref<Group[]>;
  loadGroups: (accountId: string) => Promise<void>;
  setTracked: (accountId: string, groupId: string, tracked: boolean) => Promise<void>;
  reorderGroups: (accountId: string, orderedGroupIds: string[]) => Promise<void>;
}

export function useGroups(): GroupsComposable {
  const groups: Ref<Group[]> = ref<Group[]>([]);

  let pending: { accountId: string; request: Promise<void> } | undefined;
  function loadGroups(accountId: string): Promise<void> {
    // A socket ready frame can arrive during initial selection. Both callers
    // must see the loaded directory before choosing an active group.
    if (pending?.accountId === accountId) return pending.request;
    const request: Promise<void> = listAccountGroups(accountId)
      .then((result) => {
        if (pending?.request === request) groups.value = result;
      })
      .finally(() => {
        if (pending?.request === request) pending = undefined;
      });
    pending = { accountId, request };
    return request;
  }

  async function setTracked(accountId: string, groupId: string, tracked: boolean): Promise<void> {
    await setGroupTracked(accountId, groupId, tracked);
    if (pending?.accountId === accountId) pending = undefined;
  }

  async function reorderGroups(accountId: string, orderedGroupIds: string[]): Promise<void> {
    const previous: Group[] = groups.value;
    const byId: Map<string, Group> = new Map<string, Group>(previous.map((group) => [group.groupId, group]));
    const ordered: Group[] = orderedGroupIds
      .map((groupId) => byId.get(groupId))
      .filter((group): group is Group => Boolean(group));
    const missing: Group[] = previous.filter((group) => !orderedGroupIds.includes(group.groupId));
    groups.value = [...ordered, ...missing].map((group, index) => ({ ...group, displayOrder: index }));
    try {
      await saveGroupOrder(
        accountId,
        groups.value.map((group) => group.groupId),
      );
    } catch (error: unknown) {
      groups.value = previous;
      throw error;
    }
  }

  return { groups, loadGroups, setTracked, reorderGroups };
}
