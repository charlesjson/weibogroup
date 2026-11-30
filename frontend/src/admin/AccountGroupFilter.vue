<script setup lang="ts">
import { computed, inject, ref, watch, type Ref } from 'vue';
import { groupDirectoryKey } from '../composables/group-directory';
import { localizedError } from '../utils/api';
import { useI18n, type Composer } from 'vue-i18n';
import type { Account, Group } from '../types';

type OptionLabel = 'allAccounts' | 'selectAccount';
type GroupOptionLabel = 'allGroups' | 'selectGroup';
type AccountFieldLabel = 'accountSection' | 'account';
type GroupFieldLabel = 'groupSection' | 'group';

const props = withDefaults(
  defineProps<{
    accounts: Account[];
    groupsByAccount: Map<string, Group[]>;
    accountId: string;
    groupId: string;
    accountOptionLabel?: OptionLabel;
    groupOptionLabel?: GroupOptionLabel;
    accountFieldLabel?: AccountFieldLabel;
    groupFieldLabel?: GroupFieldLabel;
    accountRequired?: boolean;
    groupRequired?: boolean;
    fieldClass?: string;
    labelClass?: string;
    controlClass?: string;
  }>(),
  {
    accountOptionLabel: 'allAccounts',
    groupOptionLabel: 'allGroups',
    accountFieldLabel: 'accountSection',
    groupFieldLabel: 'groupSection',
    accountRequired: false,
    groupRequired: false,
    fieldClass: 'admin-field',
    labelClass: 'admin-field-label',
    controlClass: 'admin-control',
  },
);

const emit = defineEmits<{
  'update:accountId': [value: string];
  'update:groupId': [value: string];
}>();

const { t }: Composer<{}, {}, {}, string, never, string> = useI18n({ useScope: 'global' });

const directory: { groups: Ref<Map<string, Group[]>>; ensure(accountId: string): Promise<void> } | undefined =
  inject(groupDirectoryKey, undefined);
const groupError = ref<string>('');
watch(
  () => props.accountId,
  async (id) => {
    groupError.value = '';
    if (!id || !directory) return;
    try {
      await directory.ensure(id);
    } catch (error: unknown) {
      if (props.accountId === id) groupError.value = localizedError(error);
    }
  },
  { immediate: true },
);

const groups = computed<Group[]>(() =>
  props.accountId ? (props.groupsByAccount.get(props.accountId) ?? []) : [],
);

function selectAccount(accountId: string): void {
  emit('update:accountId', accountId);
  emit('update:groupId', '');
}

function selectGroup(groupId: string): void {
  emit('update:groupId', groupId);
}

function onAccountChange(event: Event): void {
  const target: EventTarget | null = event.currentTarget;
  if (target instanceof HTMLSelectElement) selectAccount(target.value);
}

function onGroupChange(event: Event): void {
  const target: EventTarget | null = event.currentTarget;
  if (target instanceof HTMLSelectElement) selectGroup(target.value);
}
</script>

<template>
  <div class="account-group-filter">
    <span v-if="groupError" role="alert">{{ groupError }}</span>
    <label :class="fieldClass">
      <span :class="labelClass">{{ t(`admin.ui.${accountFieldLabel}`) }}</span>
      <select :value="accountId" :class="controlClass" :required="accountRequired" @change="onAccountChange">
        <option value="" :disabled="accountRequired">{{ t(`admin.ui.${accountOptionLabel}`) }}</option>
        <option v-for="account in accounts" :key="account.accountId" :value="account.accountId">
          {{ account.screenName ?? account.label ?? account.accountId }}
        </option>
      </select>
    </label>

    <label :class="fieldClass">
      <span :class="labelClass">{{ t(`admin.ui.${groupFieldLabel}`) }}</span>
      <select
        :value="groupId"
        :class="controlClass"
        :disabled="!accountId"
        :required="groupRequired"
        @change="onGroupChange"
      >
        <option value="" :disabled="groupRequired">{{ t(`admin.ui.${groupOptionLabel}`) }}</option>
        <option v-for="group in groups" :key="group.groupId" :value="group.groupId">
          {{ group.name }}
        </option>
      </select>
    </label>
  </div>
</template>

<style scoped>
.account-group-filter {
  display: contents;
}
</style>
