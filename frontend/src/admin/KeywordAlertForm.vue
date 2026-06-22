<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { fetchJson } from '../utils/api';

interface KeywordAlert {
  id: number;
  keyword: string;
  enabled: number;
  createdAt: number;
  updatedAt: number;
  hitCount: number;
  lastHitAt: number | null;
}

const keywords = ref<KeywordAlert[]>([]);
const newKeyword = ref('');
const errorMsg = ref('');
const loading = ref(false);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await fetchJson<{ keywords: KeywordAlert[] }>('/api/admin/keyword-alerts');
    keywords.value = data.keywords ?? [];
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

async function add(): Promise<void> {
  const kw = newKeyword.value.trim();
  if (!kw) return;
  if (kw.length > 100) { errorMsg.value = '关键词不能超过 100 个字符'; return; }
  errorMsg.value = '';
  try {
    await fetchJson('/api/admin/keyword-alerts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keyword: kw }),
    });
    newKeyword.value = '';
    await load();
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  }
}

async function remove(id: number): Promise<void> {
  errorMsg.value = '';
  try {
    await fetchJson(`/api/admin/keyword-alerts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await load();
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  }
}

async function toggle(item: KeywordAlert): Promise<void> {
  errorMsg.value = '';
  try {
    await fetchJson(`/api/admin/keyword-alerts/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: !Number(item.enabled) }),
    });
    await load();
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  }
}

function formatTime(epoch: number): string {
  const d = new Date(epoch * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

onMounted(load);
</script>

<template>
  <div class="kw-alert-view">
    <div class="kw-alert-intro">
      这里管理全局关键词，并统计每个关键词累计触发了多少次。哪些 Bot 会命中这些关键词、以及推送到哪个频道或群组，在「Telegram 配置」里设置。
    </div>

    <form class="kw-form" @submit.prevent="add">
      <input
        v-model="newKeyword"
        type="text"
        placeholder="输入关键词…"
        class="kw-input"
      />
      <button type="submit" class="kw-btn">添加关键词</button>
    </form>

    <div v-if="errorMsg" class="kw-error">{{ errorMsg }}</div>

    <div v-if="loading" class="kw-empty">加载中…</div>
    <div v-else-if="!keywords.length" class="kw-empty">还没有配置关键词</div>
    <div v-else class="kw-list">
      <div v-for="item in keywords" :key="item.id" class="kw-row" :class="{ disabled: !Number(item.enabled) }">
        <div class="kw-main">
          <span class="kw-text">{{ item.keyword }}</span>
          <div class="kw-meta">
            <span class="kw-stat">触发 {{ item.hitCount ?? 0 }} 次</span>
            <span class="kw-time">创建 {{ formatTime(item.createdAt) }}</span>
            <span v-if="item.lastHitAt" class="kw-time">最近触发 {{ formatTime(item.lastHitAt) }}</span>
            <span v-else class="kw-time">最近触发 暂无</span>
          </div>
        </div>
        <button
          class="kw-action"
          :class="Number(item.enabled) ? 'kw-pause' : 'kw-resume'"
          @click="toggle(item)"
        >{{ Number(item.enabled) ? '暂停' : '启用' }}</button>
        <button class="kw-action kw-del" @click="remove(item.id)">删除</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.kw-alert-view { display: grid; gap: 14px; }

.kw-alert-intro {
  font-size: 13px;
  color: var(--color-muted);
  line-height: 1.6;
}

.kw-alert-intro code {
  background: var(--color-wash);
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 12px;
}

.kw-form { display: flex; gap: 8px; }

.kw-input {
  flex: 1;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 7px 12px;
  font-size: 13px;
  background: var(--color-panel);
  color: var(--color-ink);
  outline: none;
}

.kw-input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px rgb(15 107 92 / 10%);
}

.kw-btn {
  border: none;
  border-radius: 7px;
  background: var(--color-accent);
  color: var(--color-accent-ink);
  padding: 7px 16px;
  font-weight: 600;
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 140ms ease;
}

.kw-btn:hover { background: var(--color-accent-h); }

.kw-error {
  color: var(--color-danger);
  font-size: 12px;
}

.kw-empty {
  text-align: center;
  color: var(--color-muted);
  font-size: 13px;
  padding: 24px 0;
}

.kw-list { display: grid; gap: 6px; }

.kw-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border: 1px solid var(--color-line);
  border-radius: 8px;
  background: var(--color-panel);
  transition: opacity 140ms;
}

.kw-row.disabled { opacity: 0.5; }

.kw-main {
  flex: 1;
  display: grid;
  gap: 4px;
}

.kw-text {
  font-weight: 600;
  font-size: 14px;
}

.kw-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
}

.kw-stat {
  font-size: 12px;
  color: var(--color-accent);
  font-weight: 600;
}

.kw-time {
  font-size: 12px;
  color: var(--color-muted);
  white-space: nowrap;
}

.kw-action {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  padding: 4px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms;
  white-space: nowrap;
}

.kw-pause { background: var(--color-panel); color: var(--color-muted); }
.kw-pause:hover { background: var(--color-wash); }

.kw-resume { background: var(--color-accent-soft); color: var(--color-accent); border-color: var(--color-accent); }

.kw-del { background: var(--color-panel); color: var(--color-danger); border-color: var(--color-danger); }
.kw-del:hover { background: color-mix(in srgb, var(--color-danger) 12%, var(--color-panel)); }

@media (max-width: 720px) {
  .kw-row {
    align-items: flex-start;
    flex-wrap: wrap;
  }
}
</style>
