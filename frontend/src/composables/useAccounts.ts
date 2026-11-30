import { ref, type Ref } from 'vue';
import { listAccounts as fetchAccounts, saveAccountOrder } from '../api/accounts';
import type { Account, AccountStatusEvent } from '../types';

export interface AccountsComposable {
  accounts: Ref<Account[]>;
  loadAccounts: () => Promise<void>;
  handleAccountStatus: (event: AccountStatusEvent) => void;
  reorderAccounts: (orderedAccountIds: string[]) => Promise<void>;
}

export function useAccounts(): AccountsComposable {
  const accounts: Ref<Account[]> = ref<Account[]>([]);

  async function loadAccounts(): Promise<void> {
    accounts.value = await fetchAccounts();
  }

  function handleAccountStatus(event: AccountStatusEvent): void {
    const account: Account | undefined = accounts.value.find((a) => a.accountId === event.accountId);
    if (account) account.online = event.online;
  }

  async function reorderAccounts(orderedAccountIds: string[]): Promise<void> {
    const previous: Account[] = accounts.value;
    const byId: Map<string, Account> = new Map<string, Account>(
      previous.map((account) => [account.accountId, account]),
    );
    const orderedSet: Set<string> = new Set<string>(orderedAccountIds);
    const ordered: Account[] = orderedAccountIds
      .map((accountId) => byId.get(accountId))
      .filter((account): account is Account => Boolean(account));
    const missing: Account[] = previous.filter((account) => !orderedSet.has(account.accountId));
    accounts.value = [...ordered, ...missing].map((account, index) => ({ ...account, displayOrder: index }));
    try {
      await saveAccountOrder(accounts.value.map((account) => account.accountId));
    } catch (error: unknown) {
      accounts.value = previous;
      throw error;
    }
  }

  return { accounts, loadAccounts, handleAccountStatus, reorderAccounts };
}
