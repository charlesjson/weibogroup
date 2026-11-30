import type { ChatDatabase } from '../db/index.js';
import type { Logger } from '../logger.js';
import { renderMessageReferencesHtml } from '../utils/message-links.js';
import { sendTelegramHtml, type ProxyConfig } from './telegram-notifier.js';

export interface TelegramPublicationBot {
  botToken: string;
  proxy?: ProxyConfig;
  apiRoot?: string;
}

const TELEGRAM_TEXT_CHUNK_SIZE = 3400 satisfies number;

/** Split plain AI text before HTML rendering so citation anchors stay intact. */
export function splitTelegramPublication(content: string, limit = TELEGRAM_TEXT_CHUNK_SIZE): string[] {
  const text: string = content.trim();
  if (!text) return [''];
  const chunks: string[] = [];
  let rest: string = text;
  while (rest.length > limit) {
    const whitespace: number = Math.max(rest.lastIndexOf('\n', limit), rest.lastIndexOf(' ', limit));
    let boundary: number = whitespace < Math.floor(limit * 0.6) ? limit : whitespace + 1;
    const openCitation: number = rest.lastIndexOf('[', boundary - 1);
    const closeCitation: number = rest.lastIndexOf(']', boundary - 1);
    if (openCitation > closeCitation && openCitation > 0) boundary = openCitation;
    chunks.push(rest.slice(0, boundary));
    rest = rest.slice(boundary);
  }
  if (rest || chunks.length === 0) chunks.push(rest);
  return chunks;
}

export interface AiPublicationPump {
  run(): Promise<void>;
  isRunning(): boolean;
}

export function createAiPublicationPump(options: {
  db: ChatDatabase;
  publicBaseUrl: string;
  getTelegramBot: (
    channelConfigId: number,
  ) => TelegramPublicationBot | undefined | Promise<TelegramPublicationBot | undefined>;
  log?: Logger;
  batchSize?: number;
  sendTelegram?: typeof sendTelegramHtml;
}): AiPublicationPump {
  let running: boolean = false;
  const sendTelegram: typeof sendTelegramHtml = options.sendTelegram ?? sendTelegramHtml;
  return {
    isRunning: () => running,
    async run(): Promise<void> {
      if (running) return;
      running = true;
      try {
        const publications: Awaited<ReturnType<typeof options.db.aiPublications.claimReady>> =
          await options.db.aiPublications.claimReady('telegram', options.batchSize ?? 20);
        for (const publication of publications) {
          const token: string | null = publication.claimToken;
          if (!token) continue;
          const bot: TelegramPublicationBot | undefined = await options.getTelegramBot(
            publication.channelConfigId,
          );
          if (!bot) {
            await options.db.aiPublications.markFailed(
              publication.id,
              token,
              'Telegram bot not found or disabled',
              true,
            );
            continue;
          }
          const job: Awaited<ReturnType<typeof options.db.aiAnalysisJobs.getForOwner>> =
            await options.db.aiAnalysisJobs.getForOwner(publication.jobId, publication.ownerUserId);
          if (!job || (job.status !== 'succeeded' && job.status !== 'failed')) {
            await options.db.aiPublications.markFailed(
              publication.id,
              token,
              'AI job is unavailable for this owner',
              true,
            );
            continue;
          }
          const content: string =
            job.status === 'succeeded'
              ? job.content || 'AI 分析已完成，但没有返回内容。'
              : `AI 分析失败：${job.error || job.errorCode || '未知错误'}`;
          const chunks: string[] = splitTelegramPublication(content);
          const accepted: boolean = await options.db.beginAiPublicationDelivery({
            id: publication.id,
            ownerUserId: publication.ownerUserId,
            channelConfigId: publication.channelConfigId,
            claimToken: token,
          });
          if (!accepted) continue;
          let failure: { errorCode?: number; description?: string } | undefined;
          let claimLost: boolean = false;
          const firstUnsentChunk: number = Math.min(publication.nextChunkIndex, chunks.length);
          for (let index: number = firstUnsentChunk; index < chunks.length; index += 1) {
            const prefix: string = chunks.length > 1 ? `<b>${index + 1}/${chunks.length}</b>\n` : '';
            const html: string =
              prefix +
              renderMessageReferencesHtml(chunks[index]!, options.publicBaseUrl, {
                accountId: job.accountId,
                groupId: job.groupId,
              });
            const result: Awaited<ReturnType<typeof sendTelegram>> = await sendTelegram(
              bot.botToken,
              publication.targetChat,
              html,
              {
                proxy: bot.proxy,
                apiRoot: bot.apiRoot,
                replyToMessageId: index === 0 ? (publication.replyToMessageId ?? undefined) : undefined,
              },
            );
            if (!result.ok) {
              failure = result;
              break;
            }
            if (!(await options.db.aiPublications.markChunkSent(publication.id, token, index + 1))) {
              claimLost = true;
              break;
            }
          }
          if (claimLost) continue;
          if (!failure) {
            await options.db.aiPublications.markSent(publication.id, token);
            continue;
          }
          const permanent: boolean = [400, 401, 403, 404].includes(failure.errorCode ?? 0);
          await options.db.aiPublications.markFailed(
            publication.id,
            token,
            failure.description || 'Telegram publication failed',
            permanent,
          );
          options.log?.warn(
            {
              publicationId: publication.id,
              jobId: publication.jobId,
              errorCode: failure.errorCode,
              error: failure.description,
            },
            'AI Telegram publication failed',
          );
        }
      } finally {
        running = false;
      }
    },
  };
}
