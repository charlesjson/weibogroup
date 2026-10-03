import type { InjectionKey, Ref } from 'vue';
import type { Group } from '../types';

/** Scoped to one mounted admin app; never shared between authenticated users. */
export const groupDirectoryKey: InjectionKey<{
  groups: Ref<Map<string, Group[]>>;
  ensure(accountId: string): Promise<void>;
}> = Symbol('group-directory');
