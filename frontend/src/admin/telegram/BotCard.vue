<script setup lang="ts">
import { ref } from 'vue';
import type { Account } from '../../types';
import { deleteBot, deleteRoute, testBot, updateBot } from '../../api/telegram';
import { formatTime, summarize, summarizeConditions, type BotEntry, type RouteEntry } from './model';
import RouteForm from './RouteForm.vue';

const props = defineProps<{
  bot: BotEntry;
  routes: RouteEntry[];
  accounts: Account[];
}>();

const emit = defineEmits<{
  /** Bots/routes changed on the server — parent should reload. */
  changed: [];
  edit: [bot: BotEntry];
  feedback: [message: string];
}>();

const testing = ref(false);
const routeFormOpen = ref(false);
const routeEditing = ref<RouteEntry | null>(null);

function openCreateRoute(): void {
  routeEditing.value = null;
  routeFormOpen.value = true;
}

function openEditRoute(route: RouteEntry): void {
  routeEditing.value = route;
  routeFormOpen.value = true;
}

function closeRouteForm(): void {
  routeFormOpen.value = false;
  routeEditing.value = null;
}

function onRouteSaved(): void {
  closeRouteForm();
  emit('changed');
}

async function toggleEnabled(): Promise<void> {
  try {
    await updateBot(props.bot.id, { label: props.bot.label, enabled: props.bot.enabled !== 1 });
    emit('feedback', props.bot.enabled === 1 ? 'Bot 已停用' : 'Bot 已启用');
    emit('changed');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '切换 Bot 状态失败');
  }
}

async function runTest(): Promise<void> {
  testing.value = true;
  emit('feedback', '');
  try {
    const result = await testBot(props.bot.id);
    emit('feedback', result.ok
      ? `✅ Bot 可用：@${result.botUsername ?? ''}${result.botName ? `（${result.botName}）` : ''}`
      : `❌ 测试失败：${result.reason || result.error || '未知错误'}`);
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '测试 Bot 失败');
  } finally {
    testing.value = false;
  }
}

async function remove(): Promise<void> {
  if (!confirm(`确定删除 Bot「${props.bot.label}」？其推送规则和投递记录也会一并删除。`)) return;
  try {
    await deleteBot(props.bot.id);
    emit('feedback', 'Bot 已删除');
    emit('changed');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '删除 Bot 失败');
  }
}

async function saveAdminChatIds(): Promise<void> {
  try {
    await updateBot(props.bot.id, { label: props.bot.label, adminChatIds: props.bot.adminChatIds ?? '' });
    emit('feedback', '已保存命令白名单');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '保存白名单失败');
  }
}

async function removeRoute(routeId: number): Promise<void> {
  if (!confirm('确定删除这条推送规则？')) return;
  try {
    await deleteRoute(routeId);
    if (routeEditing.value?.id === routeId) closeRouteForm();
    emit('changed');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '删除规则失败');
  }
}
</script>

<template>
  <section class="panel bot-card">
    <div class="bot-header">
      <div>
        <div class="panel-title">
          {{ bot.label }}
          <span :class="['tag', bot.enabled ? 'tag-ok' : 'tag-off']">{{ bot.enabled ? '启用' : '停用' }}</span>
        </div>
        <div class="muted">{{ bot.botToken }}</div>
        <div class="muted">规则 {{ routes.length }} · 创建于 {{ formatTime(bot.createdAt) }}</div>
      </div>
      <div class="row actions">
        <button class="tg-btn ghost" :disabled="testing" @click="runTest">
          {{ testing ? '测试中…' : '测试' }}
        </button>
        <button class="tg-btn ghost" @click="toggleEnabled">{{ bot.enabled ? '停用' : '启用' }}</button>
        <button class="tg-btn ghost" @click="emit('edit', bot)">编辑</button>
        <button class="tg-btn danger" @click="remove">删除</button>
        <button class="tg-btn" @click="openCreateRoute">新增规则</button>
      </div>
    </div>

    <div class="admin-allowlist">
      <label :for="`admins-${bot.id}`" class="admin-allowlist-label">
        命令白名单 chat id
        <span class="muted">（可运行 /addkeyword、/mute 等；留空则仅 /status 可用）</span>
      </label>
      <div class="row">
        <input
          :id="`admins-${bot.id}`"
          v-model="bot.adminChatIds"
          class="tg-input wide"
          placeholder="chat id，逗号或空格分隔"
        />
        <button class="tg-btn ghost" @click="saveAdminChatIds">保存白名单</button>
      </div>
    </div>

    <div v-if="!routes.length" class="muted empty-inline">这个 Bot 还没有推送规则。</div>
    <div v-else class="route-list">
      <div v-for="route in routes" :key="route.id" class="route-card">
        <div class="route-top">
          <div>
            <strong>{{ route.label }}</strong>
            <span v-if="route.filterSenderUids || route.filterSenderNames" class="tag">指定人监控</span>
            <span v-if="route.enabled !== 1" class="tag tag-off">停用</span>
          </div>
          <div class="row actions">
            <button class="tg-btn ghost" @click="openEditRoute(route)">编辑规则</button>
            <button class="tg-btn danger" @click="removeRoute(route.id)">删除</button>
          </div>
        </div>
        <div class="route-meta">
          <span><strong>目标</strong>{{ summarize(route.targetChats, '未配置') }}</span>
          <span><strong>条件</strong>{{ summarizeConditions(route) }}</span>
          <span><strong>账号</strong>{{ summarize(route.filterAccounts, '全部账号') }}</span>
          <span><strong>群组</strong>{{ summarize(route.filterGroups, '全部群组') }}</span>
        </div>
      </div>
    </div>

    <RouteForm
      v-if="routeFormOpen"
      :bot-id="bot.id"
      :route="routeEditing"
      :accounts="accounts"
      @saved="onRouteSaved"
      @cancel="closeRouteForm"
      @feedback="emit('feedback', $event)"
    />
  </section>
</template>
