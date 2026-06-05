import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppConfig } from '../config.js';
import type { ChatDatabase } from '../db.js';

export interface ViewerContext {
  app: FastifyInstance;
  config: AppConfig;
  db: ChatDatabase;
  publicDir: string;
  websocketClients: Set<WebSocket>;
}
