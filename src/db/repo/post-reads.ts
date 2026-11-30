import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { assetMetadata, unwrapAsset } from '../../weibo/asset-presentation.js';
import {
  postBid,
  postTarget,
  statusBody,
  type PostRead,
  type PostTarget,
  type PostBody,
} from '../../weibo/post.js';
import { isRecord } from '../../utils/helpers.js';

export interface PostSelector {
  accountId: string;
  url?: string;
  groupId?: string;
  messageId?: string;
  assetKey?: string;
  assetType?: string;
  refresh?: boolean;
}
export interface ArchivedPost {
  target: PostTarget;
  saved?: PostRead;
  summary?: string;
  archivedAt: string;
}
export class PostReadsRepo {
  constructor(private readonly pool: Pool) {}

  async archived(owner: string, input: PostSelector, direct?: PostTarget): Promise<ArchivedPost | undefined> {
    const args: unknown[] = [owner, input.accountId];
    let filter: string;
    if (direct) {
      const urls: (string | undefined)[] = [direct.url, input.url];
      if (direct.mid) urls.push('https://m.weibo.cn/detail/' + direct.mid);
      args.push(urls, [...urls, direct.mid, direct.mid && postBid(direct.mid)].filter(Boolean));
      filter = '(s.url=ANY($3::text[]) OR s.asset_key=ANY($4::text[]))';
    } else {
      args.push(input.groupId, input.messageId, input.assetKey, input.assetType ?? null);
      filter =
        's.group_id=$3 AND s.message_id=$4 AND s.asset_key=$5 AND ($6::text IS NULL OR s.asset_type=$6)';
    }
    const result: QueryResult = await this.pool.query(
      `SELECT s.asset_type,s.url,s.raw_json,s.title,m.inserted_at FROM message_assets s
      JOIN messages m USING(account_id,group_id,message_id) JOIN accounts a USING(account_id)
      WHERE a.owner_user_id=$1 AND s.account_id=$2 AND m.is_deleted=0 AND ${filter}
      ORDER BY m.inserted_at DESC LIMIT ${direct ? 8 : 2}`,
      args,
    );
    if (!direct && result.rows.length > 1) throw new Error('AMBIGUOUS_ASSET');
    for (const row of result.rows) {
      const meta: ReturnType<typeof assetMetadata> = assetMetadata(row.asset_type, row.raw_json);
      const raw: Record<string, unknown> | undefined = isRecord(row.raw_json)
        ? unwrapAsset(row.raw_json, row.asset_type)
        : undefined;
      const body: PostBody | undefined = meta?.kind === 'post' ? statusBody(raw) : undefined;
      const target: PostTarget | undefined = [
        body?.url,
        meta?.targetUrl,
        row.url,
        ...(meta?.urlAliases ?? []),
      ]
        .map((value) => (typeof value === 'string' ? postTarget(value) : undefined))
        .find(Boolean);
      if (!target || (direct?.mid && target.mid !== direct.mid)) continue;
      const archivedAt: string = new Date(row.inserted_at * 1000).toISOString();
      return {
        target,
        archivedAt,
        summary: meta?.text || meta?.description || row.title || undefined,
        saved: body
          ? {
              post: body,
              complete: body.complete,
              source: 'archive',
              archivedAt,
              readAt: new Date().toISOString(),
            }
          : undefined,
      };
    }
    return undefined;
  }

  async enqueue(account: string, owner: string, url: string): Promise<string> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['read-post:' + account]);
      await client.query('DELETE FROM post_reads WHERE expires_at <= extract(epoch from now())::int');
      const current: QueryResult = await client.query(
        "SELECT id FROM post_reads WHERE account_id=$1 AND owner_user_id=$2 AND url=$3 AND status IN ('pending','running')",
        [account, owner, url],
      );
      const id: string = current.rows[0]?.id ?? randomUUID();
      if (!current.rowCount) {
        await client.query(
          `INSERT INTO post_reads(id,account_id,owner_user_id,url,status,expires_at)
          SELECT $1,account_id,owner_user_id,$4,'pending',extract(epoch from now())::int+45 FROM accounts WHERE account_id=$2 AND owner_user_id=$3`,
          [id, account, owner, url],
        );
      }
      await client.query('COMMIT');
      return id;
    } catch (error: unknown) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async claim(
    account: string,
    owner: string,
  ): Promise<{ id: string; url: string; expiresAt: number; remainingSeconds: number } | undefined> {
    return (
      await this.pool.query(
        `WITH next AS (SELECT p.id FROM post_reads p JOIN accounts a USING(account_id,owner_user_id)
      WHERE p.account_id=$1 AND p.owner_user_id=$2 AND p.status='pending' AND p.expires_at>extract(epoch from now())::int
      ORDER BY p.expires_at,p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED)
      UPDATE post_reads p SET status='running' FROM next WHERE p.id=next.id
      RETURNING p.id,p.url,p.expires_at AS "expiresAt",GREATEST(0, p.expires_at - extract(epoch from now())::int)::int AS "remainingSeconds"`,
        [account, owner],
      )
    ).rows[0];
  }
  async finish(id: string, owner: string, value: PostRead | null, error: string | null) {
    await this.pool.query(
      `UPDATE post_reads SET status='done',result=$3::jsonb,error=$4 WHERE id=$1 AND owner_user_id=$2 AND status='running' AND expires_at>extract(epoch from now())::int`,
      [id, owner, value && JSON.stringify(value), error],
    );
  }
  async result(
    id: string,
    owner: string,
  ): Promise<{ status: string; result: PostRead | null; error: string | null } | undefined> {
    return (
      await this.pool.query(
        `SELECT p.status,p.result,p.error FROM post_reads p JOIN accounts a USING(account_id,owner_user_id) WHERE p.id=$1 AND p.owner_user_id=$2 AND p.expires_at>extract(epoch from now())::int`,
        [id, owner],
      )
    ).rows[0];
  }
}
