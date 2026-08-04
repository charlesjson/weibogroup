import { ref } from 'vue';
import { listAccounts as fetchAccounts, saveAccountOrder } from '../api/accounts';
import type { Account, AccountStatusEvent } from '../types';

export function useAccounts() {
  const accounts = ref<Account[]>([]);

  async function loadAccounts(): Promise<void> {
    accounts.value = await fetchAccounts();
  }

  function handleAccountStatus(event: AccountStatusEvent): void {
    const account = accounts.value.find((a) => a.accountId === event.accountId);
    if (account) account.online = event.online;
  }

  async function reorderAccounts(orderedAccountIds: string[]): Promise<void> {
    const previous = accounts.value;
    const byId = new Map(previous.map((account) => [account.accountId, account]));
    const orderedSet = new Set(orderedAccountIds);
    const ordered = orderedAccountIds
      .map((accountId) => byId.get(accountId))
      .filter((account): account is Account => Boolean(account));
    const missing = previous.filter((account) => !orderedSet.has(account.accountId));
    accounts.value = [...ordered, ...missing].map((account, index) => ({ ...account, displayOrder: index }));
    try {
      await saveAccountOrder(accounts.value.map((account) => account.accountId));
    } catch (error) {
      accounts.value = previous;
      throw error;
    }
  }

  return { accounts, loadAccounts, handleAccountStatus, reorderAccounts };
}
