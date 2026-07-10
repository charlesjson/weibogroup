import type { ChatDatabase } from '../../db/index.js';
import { getPermission, normalizeAuthCode, redeemAuthCode } from '../../notify/auth.js';
import {
  cmdAddRuleCore,
  cmdDelRuleCore,
  cmdGrantCore,
  cmdHelpCore,
  cmdRecentCore,
  cmdRevokeCore,
  cmdRulesCore,
  cmdSetRuleCore,
  cmdSetRuleMutedCore,
  cmdStatsCore,
  cmdStatusCore,
  type CommandScope,
} from '../../notify/commands-core.js';
import type { NotificationMessage, NotificationProvider, NotificationTarget } from '../../notify/provider.js';
import { renderDiscordAlert, type NotifyAlert } from '../../notify/render.js';
import { rootLogger } from '../../logger.js';
import { createAgent, toProxyConfig, type ProxyConfig } from '../../notify/proxy.js';
import { resolveDiscordTarget } from './targets.js';

type DiscordModule = Record<string, any>;

async function importDiscord(): Promise<DiscordModule> {
  try {
    const dynamicImport = new Function('m', 'return import(m)') as (module: string) => Promise<DiscordModule>;
    return await dynamicImport('discord.js');
  } catch (error) {
    throw new Error('discord.js v14 is required for discord-worker: ' + (error instanceof Error ? error.message : String(error)));
  }
}

function apiBase(base: string): string {
  return base.trim().replace(/\/+$/, '') || 'https://discord.com/api';
}

function botAuth(token: string): string {
  return 'Bot ' + token;
}

function permanentDiscordError(code?: number): boolean {
  return code === 400 || code === 401 || code === 403 || code === 404;
}

export interface DiscordProviderOptions {
  id: number;
  label: string;
  botToken: string;
  applicationId: string;
  proxy?: ProxyConfig;
  apiBase?: string;
  defaultTarget?: string;
  timeZone?: string;
}

export class DiscordProvider implements NotificationProvider {
  private client: any;
  private discord: DiscordModule | undefined;
  private readonly log;

  constructor(private db: ChatDatabase, private options: DiscordProviderOptions) {
    this.log = rootLogger.child({ component: 'discord-provider', configId: options.id });
  }

  async validateCredentials(): Promise<{ ok: boolean; error?: string }> {
    try {
      const response = await fetch(apiBase(this.options.apiBase || '') + '/users/@me', {
        headers: { authorization: botAuth(this.options.botToken) },
      });
      if (!response.ok) return { ok: false, error: 'discord ' + response.status };
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async resolveChatInput(raw: string): Promise<{ chatId: string; chatType?: string; displayName?: string; username?: string } | null> {
    const parsed = resolveDiscordTarget(raw);
    if (!parsed.ok) return null;
    return { chatId: parsed.chatId, chatType: parsed.guildId ? 'guild_text' : '' };
  }

  async sendMessage(target: NotificationTarget, message: NotificationMessage): Promise<{ ok: boolean; errorCode?: number; description?: string }> {
    try {
      const channel = await this.fetchChannel(target.chatId);
      if (!channel || typeof channel.send !== 'function') return { ok: false, errorCode: 404, description: 'discord channel not found or not sendable' };
      await channel.send({ content: message.text.slice(0, 2000), allowedMentions: { parse: [] } });
      return { ok: true };
    } catch (error) {
      const detail = error as { code?: number; status?: number; rawError?: { message?: string } };
      const errorCode = Number(detail.status || detail.code || 0) || undefined;
      return {
        ok: false,
        errorCode,
        description: detail.rawError?.message || (error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async sendAlert(target: NotificationTarget, alert: NotifyAlert, template?: string): Promise<{ ok: boolean; errorCode?: number; description?: string }> {
    return this.sendMessage(target, { text: renderDiscordAlert(template, alert, this.options.timeZone) });
  }

  async start(): Promise<void> {
    this.discord = await importDiscord();
    const { Client, GatewayIntentBits, Partials } = this.discord;
    const agent = this.options.proxy ? createAgent(this.options.proxy) : undefined;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
      ],
      partials: Partials?.Channel ? [Partials.Channel] : undefined,
      rest: {
        api: apiBase(this.options.apiBase || ''),
        agent,
      },
      ws: agent ? { agent } : undefined,
    });

    this.client.once('ready', async () => {
      this.log.info({ label: this.options.label }, 'discord gateway client ready');
      await this.registerSlashCommands().catch((error) => this.log.warn({ err: error }, 'discord slash-command registration failed'));
      await this.backfillTargetMetadata().catch((error) => this.log.warn({ err: error }, 'discord target metadata backfill failed'));
    });
    this.client.on('interactionCreate', (interaction: any) => {
      this.handleInteraction(interaction).catch((error) => this.log.warn({ err: error }, 'discord interaction failed'));
    });
    await this.client.login(this.options.botToken);
  }

  async stop(): Promise<void> {
    if (this.client?.destroy) await this.client.destroy();
  }

  private async fetchChannel(chatId: string): Promise<any> {
    if (!this.client) await this.start();
    return this.client.channels.fetch(chatId);
  }

  private slashCommands(): Array<Record<string, unknown>> {
    const option = (name: string, description: string, required = false) => ({ type: 3, name, description, required });
    return [
      { name: 'bind', description: '绑定授权码', options: [option('code', '后台生成的授权码', true)] },
      { name: 'status', description: '查看状态' },
      { name: 'rules', description: '查看规则' },
      { name: 'addrule', description: '添加规则', options: [option('keywords', '关键词，逗号或换行分隔', true)] },
      { name: 'setrule', description: '修改规则', options: [option('id', '规则 ID', true), option('field', '字段', true), option('value', '新值', true)] },
      { name: 'mute', description: '静音规则', options: [option('id', '规则 ID', true)] },
      { name: 'unmute', description: '恢复规则', options: [option('id', '规则 ID', true)] },
      { name: 'delrule', description: '删除规则', options: [option('id', '规则 ID', true)] },
      { name: 'stats', description: '查看统计', options: [option('range', '例如 7d')] },
      { name: 'recent', description: '最近推送', options: [option('count', '数量')] },
      { name: 'grant', description: '授权用户', options: [option('user', '用户 ID', true), option('level', 'owner/admin/viewer', true)] },
      { name: 'revoke', description: '撤销用户授权', options: [option('user', '用户 ID', true)] },
      { name: 'help', description: '查看帮助' },
    ];
  }

  private async registerSlashCommands(): Promise<void> {
    if (!this.options.applicationId) return;
    const response = await fetch(`${apiBase(this.options.apiBase || '')}/applications/${this.options.applicationId}/commands`, {
      method: 'PUT',
      headers: { authorization: botAuth(this.options.botToken), 'content-type': 'application/json' },
      body: JSON.stringify(this.slashCommands()),
    });
    if (!response.ok) throw new Error('discord command registration failed: ' + response.status);
  }

  private async backfillTargetMetadata(): Promise<void> {
    const targets = await this.db.targets.listTargets({ platform: 'discord', channelConfigId: this.options.id });
    for (const target of targets) {
      try {
        const channel = await this.fetchChannel(target.chatId);
        await this.db.targets.backfillDiscordTargetMetadata({
          channelConfigId: this.options.id,
          chatId: target.chatId,
          chatType: channel?.type != null ? String(channel.type) : '',
          displayName: channel?.name || channel?.recipient?.username || '',
        });
      } catch {
        // Metadata is opportunistic; failed fetches must not stop the worker.
      }
    }
  }

  private option(interaction: any, name: string): string {
    return String(interaction.options?.getString?.(name) || '');
  }

  private async scopeFor(interaction: any, write = false): Promise<CommandScope> {
    const chatId = String(interaction.channelId || '');
    const userId = String(interaction.user?.id || '');
    const actorLevel = await getPermission(this.db, {
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId,
      userId,
      write,
    });
    return {
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId,
      userId,
      userName: interaction.user?.username || '',
      actorLevel,
      timeZone: this.options.timeZone,
    };
  }

  private async audit(scope: CommandScope, action: string): Promise<void> {
    await this.db.activity.log({
      kind: 'command',
      platform: scope.platform,
      channelConfigId: scope.channelConfigId,
      chatId: scope.chatId,
      userId: scope.userId,
      action,
    });
  }

  private hasGuildBindPermission(interaction: any): boolean {
    if (!interaction.guildId) return true;
    const permissions = interaction.memberPermissions;
    return Boolean(permissions?.has?.('Administrator') || permissions?.has?.('ManageGuild'));
  }

  private async bind(interaction: any): Promise<string> {
    if (!this.hasGuildBindPermission(interaction)) return '⛔ 需要 Manage Server 或 Administrator 权限';
    const code = normalizeAuthCode(this.option(interaction, 'code'));
    if (!code) return '用法：/bind code:<授权码>';
    const channel = interaction.channel;
    await this.db.targets.upsertTarget({
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId: String(interaction.channelId),
      chatType: interaction.guildId ? 'guild_text' : 'dm',
      displayName: channel?.name || interaction.user?.username || '',
      source: 'bot',
    });
    const result = await redeemAuthCode(this.db, {
      code,
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId: String(interaction.channelId),
      chatType: interaction.guildId ? 'guild_text' : 'dm',
      displayName: channel?.name || interaction.user?.username || '',
      userId: String(interaction.user?.id || ''),
      userName: interaction.user?.username || '',
      source: 'bot',
    });
    return result.ok ? '✅ 绑定成功，当前权限：' + result.level : '⚠️ 授权码无效或已过期。请在后台重新生成。';
  }

  private async handleInteraction(interaction: any): Promise<void> {
    if (!interaction.isChatInputCommand?.()) return;
    const name = String(interaction.commandName || '');
    const writeCommands = new Set(['addrule', 'setrule', 'mute', 'unmute', 'delrule', 'grant', 'revoke']);
    const scope = await this.scopeFor(interaction, writeCommands.has(name));
    let text = '';
    if (name === 'bind') text = await this.bind(interaction);
    else if (name === 'help') text = await cmdHelpCore(scope);
    else if (name === 'status') text = await cmdStatusCore(this.db, scope);
    else if (name === 'rules') text = (await cmdRulesCore(this.db, scope)).text;
    else if (name === 'addrule') text = await cmdAddRuleCore(this.db, scope, this.option(interaction, 'keywords'));
    else if (name === 'setrule') text = await cmdSetRuleCore(this.db, scope, `${this.option(interaction, 'id')} ${this.option(interaction, 'field')} ${this.option(interaction, 'value')}`);
    else if (name === 'mute') text = await cmdSetRuleMutedCore(this.db, scope, this.option(interaction, 'id'), true);
    else if (name === 'unmute') text = await cmdSetRuleMutedCore(this.db, scope, this.option(interaction, 'id'), false);
    else if (name === 'delrule') text = await cmdDelRuleCore(this.db, scope, this.option(interaction, 'id'));
    else if (name === 'stats') text = await cmdStatsCore(this.db, scope, this.option(interaction, 'range'));
    else if (name === 'recent') text = await cmdRecentCore(this.db, scope, this.option(interaction, 'count'));
    else if (name === 'grant') text = await cmdGrantCore(this.db, scope, `${this.option(interaction, 'user')} ${this.option(interaction, 'level')}`);
    else if (name === 'revoke') text = await cmdRevokeCore(this.db, scope, this.option(interaction, 'user'));
    else text = '未知命令';
    await interaction.reply({ content: text.slice(0, 2000), ephemeral: name !== 'bind' });
    await this.audit(scope, 'cmd./' + name);
  }
}

export function discordProviderFromRow(db: ChatDatabase, row: {
  id: number;
  label: string;
  botToken: string;
  applicationId: string;
  proxyType: string;
  proxyHost: string;
  proxyPort: number;
  proxyUsername: string;
  proxyPassword: string;
  apiBase: string;
  defaultTarget: string;
}, timeZone?: string): DiscordProvider {
  return new DiscordProvider(db, {
    id: row.id,
    label: row.label,
    botToken: row.botToken,
    applicationId: row.applicationId,
    proxy: toProxyConfig(row.proxyType, row.proxyHost, row.proxyPort, row.proxyUsername, row.proxyPassword),
    apiBase: row.apiBase,
    defaultTarget: row.defaultTarget,
    timeZone,
  });
}

export function isPermanentDiscordError(code?: number): boolean {
  return permanentDiscordError(code);
}
