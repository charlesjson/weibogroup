import { readonly, ref } from 'vue';
import {
  getAuthStatus, getCurrentUser, loginUser, logoutUser, registerUser,
  type AuthStatus, type AuthUser,
} from '../api/auth';

const user = ref<AuthUser | null>(null);
const status = ref<AuthStatus | null>(null);
const checking = ref(true);

async function refreshStatus(): Promise<void> {
  status.value = await getAuthStatus();
}

async function restore(): Promise<void> {
  checking.value = true;
  try {
    user.value = await getCurrentUser();
    if (!user.value) await refreshStatus();
  } finally {
    checking.value = false;
  }
}

async function login(username: string, password: string): Promise<void> {
  user.value = await loginUser(username, password);
}

async function register(input: { username: string; password: string; setupToken?: string }): Promise<void> {
  user.value = await registerUser(input);
  status.value = { setupRequired: false, registrationEnabled: status.value?.registrationEnabled ?? false };
}

async function logout(): Promise<void> {
  await logoutUser().catch(() => undefined);
  user.value = null;
  await refreshStatus();
}

function expire(): void {
  user.value = null;
  void refreshStatus();
}

export function useAuthSession() {
  return {
    user: readonly(user),
    status: readonly(status),
    checking: readonly(checking),
    restore,
    login,
    register,
    logout,
    expire,
  };
}
