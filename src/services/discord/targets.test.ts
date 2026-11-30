import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveDiscordTarget, resolveDiscordTargets } from './targets.js';

describe('discord target parser', () => {
  test('accepts channel links and numeric ids', () => {
    assert.deepEqual(resolveDiscordTarget('https://discord.com/channels/111/222'), {
      raw: 'https://discord.com/channels/111/222',
      guildId: '111',
      chatId: '222',
      ok: true,
    });
    assert.equal(resolveDiscordTarget('123456789012345678').chatId, '123456789012345678');
  });

  test('deduplicates parsed targets and reports warnings', () => {
    const result: ReturnType<typeof resolveDiscordTargets> = resolveDiscordTargets([
      'https://discord.com/channels/111/222',
      '222',
      'bad',
    ]);
    assert.deepEqual(result.targets, ['222']);
    assert.equal(result.previews.find((row) => row.raw === 'bad')?.ok, false);
  });
});
