import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppConfig } from '../config.js';
import type { ChatDatabase } from '../db/index.js';
import type { AssetCache } from './services/asset-cache.js';
import type { TelegramCommandService } from '../services/telegram-command-service.js';

export interface ViewerContext {
  app: FastifyInstance;
  config: AppConfig;
  db: ChatDatabase;
  assetCache: AssetCache;
  publicDir: string;
  websocketClients: Set<WebSocket>;
  telegramCommands: TelegramCommandService;
}
