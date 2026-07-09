import { ref } from 'vue';
import { listAccounts as fetchAccounts } from '../api/accounts';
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

  return { accounts, loadAccounts, handleAccountStatus };
}
