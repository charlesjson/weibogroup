import type { ChatDatabase } from '../../db/index.js';
import { normalizeLocale, type SupportedLocale } from '../../i18n/locale.js';
import { serverText, type ServerTextKey } from '../../i18n/server.js';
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
import { rootLogger, type Logger } from '../../logger.js';
import { toProxyConfig, type ProxyConfig } from '../../notify/proxy.js';
import { resolveDiscordTarget } from './targets.js';
import { createDiscordDispatcher } from './proxy.js';
import type { Channel, ChatInputCommandInteraction, Client, ClientOptions, Interaction } from 'discord.js';
import { fetch as undiciFetch, type Dispatcher } from 'undici';

type DiscordModule = typeof import('discord.js');

async function importDiscord(): Promise<DiscordModule> {
  try {
    const dynamicImport = new Function('m', 'return import(m)') as (module: string) => Promise<DiscordModule>;
    return await dynamicImport('discord.js');
  } catch (error: unknown) {
    throw new Error(
      'discord.js v14 is required for discord-worker: ' +
        (error instanceof Error ? error.message : String(error)),
    );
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
  ownerUserId: string;
  label: string;
  botToken: string;
  applicationId: string;
  proxy?: ProxyConfig;
  apiBase?: string;
  defaultTarget?: string;
  timeZone?: string;
  locale: SupportedLocale;
}

export class DiscordProvider implements NotificationProvider {
  private client: Client | undefined;
  private discord: DiscordModule | undefined;
  private dispatcher: Dispatcher | undefined;
  private readonly log: Logger;

  constructor(
    private db: ChatDatabase,
    private options: DiscordProviderOptions,
  ) {
    this.log = rootLogger.child({ component: 'discord-provider', configId: options.id });
  }

  async validateCredentials(): Promise<{ ok: boolean; error?: string }> {
    const dispatcher: Dispatcher | undefined = this.options.proxy
      ? createDiscordDispatcher(this.options.proxy)
      : undefined;
    try {
      const response: Awaited<ReturnType<typeof undiciFetch>> = await undiciFetch(
        apiBase(this.options.apiBase || '') + '/users/@me',
        {
          headers: { authorization: botAuth(this.options.botToken) },
          dispatcher,
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!response.ok) return { ok: false, error: 'discord ' + response.status };
      return { ok: true };
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      await dispatcher?.close();
    }
  }

  async resolveChatInput(
    raw: string,
  ): Promise<{ chatId: string; chatType?: string; displayName?: string; username?: string } | null> {
    const parsed: ReturnType<typeof resolveDiscordTarget> = resolveDiscordTarget(raw);
    if (!parsed.ok) return null;
    return { chatId: parsed.chatId, chatType: parsed.guildId ? 'guild_text' : '' };
  }

  async sendMessage(
    target: NotificationTarget,
    message: NotificationMessage,
  ): Promise<{ ok: boolean; errorCode?: number; description?: string }> {
    try {
      const channel: Channel | null = await this.fetchChannel(target.chatId);
      if (!channel?.isSendable())
        return { ok: false, errorCode: 404, description: 'discord channel not found or not sendable' };
      await channel.send({ content: message.text.slice(0, 2000), allowedMentions: { parse: [] } });
      return { ok: true };
    } catch (error: unknown) {
      const detail = error as { code?: number; status?: number; rawError?: { message?: string } };
      const errorCode: number | undefined = Number(detail.status || detail.code || 0) || undefined;
      return {
        ok: false,
        errorCode,
        description: detail.rawError?.message || (error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async sendAlert(
    target: NotificationTarget,
    alert: NotifyAlert,
    template?: string,
  ): Promise<{ ok: boolean; errorCode?: number; description?: string }> {
    return this.sendMessage(target, {
      text: renderDiscordAlert(template, alert, this.options.timeZone, this.options.locale),
    });
  }

  async start(): Promise<void> {
    this.discord = await importDiscord();
    const { Client, GatewayIntentBits, Partials }: typeof this.discord = this.discord;
    const dispatcher: Dispatcher | undefined = this.options.proxy
      ? createDiscordDispatcher(this.options.proxy)
      : undefined;
    this.dispatcher = dispatcher;
    const clientOptions: ClientOptions = {
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages],
      partials: Partials?.Channel ? [Partials.Channel] : undefined,
      rest: {
        api: apiBase(this.options.apiBase || ''),
        agent: dispatcher,
        timeout: 30_000,
      },
    };
    const client: Client = new Client(clientOptions);
    this.client = client;

    client.once('ready', async () => {
      this.log.info({ label: this.options.label }, 'discord gateway client ready');
      await this.registerSlashCommands().catch((error: unknown) =>
        this.log.warn({ err: error }, 'discord slash-command registration failed'),
      );
      await this.backfillTargetMetadata().catch((error: unknown) =>
        this.log.warn({ err: error }, 'discord target metadata backfill failed'),
      );
    });
    client.on('interactionCreate', (interaction: Interaction) => {
      this.handleInteraction(interaction).catch((error: unknown) =>
        this.log.warn({ err: error }, 'discord interaction failed'),
      );
    });
    try {
      await client.login(this.options.botToken);
    } catch (error: unknown) {
      client.destroy();
      this.client = undefined;
      await dispatcher?.close();
      this.dispatcher = undefined;
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.client?.destroy();
    this.client = undefined;
    await this.dispatcher?.close();
    this.dispatcher = undefined;
  }

  private async fetchChannel(chatId: string): Promise<Channel | null> {
    if (!this.client) await this.start();
    if (!this.client) throw new Error('discord client did not start');
    return this.client.channels.fetch(chatId);
  }

  private slashCommands(): Array<Record<string, unknown>> {
    const localized = (
      key: ServerTextKey,
    ): { description: string; description_localizations: Record<'en-US' | 'zh-CN', string> } => ({
      description: serverText(this.options.locale, key),
      description_localizations: {
        'en-US': serverText('en', key),
        'zh-CN': serverText('zh-CN', key),
      },
    });
    const option = (
      name: string,
      key: ServerTextKey,
      required = false,
    ): ReturnType<typeof localized> & { type: number; name: string; required: boolean } => ({
      type: 3,
      name,
      ...localized(key),
      required,
    });
    return [
      {
        name: 'bind',
        ...localized('bot.command.bind'),
        options: [option('code', 'discord.option.authCode', true)],
      },
      { name: 'status', ...localized('bot.command.status') },
      { name: 'rules', ...localized('bot.command.rules') },
      {
        name: 'addrule',
        ...localized('bot.command.addRule'),
        options: [option('keywords', 'discord.option.keywords', true)],
      },
      {
        name: 'setrule',
        ...localized('bot.command.setRule'),
        options: [
          option('id', 'discord.option.ruleId', true),
          option('field', 'discord.option.field', true),
          option('value', 'discord.option.value', true),
        ],
      },
      {
        name: 'mute',
        ...localized('bot.command.mute'),
        options: [option('id', 'discord.option.ruleId', true)],
      },
      {
        name: 'unmute',
        ...localized('bot.command.unmute'),
        options: [option('id', 'discord.option.ruleId', true)],
      },
      {
        name: 'delrule',
        ...localized('bot.command.deleteRule'),
        options: [option('id', 'discord.option.ruleId', true)],
      },
      {
        name: 'stats',
        ...localized('bot.command.stats'),
        options: [option('range', 'discord.option.range')],
      },
      {
        name: 'recent',
        ...localized('bot.command.recent'),
        options: [option('count', 'discord.option.count')],
      },
      {
        name: 'grant',
        ...localized('bot.command.grant'),
        options: [
          option('user', 'discord.option.userId', true),
          option('level', 'discord.option.level', true),
        ],
      },
      {
        name: 'revoke',
        ...localized('bot.command.revoke'),
        options: [option('user', 'discord.option.userId', true)],
      },
      { name: 'help', ...localized('bot.command.help') },
    ];
  }

  private async registerSlashCommands(): Promise<void> {
    if (!this.options.applicationId) return;
    if (!this.client) throw new Error('discord client did not start');
    await this.client.rest.put(`/applications/${this.options.applicationId}/commands`, {
      body: this.slashCommands(),
    });
  }

  private async backfillTargetMetadata(): Promise<void> {
    const targets: Awaited<ReturnType<typeof this.db.targets.listTargets>> =
      await this.db.targets.listTargets({
        platform: 'discord',
        channelConfigId: this.options.id,
      });
    for (const target of targets) {
      try {
        const channel: Channel | null = await this.fetchChannel(target.chatId);
        await this.db.targets.backfillTargetMetadata({
          platform: 'discord',
          channelConfigId: this.options.id,
          chatId: target.chatId,
          chatType: channel?.type != null ? String(channel.type) : '',
          displayName: this.channelDisplayName(channel),
        });
      } catch {
        // Metadata is opportunistic; failed fetches must not stop the worker.
      }
    }
  }

  private channelDisplayName(channel: Channel | null): string {
    if (!channel) return '';
    if ('name' in channel && typeof channel.name === 'string') return channel.name;
    if ('recipient' in channel && channel.recipient) return channel.recipient.username;
    return '';
  }

  private option(interaction: ChatInputCommandInteraction, name: string): string {
    return interaction.options.getString(name) || '';
  }

  private async scopeFor(interaction: ChatInputCommandInteraction, write = false): Promise<CommandScope> {
    const chatId: string = String(interaction.channelId || '');
    const userId: string = String(interaction.user?.id || '');
    const actorLevel: 'viewer' | 'admin' | 'owner' | undefined = await getPermission(this.db, {
      ownerUserId: this.options.ownerUserId,
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId,
      userId,
      write,
    });
    return {
      ownerUserId: this.options.ownerUserId,
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId,
      userId,
      userName: interaction.user?.username || '',
      actorLevel,
      timeZone: this.options.timeZone,
      locale: normalizeLocale(interaction.locale, this.options.locale),
    };
  }

  private async audit(scope: CommandScope, action: string): Promise<void> {
    await this.db.activity.log({
      ownerUserId: this.options.ownerUserId,
      kind: 'command',
      platform: scope.platform,
      channelConfigId: scope.channelConfigId,
      chatId: scope.chatId,
      userId: scope.userId,
      action,
    });
  }

  private hasGuildBindPermission(interaction: ChatInputCommandInteraction): boolean {
    if (!interaction.guildId) return true;
    const permissions: typeof interaction.memberPermissions = interaction.memberPermissions;
    return Boolean(permissions?.has?.('Administrator') || permissions?.has?.('ManageGuild'));
  }

  private async bind(interaction: ChatInputCommandInteraction, locale: SupportedLocale): Promise<string> {
    if (!this.hasGuildBindPermission(interaction)) return serverText(locale, 'discord.bind.permission');
    const code: string = normalizeAuthCode(this.option(interaction, 'code'));
    if (!code) return serverText(locale, 'discord.bind.usage');
    const channel: typeof interaction.channel = interaction.channel;
    await this.db.targets.upsertTarget({
      ownerUserId: this.options.ownerUserId,
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId: String(interaction.channelId),
      chatType: interaction.guildId ? 'guild_text' : 'dm',
      displayName: this.channelDisplayName(channel) || interaction.user.username,
      source: 'bot',
    });
    const result: Awaited<ReturnType<typeof redeemAuthCode>> = await redeemAuthCode(this.db, {
      ownerUserId: this.options.ownerUserId,
      code,
      platform: 'discord',
      channelConfigId: this.options.id,
      chatId: String(interaction.channelId),
      chatType: interaction.guildId ? 'guild_text' : 'dm',
      displayName: this.channelDisplayName(channel) || interaction.user.username,
      userId: interaction.user.id,
      userName: interaction.user.username,
      source: 'bot',
    });
    return result.ok
      ? serverText(locale, 'telegram.bind.successPrivate', { level: result.level })
      : serverText(locale, 'telegram.bind.invalid');
  }

  private async handleInteraction(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand()) return;
    const name: string = interaction.commandName;
    const writeCommands: Set<string> = new Set([
      'addrule',
      'setrule',
      'mute',
      'unmute',
      'delrule',
      'grant',
      'revoke',
    ]);
    const scope: CommandScope = await this.scopeFor(interaction, writeCommands.has(name));
    let text: string = '';
    if (name === 'bind') text = await this.bind(interaction, scope.locale ?? this.options.locale);
    else if (name === 'help') text = await cmdHelpCore(scope);
    else if (name === 'status') text = await cmdStatusCore(this.db, scope);
    else if (name === 'rules') text = (await cmdRulesCore(this.db, scope)).text;
    else if (name === 'addrule')
      text = await cmdAddRuleCore(this.db, scope, this.option(interaction, 'keywords'));
    else if (name === 'setrule')
      text = await cmdSetRuleCore(
        this.db,
        scope,
        `${this.option(interaction, 'id')} ${this.option(interaction, 'field')} ${this.option(interaction, 'value')}`,
      );
    else if (name === 'mute')
      text = await cmdSetRuleMutedCore(this.db, scope, this.option(interaction, 'id'), true);
    else if (name === 'unmute')
      text = await cmdSetRuleMutedCore(this.db, scope, this.option(interaction, 'id'), false);
    else if (name === 'delrule') text = await cmdDelRuleCore(this.db, scope, this.option(interaction, 'id'));
    else if (name === 'stats') text = await cmdStatsCore(this.db, scope, this.option(interaction, 'range'));
    else if (name === 'recent') text = await cmdRecentCore(this.db, scope, this.option(interaction, 'count'));
    else if (name === 'grant')
      text = await cmdGrantCore(
        this.db,
        scope,
        `${this.option(interaction, 'user')} ${this.option(interaction, 'level')}`,
      );
    else if (name === 'revoke') text = await cmdRevokeCore(this.db, scope, this.option(interaction, 'user'));
    else text = serverText(scope.locale, 'command.unknown');
    await interaction.reply({ content: text.slice(0, 2000), ephemeral: name !== 'bind' });
    await this.audit(scope, 'cmd./' + name);
  }
}

export function discordProviderFromRow(
  db: ChatDatabase,
  row: {
    id: number;
    ownerUserId: string;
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
    locale: SupportedLocale;
  },
  timeZone?: string,
): DiscordProvider {
  return new DiscordProvider(db, {
    id: row.id,
    ownerUserId: row.ownerUserId,
    label: row.label,
    botToken: row.botToken,
    applicationId: row.applicationId,
    proxy: toProxyConfig(row.proxyType, row.proxyHost, row.proxyPort, row.proxyUsername, row.proxyPassword),
    apiBase: row.apiBase,
    defaultTarget: row.defaultTarget,
    timeZone,
    locale: row.locale,
  });
}

export function isPermanentDiscordError(code?: number): boolean {
  return permanentDiscordError(code);
}
