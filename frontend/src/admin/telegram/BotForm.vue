<script setup lang="ts">
import { ref, watch } from 'vue';
import { createBot, updateBot, type BotPayload } from '../../api/telegram';
import type { BotEntry } from './model';

const props = defineProps<{
  /** Bot being edited, or null when creating a new one. */
  bot: BotEntry | null;
}>();

const emit = defineEmits<{
  saved: [];
  cancel: [];
  feedback: [message: string];
}>();

interface BotFormState {
  label: string; botToken: string; chatId: string;
  proxyType: string; proxyHost: string; proxyPort: string;
  proxyUsername: string; proxyPassword: string; enabled: boolean;
}

function formFromBot(bot: BotEntry | null): BotFormState {
  if (!bot) {
    return {
      label: '', botToken: '', chatId: '',
      proxyType: '', proxyHost: '', proxyPort: '', proxyUsername: '', proxyPassword: '', enabled: true,
    };
  }
  return {
    label: bot.label,
    botToken: '', // masked from the API; leave blank to keep the stored token
    chatId: bot.chatId ?? '',
    proxyType: bot.proxyType ?? '',
    proxyHost: bot.proxyHost ?? '',
    proxyPort: bot.proxyPort ? String(bot.proxyPort) : '',
    proxyUsername: bot.proxyUsername ?? '',
    proxyPassword: '', // never returned; leave blank to keep the stored password
    enabled: bot.enabled === 1,
  };
}

const form = ref<BotFormState>(formFromBot(props.bot));
const saving = ref(false);

watch(() => props.bot, (bot) => { form.value = formFromBot(bot); });

async function save(): Promise<void> {
  const f = form.value;
  if (!f.label.trim()) { emit('feedback', '请输入 Bot 名称'); return; }
  if (!props.bot && !f.botToken.trim()) { emit('feedback', '请输入 Bot Token'); return; }
  saving.value = true;
  try {
    const payload: BotPayload = {
      label: f.label.trim(),
      chatId: f.chatId.trim(),
      proxyType: f.proxyType,
      proxyHost: f.proxyHost.trim(),
      proxyPort: f.proxyPort.trim(),
      proxyUsername: f.proxyUsername.trim(),
      proxyPassword: f.proxyPassword,
    };
    // Only send token/password when the operator actually typed one (keeps stored values otherwise).
    if (f.botToken.trim()) payload.botToken = f.botToken.trim();
    if (props.bot) {
      payload.enabled = f.enabled;
      await updateBot(props.bot.id, payload);
    } else {
      payload.botToken = f.botToken.trim();
      await createBot(payload);
    }
    emit('feedback', 'Bot 已保存');
    emit('saved');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : '保存 Bot 失败');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <section class="panel bot-editor">
    <div class="panel-title">{{ bot ? '编辑 Bot' : '添加 Bot' }}</div>
    <div class="editor-grid">
      <label class="field-label" for="bot-label">名称</label>
      <div class="field-body">
        <input id="bot-label" v-model="form.label" class="tg-input wide" placeholder="给这个 Bot 起个名字" />
      </div>

      <label class="field-label" for="bot-token">Bot Token</label>
      <div class="field-body">
        <input id="bot-token" v-model="form.botToken" class="tg-input wide" autocomplete="off"
               :placeholder="bot ? '留空则不修改已保存的 Token' : '从 @BotFather 获取的 Token'" />
      </div>

      <label class="field-label" for="bot-chat">默认 Chat ID</label>
      <div class="field-body">
        <input id="bot-chat" v-model="form.chatId" class="tg-input wide" placeholder="可选，默认推送目标 chat id" />
      </div>

      <label class="field-label" for="bot-proxy-type">代理</label>
      <div class="field-body">
        <div class="row field-inline">
          <select id="bot-proxy-type" v-model="form.proxyType" class="tg-input">
            <option value="">不使用代理</option>
            <option value="http">HTTP</option>
            <option value="socks5">SOCKS5</option>
          </select>
          <label v-if="bot" class="checkbox"><input v-model="form.enabled" type="checkbox" /> 启用</label>
        </div>
        <div v-if="form.proxyType" class="row">
          <input v-model="form.proxyHost" class="tg-input" placeholder="代理主机" />
          <input v-model="form.proxyPort" class="tg-input" placeholder="端口" style="max-width:120px" />
        </div>
        <div v-if="form.proxyType" class="row">
          <input v-model="form.proxyUsername" class="tg-input" placeholder="用户名（可选）" autocomplete="off" />
          <input v-model="form.proxyPassword" type="password" class="tg-input"
                 :placeholder="bot ? '密码（留空不修改）' : '密码（可选）'" autocomplete="off" />
        </div>
      </div>
    </div>
    <div class="row actions">
      <button class="tg-btn" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存 Bot' }}</button>
      <button class="tg-btn ghost" @click="emit('cancel')">取消</button>
    </div>
  </section>
</template>
