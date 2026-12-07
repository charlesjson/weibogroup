<script setup lang="ts">
import { ref } from 'vue';
import AdminIcon from '../AdminIcon.vue';
import type { TargetRow } from './model';
import { useNotifyCopy } from './labels';

export interface TargetTestNotice {
  message: string;
  tone: 'pending' | 'ok' | 'error';
}

defineProps<{
  targets: TargetRow[];
  heading: string;
  busy: boolean;
  chatTypeLabel: (value: string) => string;
  testState: Record<number, TargetTestNotice>;
}>();

const emit = defineEmits<{
  create: [];
  toggle: [target: TargetRow];
  delete: [target: TargetRow];
  test: [target: TargetRow];
  rename: [target: TargetRow, displayName: string];
}>();

const { copy } = useNotifyCopy();

const editingTargetId = ref<number | null>(null);
const editingDisplayName = ref<string>('');

function startRename(target: TargetRow): void {
  editingTargetId.value = target.id;
  editingDisplayName.value = target.displayName || '';
}

function cancelRename(): void {
  editingTargetId.value = null;
  editingDisplayName.value = '';
}

function commitRename(target: TargetRow): void {
  const next = editingDisplayName.value.trim();
  editingTargetId.value = null;
  emit('rename', target, next);
}
</script>

<template>
  <div class="entity-section">
    <header class="entity-section-head">
      <div class="entity-section-copy">
        <span class="entity-kicker">{{ heading }}</span>
        <h2>{{ $t('admin.ui.telegram.phase1.targets') }}</h2>
        <p>{{ $t('admin.ui.telegram.phase1.targetsDescription') }}</p>
      </div>
      <div class="entity-section-actions">
        <span class="entity-count">{{
          $t('admin.ui.telegram.phase1.itemsCount', { count: targets.length })
        }}</span>
        <button class="tg-btn" :disabled="busy" @click="emit('create')">
          {{ $t('admin.ui.telegram.phase1.addTargetTitle') }}
        </button>
      </div>
    </header>

    <div v-if="!targets.length" class="empty">{{ $t('admin.ui.telegram.phase1.noTargets') }}</div>
    <div v-else class="entity-list">
      <article
        v-for="target in targets"
        :key="target.id"
        class="allow-chip entity-list-row target-list-row"
        :class="{ 'is-off': !target.enabled }"
      >
        <div class="entity-avatar small" aria-hidden="true">
          <AdminIcon :name="target.chatType === 'channel' ? 'notify' : 'people'" />
        </div>
        <div class="entity-identity">
          <form
            v-if="editingTargetId === target.id"
            class="inline-rename-form"
            @submit.prevent="commitRename(target)"
          >
            <input
              v-model="editingDisplayName"
              class="tg-input compact-input"
              autocomplete="off"
              :placeholder="copy('targetDisplayNamePlaceholder')"
            />
            <button type="submit" class="entity-action" :disabled="busy">{{ copy('save') }}</button>
            <button type="button" class="entity-action" @click="cancelRename">{{ copy('cancel') }}</button>
          </form>
          <h3 v-else>{{ target.displayName || target.username || target.chatId }}</h3>
          <p>
            <span class="mono-value">{{ target.chatId }}</span>
            <span v-if="target.username">
              · {{ target.username.startsWith('@') ? target.username : '@' + target.username }}
            </span>
          </p>
          <div
            v-if="testState[target.id]"
            class="entity-notice target-test-notice"
            :class="testState[target.id].tone"
            role="status"
            aria-live="polite"
          >
            <i></i>{{ testState[target.id].message }}
          </div>
        </div>
        <div class="entity-row-meta">
          <span>{{ chatTypeLabel(target.chatType) }}</span>
          <span class="state-pill" :class="target.enabled ? 'on' : 'off'">
            <i></i
            >{{
              target.enabled
                ? $t('admin.ui.telegram.phase1.enabled')
                : $t('admin.ui.telegram.phase1.disabled')
            }}
          </span>
        </div>
        <div class="entity-row-actions">
          <button
            class="entity-action"
            :disabled="busy || testState[target.id]?.tone === 'pending'"
            @click="emit('test', target)"
          >
            {{
              testState[target.id]?.tone === 'pending' ? copy('targetTesting') : copy('targetTestPush')
            }}
          </button>
          <button
            v-if="editingTargetId !== target.id"
            class="entity-action"
            :disabled="busy"
            @click="startRename(target)"
          >
            {{ copy('targetRename') }}
          </button>
          <button class="entity-action" :disabled="busy" @click="emit('toggle', target)">
            {{
              target.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable')
            }}
          </button>
          <button class="entity-action danger" :disabled="busy" @click="emit('delete', target)">
            {{ $t('admin.ui.telegram.phase1.delete') }}
          </button>
        </div>
      </article>
    </div>
  </div>
</template>
