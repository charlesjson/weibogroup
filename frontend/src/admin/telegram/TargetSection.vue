<script setup lang="ts">
import AdminIcon from '../AdminIcon.vue';
import type { TargetRow } from './model';

defineProps<{
  targets: TargetRow[];
  heading: string;
  busy: boolean;
  chatTypeLabel: (value: string) => string;
}>();
const emit = defineEmits<{
  create: [];
  toggle: [target: TargetRow];
  delete: [target: TargetRow];
}>();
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
        class="allow-chip entity-list-row"
        :class="{ 'is-off': !target.enabled }"
      >
        <div class="entity-avatar small" aria-hidden="true">
          <AdminIcon :name="target.chatType === 'channel' ? 'notify' : 'people'" />
        </div>
        <div class="entity-identity">
          <h3>{{ target.displayName || target.username || target.chatId }}</h3>
          <p>
            <span class="mono-value">{{ target.chatId }}</span
            ><span v-if="target.username">
              · {{ target.username.startsWith('@') ? target.username : '@' + target.username }}</span
            >
          </p>
        </div>
        <div class="entity-row-meta">
          <span>{{ chatTypeLabel(target.chatType) }}</span>
          <span class="state-pill" :class="target.enabled ? 'on' : 'off'"
            ><i></i
            >{{
              target.enabled
                ? $t('admin.ui.telegram.phase1.enabled')
                : $t('admin.ui.telegram.phase1.disabled')
            }}</span
          >
        </div>
        <div class="entity-row-actions">
          <button class="entity-action" @click="emit('toggle', target)">
            {{
              target.enabled ? $t('admin.ui.telegram.phase1.disable') : $t('admin.ui.telegram.phase1.enable')
            }}
          </button>
          <button class="entity-action danger" @click="emit('delete', target)">
            {{ $t('admin.ui.telegram.phase1.delete') }}
          </button>
        </div>
      </article>
    </div>
  </div>
</template>
