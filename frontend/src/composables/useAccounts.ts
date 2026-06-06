import { ref } from 'vue';
import { fetchJson } from '../utils/api';
import type { Account } from '../types';

export function useAccounts() {
  const accounts = ref<Account[]>([]);

  async function loadAccounts(): Promise<void> {
    const data = await fetchJson<{ accounts: Account[] }>('/api/accounts');
    accounts.value = data.accounts ?? [];
  }

  return { accounts, loadAccounts };
}
