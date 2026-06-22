<script setup lang="ts">
import { ref } from 'vue';

const emit = defineEmits<{
  (e: 'submit', payload: { accountId: string; profileDir: string; label: string }): void;
}>();

const accountId = ref('');
const profileDir = ref('');
const label = ref('');
const error = ref('');

function onSubmit(): void {
  error.value = '';
  if (!accountId.value.trim()) { error.value = '请输入账号 ID'; return; }
  if (!profileDir.value.trim()) { error.value = '请输入 Profile 目录'; return; }
  emit('submit', { accountId: accountId.value.trim(), profileDir: profileDir.value.trim(), label: label.value.trim() });
  accountId.value = '';
  profileDir.value = '';
  label.value = '';
}
</script>

<template>
  <form class="account-form" @submit.prevent="onSubmit">
    <label class="field">
      <span class="field-label">账号 ID</span>
      <input v-model="accountId" name="accountId" placeholder="账号 ID（UID）" required />
    </label>
    <label class="field">
      <span class="field-label">Profile 目录</span>
      <input v-model="profileDir" name="profileDir" placeholder="Profile 目录" required />
    </label>
    <label class="field">
      <span class="field-label">备注</span>
      <input v-model="label" name="label" placeholder="备注（可选）" />
    </label>
    <span v-if="error" class="form-error">{{ error }}</span>
    <button type="submit">添加账号</button>
  </form>
</template>

<style scoped>
.account-form {
  display: grid;
  grid-template-columns: 1fr;
  gap: 10px;
}

.field {
  display: grid;
  gap: 6px;
}

.field-label {
  font-size: 12px;
  color: var(--color-muted);
  font-weight: 700;
  letter-spacing: 0.04em;
}

input {
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  background: var(--color-panel);
  color: var(--color-ink);
  padding: 7px 10px;
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px rgb(15 107 92 / 10%);
}

button {
  border: none;
  border-radius: 7px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  padding: 10px 14px;
  font-weight: 600;
  font-size: 13px;
  transition: background 140ms ease;
  white-space: nowrap;
}

button:hover { background: var(--color-accent-h); }

.form-error {
  color: var(--color-danger);
  font-size: 12px;
}
</style>
