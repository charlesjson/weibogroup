<script setup lang="ts">
import { ref } from 'vue';
import { listDeliveryJobs } from '../../api/telegram';
import { formatTime, jobSummary, type JobEntry } from './model';

const emit = defineEmits<{
  feedback: [message: string];
}>();

const jobs = ref<JobEntry[]>([]);
const loading = ref(false);
const visible = ref(false);
const loaded = ref(false);

async function load(force = false): Promise<void> {
  if (loading.value) return;
  if (loaded.value && !force) return;
  loading.value = true;
  try {
    jobs.value = await listDeliveryJobs(30);
    loaded.value = true;
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '加载最近投递结果失败');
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
        <div class="panel-title">最近投递结果</div>
        <div class="muted">默认折叠。需要时再展开查看最近 Telegram 投递状态。</div>
      </div>
      <div class="row actions">
        <button class="tg-btn ghost" :disabled="loading" @click="toggle">
          {{ visible ? '收起' : '查看最近投递结果' }}
        </button>
        <button v-if="visible" class="tg-btn ghost" :disabled="loading" @click="load(true)">
          {{ loading ? '刷新中…' : '刷新' }}
        </button>
      </div>
    </div>

    <div v-if="visible" class="job-area">
      <div v-if="loading" class="muted">加载中…</div>
      <div v-else-if="!jobs.length" class="muted">最近还没有 Telegram 投递记录。</div>
      <div v-else class="job-list">
        <div v-for="job in jobs" :key="job.id" class="job-row">
          <div>
            <strong>#{{ job.id }}</strong>
            <span class="tag">{{ job.status }}</span>
            <span class="muted">{{ job.botLabel || `Bot ${job.botId}` }} · {{ job.routeLabel || '未命名规则' }} · {{ job.targetChat }}</span>
          </div>
          <div class="muted">{{ jobSummary(job) }}</div>
          <div class="muted">
            创建 {{ formatTime(job.createdAt) }}
            <span v-if="job.sentAt"> · 发送 {{ formatTime(job.sentAt) }}</span>
            <span v-if="job.attempts > 0"> · 重试 {{ job.attempts }} 次</span>
            <span v-if="job.lastError"> · 错误：{{ job.lastError }}</span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
