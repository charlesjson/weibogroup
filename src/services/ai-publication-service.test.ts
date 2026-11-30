import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createAiPublicationPump, splitTelegramPublication } from './ai-publication-service.js';

test('splitTelegramPublication preserves citations at chunk boundaries', () => {
  const content: string = `${'a'.repeat(18)} [123456789] ${'b'.repeat(18)}`;
  const chunks: string[] = splitTelegramPublication(content, 25);
  assert.equal(chunks.join(''), content);
  assert.ok(chunks.every((chunk) => !chunk.includes('[') || chunk.includes(']')));
});

describe('AI publication pump', () => {
  test('resumes after the last acknowledged Telegram chunk', async () => {
    let status: string = 'queued';
    let nextChunkIndex: number = 0;
    let claimNumber: number = 0;
    const db = {
      aiPublications: {
        claimReady: async () => {
          if (status === 'sent') return [];
          status = 'sending';
          claimNumber += 1;
          return [
            {
              id: 1,
              jobId: 'job-1',
              ownerUserId: 'owner-1',
              channelConfigId: 7,
              targetChat: '99',
              replyToMessageId: '11',
              claimToken: `claim-${claimNumber}`,
              nextChunkIndex,
            },
          ];
        },
        markChunkSent: async (_id: number, _token: string, next: number) => {
          nextChunkIndex = next;
          return true;
        },
        markSent: async () => {
          status = 'sent';
          return true;
        },
        markFailed: async () => {
          status = 'failed';
          return true;
        },
      },
      aiAnalysisJobs: {
        getForOwner: async () => ({
          status: 'succeeded',
          content: 'x'.repeat(3401),
          accountId: 'account-1',
          groupId: 'group-1',
        }),
      },
      beginAiPublicationDelivery: async () => {
        status = 'delivering';
        return true;
      },
    } as unknown as ChatDatabase;
    const sent: string[] = [];
    let failSecondChunkOnce: boolean = true;
    const pump: ReturnType<typeof createAiPublicationPump> = createAiPublicationPump({
      db,
      publicBaseUrl: 'https://viewer.example/',
      getTelegramBot: () => ({ botToken: 'token' }),
      sendTelegram: async (_token, _chat, html) => {
        sent.push(html);
        if (html.startsWith('<b>2/2</b>') && failSecondChunkOnce) {
          failSecondChunkOnce = false;
          return { ok: false, errorCode: 500, description: 'retry me' };
        }
        return { ok: true };
      },
    });

    await pump.run();
    assert.equal(nextChunkIndex, 1);
    await pump.run();
    assert.equal(status, 'sent');
    assert.deepEqual(
      sent.map((html) => html.split('\n', 1)[0]),
      ['<b>1/2</b>', '<b>2/2</b>', '<b>2/2</b>'],
    );
  });
});
