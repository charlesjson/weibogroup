import type { Pool } from 'pg';
import { ChatDatabaseRecords } from './records.js';

export class ChatDatabase extends ChatDatabaseRecords {
  static async open(connection: string | Pool): Promise<ChatDatabase> {
    const db = new ChatDatabase(connection);
    await db.bootstrap();
    return db;
  }
}
