import { ChatDatabaseRecords } from './records.js';

export class ChatDatabase extends ChatDatabaseRecords {
  static async open(url: string): Promise<ChatDatabase> {
    const db = new ChatDatabase(url);
    await db.bootstrap();
    return db;
  }
}
