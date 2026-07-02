<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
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

interface KeywordHit {
  accountId: string;
  groupId: string;
  messageId: string;
  messageTime: number | null;
  senderName: string | null;
  content: string | null;
}

const keywords = ref<KeywordAlert[]>([]);
const newKeyword = ref('');
const errorMsg = ref('');
const loading = ref(false);
const { t } = useI18n({ useScope: 'global' });

const expandedId = ref<number | null>(null);
const hitsByKeyword = ref<Map<number, KeywordHit[]>>(new Map());
const hitsLoading = ref(false);
const hitsError = ref('');

/* Monitoring view: recently-firing keywords float to the top; paused ones sink. */
const sortedKeywords = computed(() =>
  [...keywords.value].sort((a, b) =>
    (Number(b.enabled) - Number(a.enabled))
    || ((b.lastHitAt ?? 0) - (a.lastHitAt ?? 0))
    || (b.createdAt - a.createdAt)),
);

const totalHits = computed(() => keywords.value.reduce((sum, k) => sum + (k.hitCount ?? 0), 0));
const enabledCount = computed(() => keywords.value.filter((k) => Number(k.enabled)).length);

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
  if (kw.length > 100) { errorMsg.value = t('admin.ui.keywordTooLong'); return; }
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
    if (expandedId.value === id) expandedId.value = null;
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

async function toggleHits(item: KeywordAlert): Promise<void> {
  if (expandedId.value === item.id) {
    expandedId.value = null;
    return;
  }
  expandedId.value = item.id;
  hitsError.value = '';
  if (hitsByKeyword.value.has(item.id)) return;
  hitsLoading.value = true;
  try {
    const data = await fetchJson<{ hits: KeywordHit[] }>(`/api/admin/keyword-alerts/${encodeURIComponent(item.id)}/hits?limit=10`);
    hitsByKeyword.value.set(item.id, data.hits ?? []);
    hitsByKeyword.value = new Map(hitsByKeyword.value);
  } catch (err) {
    hitsError.value = err instanceof Error ? err.message : String(err);
  } finally {
    hitsLoading.value = false;
  }
}

function messageUrl(hit: KeywordHit): string {
  const params = new URLSearchParams({ accountId: hit.accountId, groupId: hit.groupId, messageId: hit.messageId });
  return `/?${params}`;
}

function snippet(content: string | null): string {
  const text = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return t('admin.ui.noTextContent');
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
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
    <div class="kw-head">
      <div class="kw-alert-intro">
        {{ $t('admin.ui.alertIntro') }}
      </div>
      <div v-if="keywords.length" class="kw-summary">
        <span>{{ $t('admin.ui.enabledSummary', { enabled: enabledCount, total: keywords.length }) }}</span>
        <b class="kw-summary-hits">{{ $t('admin.ui.totalHits', { count: totalHits.toLocaleString() }) }}</b>
      </div>
    </div>

    <form class="kw-form" @submit.prevent="add">
      <input
        v-model="newKeyword"
        type="text"
        :placeholder="$t('admin.ui.keywordPlaceholder')"
        class="kw-input"
      />
      <button type="submit" class="kw-btn">{{ $t('admin.ui.addKeyword') }}</button>
    </form>

    <div v-if="errorMsg" class="kw-error">{{ errorMsg }}</div>

    <div v-if="loading" class="kw-empty">{{ $t('common.loading') }}</div>
    <div v-else-if="!keywords.length" class="kw-empty">{{ $t('admin.ui.noKeywords') }}</div>
    <div v-else class="kw-list">
      <div
        v-for="item in sortedKeywords"
        :key="item.id"
        class="kw-row"
        :class="{ disabled: !Number(item.enabled), expanded: expandedId === item.id }"
      >
        <div class="kw-line">
          <div class="kw-main">
            <div class="kw-title-line">
              <span class="kw-text">{{ item.keyword }}</span>
              <b class="kw-hits" :class="{ zero: !item.hitCount }" :title="$t('admin.ui.hitCount', { count: item.hitCount ?? 0 })">
                {{ item.hitCount ?? 0 }}
              </b>
              <span v-if="!Number(item.enabled)" class="kw-tag-off">{{ $t('admin.ui.pausedTag') }}</span>
            </div>
            <div class="kw-meta">
              <span v-if="item.lastHitAt" class="kw-time">{{ $t('admin.ui.lastHitAt', { time: formatTime(item.lastHitAt) }) }}</span>
              <span v-else class="kw-time">{{ $t('admin.ui.neverHit') }}</span>
              <span class="kw-time dim">{{ $t('admin.ui.createdAt', { time: formatTime(item.createdAt) }) }}</span>
            </div>
          </div>
          <button
            v-if="item.hitCount"
            class="kw-action kw-expand"
            @click="toggleHits(item)"
          >{{ expandedId === item.id ? $t('admin.ui.collapseHits') : $t('admin.ui.recentHits') }}</button>
          <button
            class="kw-action"
            :class="Number(item.enabled) ? 'kw-pause' : 'kw-resume'"
            @click="toggle(item)"
          >{{ Number(item.enabled) ? $t('admin.ui.pause') : $t('admin.ui.enable') }}</button>
          <button class="kw-action kw-del" @click="remove(item.id)">{{ $t('admin.ui.delete') }}</button>
        </div>

        <div v-if="expandedId === item.id" class="kw-hits-panel">
          <div v-if="hitsLoading" class="kw-hits-note">{{ $t('common.loading') }}</div>
          <div v-else-if="hitsError" class="kw-hits-note error">{{ hitsError }}</div>
          <div v-else-if="!(hitsByKeyword.get(item.id)?.length)" class="kw-hits-note">{{ $t('admin.ui.noHits') }}</div>
          <a
            v-for="hit in hitsByKeyword.get(item.id) ?? []"
            :key="`${hit.groupId}-${hit.messageId}`"
            class="kw-hit"
            :href="messageUrl(hit)"
            target="_blank"
            rel="noreferrer noopener"
            :title="$t('admin.ui.openInViewer')"
          >
            <time>{{ hit.messageTime ? formatTime(hit.messageTime) : '—' }}</time>
            <strong>{{ hit.senderName || $t('common.unknownSender') }}</strong>
            <p>{{ snippet(hit.content) }}</p>
          </a>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.kw-alert-view { display: grid; gap: 14px; }

.kw-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 20px;
}

.kw-alert-intro {
  font-size: 13px;
  color: var(--color-muted);
  line-height: 1.6;
}

.kw-summary {
  display: flex;
  gap: 14px;
  flex-shrink: 0;
  color: var(--color-muted);
  font-size: 12px;
  white-space: nowrap;
}

.kw-summary b {
  font-weight: 600;
  color: var(--color-ink);
}

.kw-summary .kw-summary-hits { color: var(--color-accent); }

.kw-form { display: flex; gap: 8px; }

.kw-input {
  flex: 1;
  border: 1px solid var(--color-line);
  border-radius: 7px;
  padding: 7px 12px;
  font-size: 13px;
  background: var(--color-surface);
  color: var(--color-ink);
  outline: none;
}

.kw-input:focus {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 12%, transparent);
}

.kw-btn {
  border: none;
  border-radius: 7px;
  background: var(--color-ink);
  color: var(--color-panel);
  padding: 7px 16px;
  font-weight: 500;
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
  transition: opacity 140ms ease;
}

.kw-btn:hover { opacity: 0.85; }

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

/* Hairline-separated monitoring rows — the hit count carries the signal. */
.kw-list {
  display: grid;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  overflow: hidden;
}

.kw-row { transition: opacity 140ms; }

.kw-row + .kw-row { border-top: 1px solid color-mix(in srgb, var(--color-line) 70%, transparent); }

.kw-row.disabled .kw-main { opacity: 0.5; }

.kw-row.expanded { background: var(--color-wash); }

.kw-line {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 16px;
}

.kw-main {
  flex: 1;
  display: grid;
  gap: 3px;
  min-width: 0;
}

.kw-title-line {
  display: flex;
  align-items: baseline;
  gap: 10px;
}

.kw-text {
  font-weight: 600;
  font-size: 14px;
}

.kw-hits {
  font-family: var(--font-family-mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--color-accent);
}

.kw-hits.zero { color: var(--color-muted); font-weight: 500; }

.kw-tag-off {
  font-size: 11px;
  color: var(--color-muted);
  border: 1px solid var(--color-line);
  border-radius: 999px;
  padding: 0 8px;
}

.kw-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
}

.kw-time {
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  color: var(--color-muted);
  white-space: nowrap;
}

.kw-time.dim { opacity: 0.7; }

.kw-action {
  border: 1px solid var(--color-line);
  border-radius: 6px;
  padding: 4px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms;
  white-space: nowrap;
  background: var(--color-surface);
}

.kw-expand { color: var(--color-ink); }
.kw-expand:hover { background: var(--color-wash); }

.kw-pause { color: var(--color-muted); }
.kw-pause:hover { background: var(--color-wash); }

.kw-resume { background: var(--color-ok-soft); color: var(--color-ok); border-color: transparent; }

.kw-del { color: var(--color-danger); border-color: color-mix(in srgb, var(--color-danger) 45%, transparent); }
.kw-del:hover { background: color-mix(in srgb, var(--color-danger) 10%, var(--color-surface)); }

/* Recent-hits drawer: each row deep-links to the message in the viewer. */
.kw-hits-panel {
  display: grid;
  border-top: 1px solid color-mix(in srgb, var(--color-line) 70%, transparent);
  padding: 4px 0;
}

.kw-hits-note {
  padding: 10px 16px;
  font-size: 12px;
  color: var(--color-muted);
}

.kw-hits-note.error { color: var(--color-danger); }

.kw-hit {
  display: grid;
  grid-template-columns: 110px 140px minmax(0, 1fr);
  align-items: baseline;
  gap: 12px;
  padding: 7px 16px;
  text-decoration: none;
  color: inherit;
}

.kw-hit:hover { background: color-mix(in srgb, var(--color-ink) 5%, transparent); }

.kw-hit time {
  font-family: var(--font-family-mono);
  font-size: 10.5px;
  color: var(--color-muted);
}

.kw-hit strong {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kw-hit p {
  margin: 0;
  font-size: 12.5px;
  color: var(--color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 720px) {
  .kw-head { flex-direction: column; gap: 8px; }
  .kw-line {
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .kw-hit { grid-template-columns: 1fr; gap: 2px; }
}
</style>
