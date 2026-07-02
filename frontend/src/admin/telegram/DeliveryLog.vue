<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { listDeliveryJobs } from '../../api/telegram';
import { formatTime, jobSummary, type JobEntry } from './model';

const emit = defineEmits<{
  feedback: [message: string];
}>();

const jobs = ref<JobEntry[]>([]);
const loading = ref(false);
const visible = ref(false);
const loaded = ref(false);
const { t } = useI18n({ useScope: 'global' });

async function load(force = false): Promise<void> {
  if (loading.value) return;
  if (loaded.value && !force) return;
  loading.value = true;
  try {
    jobs.value = await listDeliveryJobs(30);
    loaded.value = true;
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.deliveryLoadFailed'));
  } finally {
    loading.value = false;
  }
}

async function toggle(): Promise<void> {
  visible.value = !visible.value;
  if (visible.value) await load();
}
</script>

<template>
  <section class="panel delivery-panel">
    <div class="section-head">
      <div>
        <div class="panel-title">{{ $t('admin.ui.telegram.recentDeliveries') }}</div>
        <div class="muted">{{ $t('admin.ui.telegram.deliveryHelp') }}</div>
      </div>
      <div class="row actions">
        <button class="tg-btn ghost" :disabled="loading" @click="toggle">
          {{ visible ? $t('admin.ui.telegram.collapse') : $t('admin.ui.telegram.viewDeliveries') }}
        </button>
        <button v-if="visible" class="tg-btn ghost" :disabled="loading" @click="load(true)">
          {{ loading ? $t('admin.ui.telegram.refreshing') : $t('admin.ui.refresh') }}
        </button>
      </div>
    </div>

    <div v-if="visible" class="job-area">
      <div v-if="loading" class="muted">{{ $t('common.loading') }}</div>
      <div v-else-if="!jobs.length" class="muted">{{ $t('admin.ui.telegram.deliveryEmpty') }}</div>
      <div v-else class="job-list">
        <div v-for="job in jobs" :key="job.id" class="job-row">
          <div>
            <strong>#{{ job.id }}</strong>
            <span class="tag">{{ job.status }}</span>
            <span class="muted">{{ job.botLabel || `Bot ${job.botId}` }} · {{ job.routeLabel || $t('admin.ui.telegram.unnamedRoute') }} · {{ job.targetChat }}</span>
          </div>
          <div class="muted">{{ jobSummary(job) }}</div>
          <div class="muted">
            {{ $t('admin.ui.telegram.created', { time: formatTime(job.createdAt) }) }}
            <span v-if="job.sentAt"> · {{ $t('admin.ui.telegram.sent', { time: formatTime(job.sentAt) }) }}</span>
            <span v-if="job.attempts > 0">{{ $t('admin.ui.retryCount', { count: job.attempts }) }}</span>
            <span v-if="job.lastError"> · {{ $t('admin.ui.telegram.lastError', { error: job.lastError }) }}</span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
