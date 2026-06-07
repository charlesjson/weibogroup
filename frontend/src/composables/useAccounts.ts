import { ref } from 'vue';
import { fetchJson } from '../utils/api';
import type { Account, AccountStatusEvent } from '../types';

export function useAccounts() {
  const accounts = ref<Account[]>([]);

  async function loadAccounts(): Promise<void> {
    const data = await fetchJson<{ accounts: Account[] }>('/api/accounts');
    accounts.value = data.accounts ?? [];
  }

  function handleAccountStatus(event: AccountStatusEvent): void {
    const account = accounts.value.find((a) => a.accountId === event.accountId);
    if (account) account.online = event.online;
  }

  return { accounts, loadAccounts, handleAccountStatus };
}
