<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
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
  label: string; botToken: string; chatId: string; apiRoot: string; defaultTarget: string; remarks: string;
  proxyType: string; proxyHost: string; proxyPort: string;
  proxyUsername: string; proxyPassword: string; enabled: boolean;
}

function formFromBot(bot: BotEntry | null): BotFormState {
  if (!bot) {
    return {
      label: '', botToken: '', chatId: '', apiRoot: '', defaultTarget: '', remarks: '',
      proxyType: '', proxyHost: '', proxyPort: '', proxyUsername: '', proxyPassword: '', enabled: true,
    };
  }
  return {
    label: bot.label,
    botToken: '', // masked from the API; leave blank to keep the stored token
    chatId: bot.chatId ?? '',
    apiRoot: bot.apiRoot ?? '',
    defaultTarget: bot.defaultTarget ?? '',
    remarks: bot.remarks ?? '',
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
const { t } = useI18n({ useScope: 'global' });

watch(() => props.bot, (bot) => { form.value = formFromBot(bot); });

async function save(): Promise<void> {
  const f = form.value;
  if (!f.label.trim()) { emit('feedback', t('admin.ui.telegram.botNameRequired')); return; }
  if (!props.bot && !f.botToken.trim()) { emit('feedback', t('admin.ui.telegram.botTokenRequired')); return; }
  saving.value = true;
  try {
    const payload: BotPayload = {
      label: f.label.trim(),
      chatId: f.chatId.trim(),
      apiRoot: f.apiRoot.trim(),
      defaultTarget: f.defaultTarget.trim(),
      remarks: f.remarks.trim(),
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
    emit('feedback', t('admin.ui.telegram.botSaved'));
    emit('saved');
  } catch (error) {
    emit('feedback', error instanceof Error ? error.message : t('admin.ui.telegram.saveBotFailed'));
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <section class="panel bot-editor">
    <div class="panel-title">{{ bot ? $t('admin.ui.telegram.editBotTitle') : $t('admin.ui.telegram.addBotTitle') }}</div>
    <div class="editor-grid">
      <label class="field-label" for="bot-label">{{ $t('admin.ui.telegram.name') }}</label>
      <div class="field-body">
        <input id="bot-label" v-model="form.label" class="tg-input wide" :placeholder="$t('admin.ui.telegram.namePlaceholder')" />
      </div>

      <label class="field-label" for="bot-token">Bot Token</label>
      <div class="field-body">
        <input id="bot-token" v-model="form.botToken" class="tg-input wide" autocomplete="off"
               :placeholder="bot ? $t('admin.ui.telegram.tokenUnchanged') : $t('admin.ui.telegram.tokenFromBotFather')" />
      </div>

      <label class="field-label" for="bot-chat">{{ $t('admin.ui.telegram.defaultChatId') }}</label>
      <div class="field-body">
        <input id="bot-chat" v-model="form.chatId" class="tg-input wide" :placeholder="$t('admin.ui.telegram.defaultChatPlaceholder')" />
      </div>

      <label class="field-label" for="bot-api-root">{{ $t('admin.ui.telegram.apiRoot') }}</label>
      <div class="field-body">
        <input id="bot-api-root" v-model="form.apiRoot" class="tg-input wide" :placeholder="$t('admin.ui.telegram.apiRootPlaceholder')" />
      </div>

      <label class="field-label" for="bot-default-target">{{ $t('admin.ui.telegram.defaultTarget') }}</label>
      <div class="field-body">
        <input id="bot-default-target" v-model="form.defaultTarget" class="tg-input wide" :placeholder="$t('admin.ui.telegram.defaultTargetPlaceholder')" />
      </div>

      <label class="field-label" for="bot-remarks">{{ $t('admin.ui.telegram.remarks') }}</label>
      <div class="field-body">
        <textarea id="bot-remarks" v-model="form.remarks" class="tg-input wide" rows="2" :placeholder="$t('admin.ui.telegram.remarksPlaceholder')"></textarea>
      </div>

      <label class="field-label" for="bot-proxy-type">{{ $t('admin.ui.telegram.proxy') }}</label>
      <div class="field-body">
        <div class="row field-inline">
          <select id="bot-proxy-type" v-model="form.proxyType" class="tg-input">
            <option value="">{{ $t('admin.ui.telegram.noProxy') }}</option>
            <option value="http">HTTP</option>
            <option value="socks5">SOCKS5</option>
          </select>
          <label v-if="bot" class="checkbox"><input v-model="form.enabled" type="checkbox" /> {{ $t('admin.ui.telegram.enabled') }}</label>
        </div>
        <div v-if="form.proxyType" class="row">
          <input v-model="form.proxyHost" class="tg-input" :placeholder="$t('admin.ui.telegram.host')" />
          <input v-model="form.proxyPort" class="tg-input" :placeholder="$t('admin.ui.telegram.port')" style="max-width:120px" />
        </div>
        <div v-if="form.proxyType" class="row">
          <input v-model="form.proxyUsername" class="tg-input" :placeholder="$t('admin.ui.telegram.usernameOptional')" autocomplete="off" />
          <input v-model="form.proxyPassword" type="password" class="tg-input"
                 :placeholder="bot ? $t('admin.ui.telegram.passwordUnchanged') : $t('admin.ui.telegram.passwordOptional')" autocomplete="off" />
        </div>
      </div>
    </div>
    <div class="row actions">
      <button class="tg-btn" :disabled="saving" @click="save">{{ saving ? $t('admin.ui.telegram.saving') : $t('admin.ui.telegram.saveBot') }}</button>
      <button class="tg-btn ghost" @click="emit('cancel')">{{ $t('admin.ui.telegram.cancel') }}</button>
    </div>
  </section>
</template>
