export interface DiscordTargetPreview {
  raw: string;
  chatId: string;
  guildId?: string;
  ok: boolean;
  warning?: string;
}

const DISCORD_CHANNEL_RE: RegExp =
  /^https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/([^/]+)\/([^/?#\s]+)/i;

export function resolveDiscordTarget(raw: string): DiscordTargetPreview {
  const input: string = raw.trim();
  const link: RegExpMatchArray | null = input.match(DISCORD_CHANNEL_RE);
  if (link) {
    return {
      raw: input,
      guildId: link[1] === '@me' ? undefined : link[1],
      chatId: link[2],
      ok: true,
    };
  }
  if (/^\d{15,25}$/.test(input)) return { raw: input, chatId: input, ok: true };
  return { raw: input, chatId: input, ok: false, warning: '无法识别 Discord channel/user id 或频道链接' };
}

export function resolveDiscordTargets(lines: string[]): {
  targets: string[];
  previews: DiscordTargetPreview[];
} {
  const previews: DiscordTargetPreview[] = lines.map(resolveDiscordTarget).filter((item) => item.raw);
  const targets: string[] = Array.from(
    new Set(previews.filter((item) => item.ok).map((item) => item.chatId)),
  );
  return { targets, previews };
}
